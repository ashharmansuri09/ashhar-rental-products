import prisma from "../db.server";
import { unauthenticated } from "../shopify.server";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

function calculateExtensionBreakdown(booking, requestedDays) {
  const addDays = Math.max(1, Math.min(5, Number(requestedDays) || 1));
  const now = new Date();
  const currentEnd = new Date(booking.endDate);
  const dailyRate = Number(booking.dailyRate || 0);
  const depositHeld = Number(booking.depositAmount || 0);
  const alreadyDeducted = Number(booking.lateFeeAmount || 0);
  const remainingDeposit = Math.max(0, depositHeld - alreadyDeducted);

  const overdueMs = Math.max(0, now.getTime() - currentEnd.getTime());
  const overdueDays =
    overdueMs > 0 ? Math.ceil(overdueMs / (1000 * 60 * 60 * 24)) : 0;
  const overdueFee = Number((overdueDays * dailyRate).toFixed(2));
  const extensionFee = Number((addDays * dailyRate).toFixed(2));
  const totalCharge = Number((overdueFee + extensionFee).toFixed(2));

  const baseDate = overdueDays > 0 ? now : currentEnd;
  const proposedEnd = new Date(
    baseDate.getTime() + addDays * 24 * 60 * 60 * 1000
  );

  const canCoverFromDeposit = remainingDeposit >= totalCharge;
  const depositAfterDeduction = Number(
    Math.max(0, remainingDeposit - totalCharge).toFixed(2)
  );

  return {
    addDays,
    isOverdue: overdueDays > 0,
    overdueDays,
    overdueFee,
    extensionFee,
    totalCharge,
    depositHeld,
    remainingDeposit,
    canCoverFromDeposit,
    depositAfterDeduction,
    proposedEndIso: proposedEnd.toISOString(),
  };
}

export async function loader({ request }) {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  try {
    const url = new URL(request.url);
    const cleanOrderId = url.searchParams
      .get("orderId")
      ?.replace("gid://shopify/Order/", "")
      .trim();

    if (!cleanOrderId) {
      return Response.json(
        { error: "Missing orderId" },
        { status: 400, headers: CORS_HEADERS }
      );
    }

    const booking = await prisma.rentalBooking.findFirst({
      where: {
        OR: [
          { shopifyOrderId: cleanOrderId },
          { shopifyOrderId: `gid://shopify/Order/${cleanOrderId}` },
        ],
      },
      orderBy: { createdAt: "desc" },
    });

    return Response.json(
      { booking: booking || null },
      { headers: CORS_HEADERS }
    );
  } catch (err) {
    console.error("Loader error in api.rental.customer-action:", err);
    return Response.json(
      { error: err.message || "Database lookup failed" },
      { status: 500, headers: CORS_HEADERS }
    );
  }
}

export async function action({ request }) {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  try {
    const body = await request.json();
    const { orderId, actionType, extraDays = 1, pickupNotes = "" } = body;
    const cleanOrderId = String(orderId || "")
      .replace("gid://shopify/Order/", "")
      .trim();

    if (!cleanOrderId || !actionType) {
      return Response.json(
        { error: "Missing orderId or actionType" },
        { status: 400, headers: CORS_HEADERS }
      );
    }

    const booking = await prisma.rentalBooking.findFirst({
      where: {
        OR: [
          { shopifyOrderId: cleanOrderId },
          { shopifyOrderId: `gid://shopify/Order/${cleanOrderId}` },
        ],
      },
      orderBy: { createdAt: "desc" },
    });

    if (!booking) {
      return Response.json(
        { error: "No rental booking found for this order." },
        { status: 404, headers: CORS_HEADERS }
      );
    }

    if (booking.status === "RETURNED_OK" || booking.status === "CANCELLED") {
      return Response.json(
        { error: "Cannot modify a closed or cancelled rental." },
        { status: 400, headers: CORS_HEADERS }
      );
    }

    const breakdown = calculateExtensionBreakdown(booking, extraDays);

    if (
      actionType === "PREVIEW_EXTENSION" ||
      actionType === "EXTEND_VIA_CHECKOUT" ||
      actionType === "EXTEND_VIA_DEPOSIT"
    ) {
      let maxStock = 1;
      try {
        const { admin } = await unauthenticated.admin(booking.shop);
        const prodRes = await admin.graphql(
          `#graphql
          query getProductStock($id: ID!) {
            product(id: $id) {
              variants(first: 1) {
                nodes {
                  inventoryQuantity
                }
              }
            }
          }`,
          {
            variables: {
              id: booking.productId.startsWith("gid://")
                ? booking.productId
                : `gid://shopify/Product/${booking.productId}`,
            },
          }
        );
        const prodJson = await prodRes.json();
        const qty =
          prodJson?.data?.product?.variants?.nodes?.[0]?.inventoryQuantity;
        if (typeof qty === "number" && qty > 0) {
          maxStock = qty;
        }
      } catch (e) {
        console.warn("Inventory lookup fallback:", e.message);
      }

      const overlappingCount = await prisma.rentalBooking.count({
        where: {
          shop: booking.shop,
          productId: booking.productId,
          id: { not: booking.id },
          status: { notIn: ["RETURNED_OK", "CANCELLED"] },
          startDate: { lte: new Date(breakdown.proposedEndIso) },
          endDate: { gte: new Date(booking.endDate) },
        },
      });

      if (overlappingCount >= maxStock) {
        return Response.json(
          {
            error: `Cannot extend by ${breakdown.addDays} day(s): all available units are already booked by another customer during that period.`,
          },
          { status: 409, headers: CORS_HEADERS }
        );
      }
    }

    if (actionType === "PREVIEW_EXTENSION") {
      return Response.json(
        { success: true, breakdown },
        { headers: CORS_HEADERS }
      );
    }

    if (actionType === "EXTEND_VIA_CHECKOUT") {
      const { admin } = await unauthenticated.admin(booking.shop);
      const lineItems = [
        {
          title: `Rental Extension (${breakdown.addDays} Day${breakdown.addDays > 1 ? "s" : ""}) — ${booking.productTitle}`,
          quantity: breakdown.addDays,
          originalUnitPrice: String(Number(booking.dailyRate || 0).toFixed(2)),
          customAttributes: [
            { key: "_extension_for_booking_id", value: String(booking.id) },
            { key: "_original_order_id", value: cleanOrderId },
            { key: "_new_end_date", value: breakdown.proposedEndIso },
          ],
        },
      ];

      if (breakdown.isOverdue && breakdown.overdueFee > 0) {
        lineItems.push({
          title: `Overdue Late Fee (${breakdown.overdueDays} Day${breakdown.overdueDays > 1 ? "s" : ""}) — ${booking.productTitle}`,
          quantity: breakdown.overdueDays,
          originalUnitPrice: String(Number(booking.dailyRate || 0).toFixed(2)),
        });
      }

      const draftRes = await admin.graphql(
        `#graphql
        mutation draftOrderCreate($input: DraftOrderInput!) {
          draftOrderCreate(input: $input) {
            draftOrder {
              id
              invoiceUrl
            }
            userErrors {
              field
              message
            }
          }
        }`,
        {
          variables: {
            input: {
              email: booking.customerEmail || undefined,
              note: `Rental Extension for ${booking.orderName} (+${breakdown.addDays}d, Overdue: ${breakdown.overdueDays}d)`,
              tags: ["rental-extension", `parent-order-${cleanOrderId}`],
              lineItems,
            },
          },
        }
      );

      const draftJson = await draftRes.json();
      const userErrors = draftJson?.data?.draftOrderCreate?.userErrors || [];
      if (userErrors.length > 0) {
        throw new Error(userErrors[0].message);
      }

      const invoiceUrl =
        draftJson?.data?.draftOrderCreate?.draftOrder?.invoiceUrl;
      return Response.json(
        {
          success: true,
          invoiceUrl,
          message: `Checkout invoice created for $${breakdown.totalCharge.toFixed(2)}. Complete payment on Shopify Checkout to confirm your extended return date.`,
        },
        { headers: CORS_HEADERS }
      );
    }

    if (actionType === "EXTEND_VIA_DEPOSIT") {
      if (!breakdown.canCoverFromDeposit) {
        return Response.json(
          {
            error: `Remaining security deposit ($${breakdown.remainingDeposit.toFixed(2)}) is less than total charge ($${breakdown.totalCharge.toFixed(2)}). Please pay via Shopify Checkout.`,
          },
          { status: 400, headers: CORS_HEADERS }
        );
      }

      const updatedBooking = await prisma.rentalBooking.update({
        where: { id: booking.id },
        data: {
          endDate: new Date(breakdown.proposedEndIso),
          rentalDays:
            (booking.rentalDays || 1) +
            breakdown.overdueDays +
            breakdown.addDays,
          lateFeeAmount: Number(
            ((booking.lateFeeAmount || 0) + breakdown.totalCharge).toFixed(2)
          ),
          status: "EXTENDED",
        },
      });

      return Response.json(
        {
          success: true,
          booking: updatedBooking,
          message: `Confirmed! Rental extended by ${breakdown.addDays} day(s) until ${new Date(
            breakdown.proposedEndIso
          ).toLocaleString("en-US", {
            month: "short",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
          })}. $${breakdown.totalCharge.toFixed(2)} deducted from your Security Deposit (Remaining refundable deposit: $${breakdown.depositAfterDeduction.toFixed(2)}).`,
        },
        { headers: CORS_HEADERS }
      );
    }

    if (actionType === "SCHEDULE_RETURN") {
      const updatedBooking = await prisma.rentalBooking.update({
        where: { id: booking.id },
        data: {
          status: "PICKUP_SCHEDULED",
          pickupDate: new Date(),
          pickupNotes: pickupNotes || "Customer requested return pickup",
        },
      });

      return Response.json(
        {
          success: true,
          booking: updatedBooking,
          message: "Return pickup scheduled. Our courier team has been notified.",
        },
        { headers: CORS_HEADERS }
      );
    }

    return Response.json(
      { error: "Invalid actionType" },
      { status: 400, headers: CORS_HEADERS }
    );
  } catch (err) {
    console.error("Rental customer action error:", err);
    return Response.json(
      { error: err.message || "Failed to process rental action." },
      { status: 500, headers: CORS_HEADERS }
    );
  }
}