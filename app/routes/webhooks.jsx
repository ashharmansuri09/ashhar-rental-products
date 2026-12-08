import { authenticate } from "../shopify.server";
import prisma from "../db.server";

export const action = async ({ request }) => {
  const { topic, shop, payload } = await authenticate.webhook(request);

  if (!payload) {
    return new Response("No payload", { status: 400 });
  }

  try {
    if (topic === "ORDERS_CREATE") {
      const orderId = String(payload.id);
      const orderName = payload.name || `#${payload.order_number}`;
      const customerId = payload.customer?.id ? String(payload.customer.id) : null;
      const customerEmail = payload.email || payload.customer?.email || null;

      for (const item of payload.line_items || []) {
        const props = item.properties || [];
        const startProp = props.find((p) => p.name === "Rental Start Date" || p.name === "_start_date");
        const endProp = props.find((p) => p.name === "Rental End Date" || p.name === "_end_date");
        const daysProp = props.find((p) => p.name === "Rental Days" || p.name === "_rental_days");
        const depositProp = props.find((p) => p.name === "Refundable Deposit" || p.name === "_deposit_amount");

        if (startProp?.value && endProp?.value) {
          const startDate = new Date(`${startProp.value}T00:00:00.000Z`);
          const endDate = new Date(`${endProp.value}T23:59:59.999Z`);
          const rentalDays = daysProp?.value ? parseInt(daysProp.value, 10) : item.quantity;
          const dailyRate = parseFloat(item.price || "0");
          const depositAmount = depositProp?.value
            ? parseFloat(String(depositProp.value).replace(/[^0-9.]/g, ""))
            : 0;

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
                status: "CONFIRMED",
                conditionStatus: "PENDING_RETURN",
              },
            });
          }
        }
      }
    }

    if (topic === "ORDERS_CANCELLED") {
      const orderId = String(payload.id);
      await prisma.rentalBooking.updateMany({
        where: { shop, shopifyOrderId: orderId },
        data: { status: "CANCELLED", conditionStatus: "RETURNED_OK" },
      });
    }

    if (topic === "APP_UNINSTALLED") {
      await prisma.session.deleteMany({ where: { shop } });
    }

    return new Response("Webhook processed", { status: 200 });
  } catch (error) {
    console.error(`Webhook error (${topic}):`, error);
    return new Response("Webhook error", { status: 500 });
  }
};