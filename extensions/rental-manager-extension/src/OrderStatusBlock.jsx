import "@shopify/ui-extensions/preact";
import { render } from "preact";
import { useEffect, useState } from "preact/hooks";

// Replace with your active tunnel URL during dev, or your Vercel URL in production
const APP_API_URL = "https://searched-visits-guided-baker.trycloudflare.com/api/rental/customer-action";

export default async () => {
  render(<RentalManagerBlock />, document.body);
};

function RentalManagerBlock() {
  const [orderInfo, setOrderInfo] = useState({
    id: shopify.order?.value?.id || "",
    name: shopify.order?.value?.name || "",
  });
  const [bookings, setBookings] = useState([]);
  const [loading, setLoading] = useState(true);
  const [fetchError, setFetchError] = useState("");
  const [actionLoading, setActionLoading] = useState(false);
  const [feedback, setFeedback] = useState(null);
  const [pickupDates, setPickupDates] = useState({});

  // Subscribe to Preact signal updates when shopify.order hydrates
  useEffect(() => {
    if (shopify.order?.value) {
      setOrderInfo({
        id: shopify.order.value.id || "",
        name: shopify.order.value.name || "",
      });
    }
    const unsubscribe = shopify.order?.subscribe?.((val) => {
      if (val) {
        setOrderInfo({ id: val.id || "", name: val.name || "" });
      }
    });
    return () => unsubscribe?.();
  }, []);

  useEffect(() => {
    if (!orderInfo.id && !orderInfo.name) {
      return;
    }

    async function fetchBookings() {
      setLoading(true);
      setFetchError("");
      try {
        const token = await shopify.sessionToken.get();
        const params = new URLSearchParams();
        if (orderInfo.id) params.set("orderId", orderInfo.id);
        if (orderInfo.name) params.set("orderName", orderInfo.name);

        const res = await fetch(`${APP_API_URL}?${params.toString()}`, {
          headers: {
            Authorization: `Bearer ${token}`,
          },
        });

        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }

        const data = await res.json();
        setBookings(data.bookings || []);
      } catch (err) {
        console.error("Failed to fetch rental details:", err);
        setFetchError(err.message || "Network or CORS error");
      } finally {
        setLoading(false);
      }
    }

    fetchBookings();
  }, [orderInfo.id, orderInfo.name]);

  if (loading) {
    return null;
  }

  if (bookings.length === 0) {
    return (
      <s-section heading="Equipment Rental & Security Deposit Status">
        <s-banner tone={fetchError ? "critical" : "info"}>
          <s-text>
            {fetchError
              ? `API Connection Error (${APP_API_URL}): ${fetchError}`
              : `No active rental items found for ${orderInfo.name || "this order"}.`}
          </s-text>
        </s-banner>
      </s-section>
    );
  }

  async function handleAction(bookingId, actionType) {
    setActionLoading(true);
    setFeedback(null);

    try {
      const token = await shopify.sessionToken.get();
      const res = await fetch(APP_API_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          bookingId,
          actionType,
          pickupDate: pickupDates[bookingId] || "",
        }),
      });

      const data = await res.json();
      if (data.success && data.booking) {
        setBookings((prev) =>
          prev.map((b) => (b.id === bookingId ? data.booking : b))
        );
        setFeedback({ tone: "success", text: data.message });
      } else {
        setFeedback({ tone: "critical", text: data.message || "Action failed." });
      }
    } catch (err) {
      setFeedback({ tone: "critical", text: "Network error contacting rental service." });
    } finally {
      setActionLoading(false);
    }
  }

  return (
    <s-section heading="Equipment Rental & Security Deposit Status">
      <s-stack direction="block" gap="base">
        {feedback && (
          <s-banner tone={feedback.tone}>
            <s-text>{feedback.text}</s-text>
          </s-banner>
        )}

        {bookings.map((booking) => {
          const startStr = new Date(booking.startDate).toISOString().split("T")[0];
          const endStr = new Date(booking.endDate).toISOString().split("T")[0];
          const isReturned = booking.status === "RETURNED_OK";

          return (
            <s-box key={booking.id} padding="base" borderWidth="base" borderRadius="base">
              <s-stack direction="block" gap="small">
                <s-stack direction="inline" gap="small" alignItems="center">
                  <s-text type="strong">{booking.productTitle}</s-text>
                  <s-badge tone={isReturned ? "success" : "info"}>
                    {isReturned ? "RETURNED & VERIFIED" : booking.status}
                  </s-badge>
                </s-stack>

                <s-text>
                  Rental Period: {startStr} to {endStr} ({booking.rentalDays} Days)
                </s-text>

                {isReturned ? (
                  <s-banner tone="success">
                    <s-stack direction="block" gap="small">
                      <s-text type="strong">
                        Security Deposit Refunded: ${Number(booking.refundedAmount || 0).toFixed(2)}
                      </s-text>
                      {Number(booking.lateFeeAmount || 0) > 0 && (
                        <s-text>
                          Late Return Fee Deducted: ${Number(booking.lateFeeAmount).toFixed(2)}
                        </s-text>
                      )}
                      <s-text>
                        Checked in on{" "}
                        {booking.actualReturnedAt
                          ? new Date(booking.actualReturnedAt).toISOString().split("T")[0]
                          : "today"}
                        . Funds return to your original payment method within 3–5 business days.
                      </s-text>
                    </s-stack>
                  </s-banner>
                ) : (
                  <>
                    {booking.pickupDate && (
                      <s-text type="strong">
                        Scheduled Return Pickup:{" "}
                        {new Date(booking.pickupDate).toISOString().split("T")[0]}
                      </s-text>
                    )}

                    <s-divider />

                    <s-button
                      variant="secondary"
                      disabled={actionLoading}
                      onClick={() => handleAction(booking.id, "EXTEND_2_DAYS")}
                    >
                      Extend Rental by 2 Days
                    </s-button>

                    <s-stack direction="inline" gap="small" alignItems="end">
                      <s-text-field
                        label="Return Pickup Date (YYYY-MM-DD)"
                        placeholder={endStr}
                        value={pickupDates[booking.id] || ""}
                        onInput={(e) =>
                          setPickupDates((prev) => ({
                            ...prev,
                            [booking.id]: e.target.value,
                          }))
                        }
                      />
                      <s-button
                        variant="primary"
                        disabled={actionLoading}
                        onClick={() => handleAction(booking.id, "SCHEDULE_PICKUP")}
                      >
                        Schedule Return Pickup
                      </s-button>
                    </s-stack>
                  </>
                )}
              </s-stack>
            </s-box>
          );
        })}
      </s-stack>
    </s-section>
  );
}