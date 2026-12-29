import Stripe from "stripe";
import prisma from "../db.server";

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

export async function loader({ request }) {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const url = new URL(request.url);
  const sessionId = url.searchParams.get("session_id");
  const bookingId = url.searchParams.get("bookingId");

  // Stripe Setup Checkout complete hone ke baad callback
  if (sessionId && bookingId) {
    try {
      const checkoutSession = await stripe.checkout.sessions.retrieve(sessionId, {
        expand: ["setup_intent"],
      });

      const setupIntent = checkoutSession.setup_intent;
      const paymentMethodId =
        typeof setupIntent?.payment_method === "string"
          ? setupIntent.payment_method
          : setupIntent?.payment_method?.id;

      const customerId =
        typeof checkoutSession.customer === "string"
          ? checkoutSession.customer
          : checkoutSession.customer?.id;

      // loader() ke andar callback section mein:
      if (paymentMethodId && customerId) {
        await prisma.rentalBooking.update({
          where: { id: bookingId },
          data: {
            stripeCustomerId: customerId,
            stripePaymentMethodId: paymentMethodId,
            status: "CONFIRMED", // Gate UNLOCKED: Ready for dispatch/pickup!
          },
        });
      }

      // Customer ko wapas ek simple confirmation page dikhao
      return new Response(
        `<html><body style="font-family:sans-serif;text-align:center;padding:50px;">
          <h2>✅ Card Saved for Overdue Protection</h2>
          <p>You can close this tab and refresh your Shopify Order Status page.</p>
        </body></html>`,
        { status: 200, headers: { "Content-Type": "text/html" } }
      );
    } catch (err) {
      return new Response(`Error saving card: ${err.message}`, { status: 500 });
    }
  }

  return Response.json({ ok: true }, { headers: CORS_HEADERS });
}

export async function action({ request }) {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  try {
    const body = await request.json();
    const cleanOrderId = String(body.orderId || "")
      .replace("gid://shopify/Order/", "")
      .trim();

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
        { error: "Rental booking not found." },
        { status: 404, headers: CORS_HEADERS }
      );
    }

    // Create Stripe Customer if not already saved
    let customerId = booking.stripeCustomerId;
    if (!customerId) {
      const customer = await stripe.customers.create({
        email: booking.customerEmail || undefined,
        metadata: {
          shop: booking.shop,
          shopifyOrderId: booking.shopifyOrderId,
          orderName: booking.orderName,
        },
      });
      customerId = customer.id;
      await prisma.rentalBooking.update({
        where: { id: booking.id },
        data: { stripeCustomerId: customerId },
      });
    }

    const appUrl = "https://ashhar-rental-products.vercel.app";

    // Create $0 Setup Checkout Session for off-session charging
// Create $0 Setup Checkout Session for off-session charging
const session = await stripe.checkout.sessions.create({
    mode: "setup",
    customer: customerId,
    allowed_payment_method_types: ["card"],
    success_url: `${appUrl}/api/rental/setup-card?session_id={CHECKOUT_SESSION_ID}&bookingId=${booking.id}`,
    cancel_url: `${appUrl}/api/rental/setup-card?cancelled=1`,
  });

    return Response.json(
      { success: true, setupUrl: session.url },
      { headers: CORS_HEADERS }
    );
  } catch (err) {
    console.error("Stripe setup-card error:", err);
    return Response.json(
      { error: err.message || "Failed to create Stripe setup session." },
      { status: 500, headers: CORS_HEADERS }
    );
  }
}