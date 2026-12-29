import { authenticate } from "../shopify.server";
import prisma from "../db.server";

export const action = async ({ request }) => {
  const { topic, shop, payload } = await authenticate.webhook(request);
  console.log(`[WEBHOOK RECEIVED] ${topic} for ${shop} - Order ${payload?.name}`);

  if (!payload) {
    return new Response("No payload", { status: 400 });
  }

  try {
    const orderId = String(payload.id);
    const orderName = payload.name || `#${payload.order_number}`;
    const customerId = payload.customer?.id ? String(payload.customer.id) : null;
    const customerEmail = payload.email || payload.customer?.email || null;
    const orderTimestamp = payload.created_at ? new Date(payload.created_at) : new Date();

    for (const item of payload.line_items || []) {
      const props = item.properties || [];
      const startProp = props.find(
        (p) => p.name === "Rental Start Date" || p.name === "_start_date"
      );
      const endProp = props.find(
        (p) => p.name === "Rental End Date" || p.name === "_end_date"
      );
      const daysProp = props.find(
        (p) => p.name === "Rental Days" || p.name === "_rental_days"
      );
      const depositProp = props.find(
        (p) => p.name === "Refundable Deposit" || p.name === "_deposit_amount"
      );

      if (startProp?.value && endProp?.value) {
        const rentalDays = daysProp?.value ? parseInt(daysProp.value, 10) : item.quantity;
        const dailyRate = parseFloat(item.price || "0");
        const depositAmount = depositProp?.value
          ? parseFloat(String(depositProp.value).replace(/[^0-9.]/g, ""))
          : 0;

        // Combine selected start date with exact booking time (e.g. 5:00 PM)
        const startDate = new Date(`${startProp.value}T00:00:00.000Z`);
        startDate.setUTCHours(
          orderTimestamp.getUTCHours(),
          orderTimestamp.getUTCMinutes(),
          orderTimestamp.getUTCSeconds(),
          0
        );

        // Exact 24-hour rolling window per rental day (e.g. Today 5:00 PM -> Tomorrow 5:00 PM)
        const endDate = new Date(startDate.getTime() + rentalDays * 24 * 60 * 60 * 1000);

        const existing = await prisma.rentalBooking.findFirst({
          where: {
            shop,
            shopifyOrderId: orderId,
            productId: String(item.product_id),
          },
        });

        if (!existing) {
          await prisma.rentalBooking.create({
            data: {
              shop,
              shopifyOrderId: orderId,
              orderName,
              customerId,
              customerEmail,
              productId: String(item.product_id),
              productTitle: item.title,
              startDate,
              endDate,
              rentalDays,
              dailyRate,
              depositAmount,
              status: "AWAITING_CARD_AUTH", // <-- sirf ye line change karo
              conditionStatus: "PENDING_RETURN",
            },
          });
          console.log(
            `[BOOKING SAVED] ${orderName}: ${startDate.toISOString()} -> ${endDate.toISOString()}`
          );
        }
      }
    }

    return new Response("OK", { status: 200 });
  } catch (error) {
    console.error("ORDERS_CREATE webhook error:", error);
    return new Response("Error", { status: 500 });
  }
};