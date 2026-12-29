import { render } from "preact";
import { useEffect, useState } from "preact/hooks";

const APP_API_URL =
  "https://ashhar-rental-products.vercel.app/api/rental/customer-action";

const SETUP_CARD_URL =
  "https://ashhar-rental-products.vercel.app/api/rental/setup-card";

export default async () => {
  render(<RentalOrderManager />, document.body);
};

function RentalOrderManager() {
  const [booking, setBooking] = useState(null);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [extraDays, setExtraDays] = useState("1");
  const [confirmPreview, setConfirmPreview] = useState(null);
  const [invoiceUrl, setInvoiceUrl] = useState(null);
  const [feedback, setFeedback] = useState(null);
  const [setupUrl, setSetupUrl] = useState(null);

  const orderId = shopify.order?.value?.id;

  useEffect(() => {
    if (!orderId) {
      setLoading(false);
      return;
    }

    fetch(`${APP_API_URL}?orderId=${encodeURIComponent(orderId)}`)
      .then((res) => res.json())
      .then((data) => {
        if (data.error) {
          setFeedback({ tone: "critical", text: data.error });
        } else if (data.booking) {
          setBooking(data.booking);
        }
      })
      .catch((err) =>
        setFeedback({ tone: "critical", text: `API Error: ${err.message}` })
      )
      .finally(() => setLoading(false));
  }, [orderId]);

  if (loading) return null;
  if (!booking && !feedback) return null;

  const formatDateTime = (iso) =>
    new Date(iso).toLocaleString("en-US", {
      month: "short",
      day: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });

  const handleAuthorizeCard = async () => {
    setSubmitting(true);
    setFeedback(null);
    try {
      const res = await fetch(SETUP_CARD_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orderId }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Could not start card setup.");
      setSetupUrl(data.setupUrl);
      setFeedback({
        tone: "info",
        text: "Click 'Open Stripe Card Authorization' below to save your card ($0 charged today).",
      });
    } catch (err) {
      setFeedback({ tone: "critical", text: err.message });
    } finally {
      setSubmitting(false);
    }
  };

  const handlePreview = async () => {
    setSubmitting(true);
    setFeedback(null);
    setInvoiceUrl(null);
    try {
      const res = await fetch(APP_API_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orderId,
          actionType: "PREVIEW_EXTENSION",
          extraDays: Number(extraDays),
        }),
      });
      const data = await res.json();
      if (!res.ok)
        throw new Error(data.error || "Unable to calculate extension.");
      setConfirmPreview(data.breakdown);
    } catch (err) {
      setFeedback({ tone: "critical", text: err.message });
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmAction = async (actionType) => {
    setSubmitting(true);
    setFeedback(null);
    try {
      const res = await fetch(APP_API_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orderId,
          actionType,
          extraDays: Number(extraDays),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Action failed.");

      if (data.booking) setBooking(data.booking);
      if (data.invoiceUrl) setInvoiceUrl(data.invoiceUrl);
      setConfirmPreview(null);
      setFeedback({ tone: "success", text: data.message });
    } catch (err) {
      setFeedback({ tone: "critical", text: err.message });
    } finally {
      setSubmitting(false);
    }
  };

  if (!booking) {
    return (
      <s-section heading="Equipment Rental & Security Deposit Status">
        <s-banner tone="critical">{feedback.text}</s-banner>
      </s-section>
    );
  }

  const isReturned = booking.status === "RETURNED_OK";
  const isAwaitingAuth =
    !isReturned &&
    (booking.status === "AWAITING_CARD_AUTH" || !booking.stripePaymentMethodId);
  const isOverdueNow =
    !isReturned && !isAwaitingAuth && new Date() > new Date(booking.endDate);
  const dailyRate = Number(booking.dailyRate || 0);
  const remainingDeposit = Math.max(
    0,
    Number(booking.depositAmount || 0) - Number(booking.lateFeeAmount || 0)
  );

  return (
    <s-section heading="Equipment Rental & Security Deposit Status">
      <s-stack direction="block" gap="base">
        {isReturned ? (
          <s-banner
            tone="success"
            heading="RETURNED & VERIFIED — Security Deposit Refunded"
          >
            Item passed inspection. Refund issued: $
            {Number(booking.refundedAmount ?? remainingDeposit).toFixed(2)}{" "}
            (Total deductions: ${Number(booking.lateFeeAmount || 0).toFixed(2)}
            ).
          </s-banner>
        ) : isAwaitingAuth ? (
          <s-banner
            tone="critical"
            heading="Action Required: Authorize Card ($0 today) to Release Your Equipment"
          >
            Your rental order is confirmed, but dispatch/pickup is LOCKED until
            you save a valid card on file for overdue/damage protection. No
            amount will be charged today.
          </s-banner>
        ) : (
          <s-banner
            tone={isOverdueNow ? "critical" : "warning"}
            heading={
              isOverdueNow
                ? "OVERDUE RENTAL — Immediate Return or Extension Required"
                : `Active Rental — Status: ${booking.status}`
            }
          >
            Return Deadline: {formatDateTime(booking.endDate)} · Remaining
            Refundable Deposit: ${remainingDeposit.toFixed(2)}
          </s-banner>
        )}

        <s-text>
          <strong>Item:</strong> {booking.productTitle} ({booking.rentalDays}{" "}
          Day{booking.rentalDays > 1 ? "s" : ""})
        </s-text>
        <s-text>
          <strong>Rental Window:</strong> {formatDateTime(booking.startDate)} →{" "}
          {formatDateTime(booking.endDate)}
        </s-text>

        {feedback && <s-banner tone={feedback.tone}>{feedback.text}</s-banner>}

        {invoiceUrl && (
          <s-button variant="primary" href={invoiceUrl} target="_blank">
            Complete Payment on Shopify Checkout
          </s-button>
        )}

        {!isReturned && (
          <s-stack direction="block" gap="base">
            {booking.stripePaymentMethodId ? (
              <s-banner tone="success">
                Card on file authorized — Equipment cleared for dispatch/pickup.
              </s-banner>
            ) : (
              <s-stack direction="block" gap="tight">
                <s-button
                  variant="primary"
                  disabled={submitting}
                  onClick={handleAuthorizeCard}
                >
                  Authorize Card to Release Equipment ($0 today)
                </s-button>
                {setupUrl && (
                  <s-button variant="primary" href={setupUrl} target="_blank">
                    Open Stripe Card Authorization →
                  </s-button>
                )}
              </s-stack>
            )}

            <s-select
              label="Extend Active Rental (1 to 5 Days)"
              value={extraDays}
              onChange={(e) => {
                setExtraDays(e.target.value);
                setConfirmPreview(null);
              }}
            >
              {[1, 2, 3, 4, 5].map((day) => (
                <s-option key={day} value={String(day)}>
                  Extend by {day} Day{day > 1 ? "s" : ""} (+$
                  {(day * dailyRate).toFixed(2)})
                </s-option>
              ))}
            </s-select>

            {!confirmPreview ? (
              <s-stack direction="inline" gap="base">
                <s-button
                  variant="primary"
                  disabled={submitting}
                  onClick={handlePreview}
                >
                  {submitting
                    ? "Checking Availability..."
                    : "Review Extension & Charges"}
                </s-button>

                <s-button
                  variant="secondary"
                  disabled={
                    submitting || booking.status === "PICKUP_SCHEDULED"
                  }
                  onClick={() => handleConfirmAction("SCHEDULE_RETURN")}
                >
                  {booking.status === "PICKUP_SCHEDULED"
                    ? "Return Pickup Scheduled"
                    : "Schedule Return Pickup"}
                </s-button>
              </s-stack>
            ) : (
              <s-banner
                tone={confirmPreview.isOverdue ? "critical" : "info"}
                heading="Confirm Rental Extension & Payment Breakdown"
              >
                <s-stack direction="block" gap="tight">
                  <s-text>
                    • Extension Fee ({confirmPreview.addDays} day
                    {confirmPreview.addDays > 1 ? "s" : ""}): $
                    {confirmPreview.extensionFee.toFixed(2)}
                  </s-text>
                  {confirmPreview.isOverdue && (
                    <s-text>
                      • Overdue Late Fee ({confirmPreview.overdueDays} overdue
                      day{confirmPreview.overdueDays > 1 ? "s" : ""}): $
                      {confirmPreview.overdueFee.toFixed(2)}
                    </s-text>
                  )}
                  <s-text>
                    •{" "}
                    <strong>
                      Total Payable: ${confirmPreview.totalCharge.toFixed(2)}
                    </strong>
                  </s-text>
                  <s-text>
                    • New Return Deadline:{" "}
                    {formatDateTime(confirmPreview.proposedEndIso)}
                  </s-text>
                  <s-text>
                    • <strong>Security Deposit Impact:</strong> Held Deposit is
                    ${confirmPreview.remainingDeposit.toFixed(2)}. If deducted
                    from deposit, ${confirmPreview.totalCharge.toFixed(2)} will
                    be deducted and $
                    {confirmPreview.depositAfterDeduction.toFixed(2)} will
                    remain refundable.
                  </s-text>

                  <s-stack direction="inline" gap="base">
                    <s-button
                      variant="primary"
                      disabled={submitting}
                      onClick={() =>
                        handleConfirmAction("EXTEND_VIA_CHECKOUT")
                      }
                    >
                      Pay ${confirmPreview.totalCharge.toFixed(2)} via Checkout
                    </s-button>

                    {confirmPreview.canCoverFromDeposit && (
                      <s-button
                        variant="secondary"
                        disabled={submitting}
                        onClick={() =>
                          handleConfirmAction("EXTEND_VIA_DEPOSIT")
                        }
                      >
                        Confirm & Deduct from Deposit
                      </s-button>
                    )}

                    <s-button
                      variant="plain"
                      disabled={submitting}
                      onClick={() => setConfirmPreview(null)}
                    >
                      Cancel
                    </s-button>
                  </s-stack>
                </s-stack>
              </s-banner>
            )}
          </s-stack>
        )}
      </s-stack>
    </s-section>
  );
}