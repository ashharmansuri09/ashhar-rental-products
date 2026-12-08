import { authenticate } from "../shopify.server";
import prisma from "../db.server";

export async function loader({ request }) {
  const { cors } = await authenticate.public.customerAccount(request);

  const url = new URL(request.url);
  const rawOrderId = url.searchParams.get("orderId") || "";
  const orderName = url.searchParams.get("orderName") || "";
  const cleanOrderId = rawOrderId.replace("gid://shopify/Order/", "");

  console.log("[CustomerAccount GET]", { cleanOrderId, orderName });

  if (!cleanOrderId && !orderName) {
    return cors(Response.json({ bookings: [] }));
  }

  const orConditions = [];
  if (cleanOrderId) orConditions.push({ shopifyOrderId: cleanOrderId });
  if (orderName) orConditions.push({ orderName });

  const bookings = await prisma.rentalBooking.findMany({
    where: { OR: orConditions },
  });

  return cors(Response.json({ bookings }));
}

export async function action({ request }) {
  const { cors } = await authenticate.public.customerAccount(request);

  try {
    const body = await request.json();
    const { bookingId, actionType, pickupDate } = body;

    const booking = await prisma.rentalBooking.findUnique({
      where: { id: String(bookingId) },
    });

    if (!booking) {
      return cors(
        Response.json(
          { success: false, message: "Rental booking not found." },
          { status: 404 }
        )
      );
    }

    if (actionType === "EXTEND_2_DAYS") {
      const newEnd = new Date(booking.endDate);
      newEnd.setDate(newEnd.getDate() + 2);

      // Verify no other active booking overlaps the 2-day extension window
      const conflict = await prisma.rentalBooking.findFirst({
        where: {
          shop: booking.shop,
          productId: booking.productId,
          id: { not: booking.id },
          status: { notIn: ["RETURNED_OK", "CANCELLED"] },
          startDate: { lte: newEnd },
          endDate: { gt: booking.endDate },
        },
      });

      if (conflict) {
        return cors(
          Response.json(
            {
              success: false,
              message:
                "Cannot extend: another customer has booked this equipment right after your end date.",
            },
            { status: 409 }
          )
        );
      }

      const updated = await prisma.rentalBooking.update({
        where: { id: booking.id },
        data: {
          endDate: newEnd,
          rentalDays: booking.rentalDays + 2,
          status: "EXTENDED",
        },
      });

      return cors(
        Response.json({
          success: true,
          message: `Rental extended by 2 days until ${newEnd.toISOString().split("T")[0]}!`,
          booking: updated,
        })
      );
    }

    if (actionType === "SCHEDULE_PICKUP") {
      if (!pickupDate || !/^\d{4}-\d{2}-\d{2}$/.test(pickupDate)) {
        return cors(
          Response.json(
            { success: false, message: "Enter a valid pickup date in YYYY-MM-DD format." },
            { status: 400 }
          )
        );
      }

      const updated = await prisma.rentalBooking.update({
        where: { id: booking.id },
        data: {
          pickupDate: new Date(`${pickupDate}T10:00:00.000Z`),
          status: "PICKUP_SCHEDULED",
        },
      });

      return cors(
        Response.json({
          success: true,
          message: `Return courier pickup scheduled for ${pickupDate}.`,
          booking: updated,
        })
      );
    }

    return cors(
      Response.json({ success: false, message: "Unsupported action." }, { status: 400 })
    );
  } catch (error) {
    console.error("Customer rental action error:", error);
    return cors(
      Response.json(
        { success: false, message: "Server error updating rental." },
        { status: 500 }
      )
    );
  }
}