import prisma from "../db.server";

export async function loader({ request }) {
  const url = new URL(request.url);
  const shop = url.searchParams.get("shop");
  const productId = url.searchParams.get("productId");

  // Allow 0 stock without forcing Math.max(1, ...)
  const rawStock = parseInt(url.searchParams.get("stock") ?? "0", 10);
  const stockUnits = Number.isNaN(rawStock) ? 0 : Math.max(0, rawStock);

  if (!shop || !productId) {
    return Response.json({ error: "Missing shop or productId" }, { status: 400 });
  }

  const cleanProductId = productId.replace("gid://shopify/Product/", "");
  const now = new Date();
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);

  // Fetch all bookings not yet physically checked in (RETURNED_OK) or CANCELLED
  const activeBookings = await prisma.rentalBooking.findMany({
    where: {
      shop,
      productId: cleanProductId,
      status: { notIn: ["RETURNED_OK", "CANCELLED"] },
    },
    select: {
      startDate: true,
      endDate: true,
      conditionStatus: true,
    },
    orderBy: {
      endDate: "asc",
    },
  });

  // Track unit count and earliest release timestamp per YYYY-MM-DD
  const dailyCounts = {};
  const dailyEarliestRelease = {};
  let earliestActiveReturnIso = null;

  const holdUntilIfOverdue = new Date(today);
  holdUntilIfOverdue.setDate(holdUntilIfOverdue.getDate() + 2);

  for (const b of activeBookings) {
    const start = new Date(b.startDate);
    start.setHours(0, 0, 0, 0);

    const exactEnd = new Date(b.endDate);
    let effectiveEndDay = new Date(exactEnd);
    effectiveEndDay.setHours(0, 0, 0, 0);

    // Keep overdue unreturned units locked for today + 2 days until admin check-in
    let releaseTimestamp = exactEnd;
    if (effectiveEndDay < today && b.conditionStatus !== "RETURNED_OK") {
      effectiveEndDay = new Date(holdUntilIfOverdue);
      releaseTimestamp = new Date(holdUntilIfOverdue);
    }

    if (effectiveEndDay < today) continue;

    if (
      !earliestActiveReturnIso ||
      releaseTimestamp.getTime() < new Date(earliestActiveReturnIso).getTime()
    ) {
      earliestActiveReturnIso = releaseTimestamp.toISOString();
    }

    const cursor = new Date(Math.max(start.getTime(), today.getTime()));
    while (cursor <= effectiveEndDay) {
      const dateKey = cursor.toISOString().split("T")[0];
      dailyCounts[dateKey] = (dailyCounts[dateKey] || 0) + 1;

      const existingRelease = dailyEarliestRelease[dateKey];
      if (
        !existingRelease ||
        releaseTimestamp.getTime() < new Date(existingRelease).getTime()
      ) {
        dailyEarliestRelease[dateKey] = releaseTimestamp.toISOString();
      }

      cursor.setDate(cursor.getDate() + 1);
    }
  }

  const blockedDates =
    stockUnits === 0
      ? []
      : Object.keys(dailyCounts).filter((dateKey) => dailyCounts[dateKey] >= stockUnits);

  const todayKey = today.toISOString().split("T")[0];
  const bookedToday = dailyCounts[todayKey] || 0;
  const availableToday = Math.max(0, stockUnits - bookedToday);

  return Response.json(
    {
      productId: cleanProductId,
      stockUnits,
      availableToday,
      dailyCounts,
      dailyEarliestRelease,
      earliestActiveReturnIso,
      blockedDates,
    },
    {
      headers: {
        "Cache-Control": "no-store, no-cache, must-revalidate",
      },
    }
  );
}