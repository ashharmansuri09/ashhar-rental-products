
import crypto from "node:crypto";
import { useLoaderData, useFetcher } from "react-router";
import Stripe from "stripe";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";


const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

function formatDateTime(dateInput) {
  const d = new Date(dateInput);
  return d.toLocaleString("en-US", {
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  });
}

function extractInvoiceUrl(pickupNotes) {
  if (!pickupNotes || !pickupNotes.includes("Invoice: ")) return null;
  return pickupNotes.split("Invoice: ")[1]?.trim() || null;
}

export async function loader({ request }) {
  const { session } = await authenticate.admin(request);
  const bookings = await prisma.rentalBooking.findMany({
    where: { shop: session.shop },
    orderBy: { createdAt: "desc" },
  });
  return Response.json({ bookings });
}

export async function action({ request }) {
  const { admin, session } = await authenticate.admin(request);
  const formData = await request.formData();
  const bookingId = formData.get("bookingId");
  const intent = formData.get("intent"); // "MARK_RETURNED" | "MARK_DAMAGED"

  const booking = await prisma.rentalBooking.findUnique({
    where: { id: String(bookingId) },
  });

  if (!booking || booking.shop !== session.shop) {
    return Response.json(
      { success: false, message: "Booking not found." },
      { status: 404 }
    );
  }

  if (intent === "MARK_DAMAGED") {
    await prisma.rentalBooking.update({
      where: { id: booking.id },
      data: {
        status: "OVERDUE",
        conditionStatus: "DAMAGED_HOLD",
        actualReturnedAt: new Date(),
      },
    });
    return Response.json({
      success: true,
      message: "Item locked under DAMAGED_HOLD. Full deposit retained.",
    });
  }

  if (intent === "MARK_RETURNED") {
    const now = new Date();
    const endDate = new Date(booking.endDate);

    // Charge 1 full late day for every started 24-hour overdue period (Math.ceil)
    let lateDays = 0;
    if (now > endDate) {
      const diffMs = now.getTime() - endDate.getTime();
      lateDays = Math.ceil(diffMs / (1000 * 60 * 60 * 24));
    }

    // Waterfall Calculation: account for any prior deposit deductions (e.g. self-serve extensions)
    const alreadyDeducted = Number(booking.lateFeeAmount || 0);
    const depositHeld = Number(booking.depositAmount || 0);
    const remainingDeposit = Math.max(0, depositHeld - alreadyDeducted);

    const rawLateFee = Number((lateDays * Number(booking.dailyRate || 0)).toFixed(2));
    const deductedFromDeposit = Math.min(remainingDeposit, rawLateFee);
    const totalLateFee = Number((alreadyDeducted + deductedFromDeposit).toFixed(2));
    const refundableAmount = Number(
      Math.max(0, remainingDeposit - deductedFromDeposit).toFixed(2)
    );
    const balanceDue = Number(Math.max(0, rawLateFee - remainingDeposit).toFixed(2));

    let invoiceUrl = null;
    let refundNote =
      lateDays > 0
        ? `Overdue by ${lateDays} day(s) ($${rawLateFee.toFixed(2)}): $${deductedFromDeposit.toFixed(2)} absorbed from deposit.`
        : "No deposit held on order.";

    // Case A: Late fee exceeds remaining deposit -> Create Shopify Draft Order Invoice for balanceDue
  // Case A: Late fee exceeds remaining deposit -> Try Stripe Auto-Charge first, else Draft Order Invoice
  let autoCharged = false;

  if (balanceDue > 0) {
    if (booking.stripeCustomerId && booking.stripePaymentMethodId) {
      try {
        const paymentIntent = await stripe.paymentIntents.create({
          amount: Math.round(balanceDue * 100), // dollars to cents
          currency: "usd",
          customer: booking.stripeCustomerId,
          payment_method: booking.stripePaymentMethodId,
          off_session: true,
          confirm: true,
          description: `Overdue Balance Due for ${booking.orderName} (${lateDays}d late)`,
        });

        if (paymentIntent.status === "succeeded") {
          autoCharged = true;
          refundNote += ` Auto-charged $${balanceDue.toFixed(2)} to card on file! (Stripe PI: ${paymentIntent.id})`;
        }
      } catch (stripeErr) {
        console.error("Stripe auto-charge failed, falling back to invoice:", stripeErr.message);
      }
    }

    if (!autoCharged) {
      try {
        const draftRes = await admin.graphql(
          `#graphql
          mutation CreateBalanceDueInvoice($input: DraftOrderInput!) {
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
                note: `Overdue Balance Due for ${booking.orderName}: ${lateDays} overdue day(s) = $${rawLateFee.toFixed(2)} minus $${deductedFromDeposit.toFixed(2)} remaining deposit.`,
                tags: ["rental-balance-due", `parent-order-${booking.shopifyOrderId}`],
                lineItems: [
                  {
                    title: `Overdue Rental Balance Due (${booking.productTitle} — ${lateDays}d late)`,
                    quantity: 1,
                    originalUnitPrice: balanceDue.toFixed(2),
                  },
                ],
              },
            },
          }
        );

        const draftJson = await draftRes.json();
        const draftErrors = draftJson?.data?.draftOrderCreate?.userErrors || [];
        if (draftErrors.length === 0) {
          invoiceUrl = draftJson?.data?.draftOrderCreate?.draftOrder?.invoiceUrl || null;
          refundNote += ` Remaining Balance Due: $${balanceDue.toFixed(2)}. Invoice created!`;
        } else {
          refundNote += ` Remaining Balance Due: $${balanceDue.toFixed(2)} (Draft Order error: ${draftErrors[0].message}).`;
        }
      } catch (err) {
        console.error("Draft Order Balance Due error:", err);
        refundNote += ` Remaining Balance Due: $${balanceDue.toFixed(2)} (manual invoice required).`;
      }
    }
  }
    // Case B: Remaining refundable amount > 0 -> Trigger Shopify Admin GraphQL refundCreate
    if (refundableAmount > 0) {
      try {
        const orderGid = `gid://shopify/Order/${booking.shopifyOrderId}`;

        const orderQuery = await admin.graphql(
          `#graphql
          query GetOrderForRefund($id: ID!) {
            order(id: $id) {
              currencyCode
              transactions(first: 10) {
                id
                kind
                status
                gateway
              }
              lineItems(first: 20) {
                nodes {
                  id
                  title
                  quantity
                }
              }
            }
          }`,
          { variables: { id: orderGid } }
        );

        const orderJson = await orderQuery.json();
        if (orderJson.errors) {
          throw new Error(orderJson.errors[0].message);
        }

        const orderData = orderJson?.data?.order;
        const parentTx = (orderData?.transactions || []).find(
          (t) => (t.kind === "SALE" || t.kind === "CAPTURE") && t.status === "SUCCESS"
        );

        const depositLine = (orderData?.lineItems?.nodes || []).find((li) =>
          li.title.toLowerCase().includes("security deposit")
        );

        if (!parentTx) {
          return Response.json({
            success: false,
            message: "Cannot check in: Order payment is not captured yet.",
          });
        }

        const refundInput = {
          orderId: orderGid,
          currency: orderData.currencyCode,
          note:
            totalLateFee > 0
              ? `Security deposit refund after deducting $${totalLateFee.toFixed(2)} total extension/overdue fee(s)`
              : "Full refundable security deposit returned after equipment inspection",
          notify: true,
          transactions: [
            {
              orderId: orderGid,
              parentId: parentTx.id,
              amount: refundableAmount.toFixed(2),
              kind: "REFUND",
              gateway: parentTx.gateway,
            },
          ],
        };

        // Attach deposit line item only when full deposit is refunded (no deductions)
        if (depositLine && totalLateFee === 0) {
          refundInput.refundLineItems = [
            {
              lineItemId: depositLine.id,
              quantity: depositLine.quantity,
              restockType: "NO_RESTOCK",
            },
          ];
        }

        const idempotencyKey = crypto.randomUUID();

        const refundRes = await admin.graphql(
          `#graphql
          mutation RefundSecurityDeposit($input: RefundInput!, $idempotencyKey: String!) {
            refundCreate(input: $input) @idempotent(key: $idempotencyKey) {
              refund {
                id
              }
              userErrors {
                field
                message
              }
            }
          }`,
          {
            variables: {
              input: refundInput,
              idempotencyKey,
            },
          }
        );

        const refundJson = await refundRes.json();
        const userErrors = refundJson?.data?.refundCreate?.userErrors || [];
        if (userErrors.length > 0) {
          return Response.json({
            success: false,
            message: `Refund blocked by Shopify (equipment remains locked): ${userErrors[0].message}`,
          });
        }

        refundNote =
          totalLateFee > 0
            ? `Deducted $${totalLateFee.toFixed(2)} total late/extension fee & refunded remaining $${refundableAmount.toFixed(2)} deposit!`
            : `Refunded full $${refundableAmount.toFixed(2)} deposit to customer!`;
      } catch (err) {
        console.error(
          "Refund error details:",
          JSON.stringify(err?.graphQLErrors || err, null, 2)
        );
        const gqlMsg = err?.graphQLErrors?.[0]?.message || err.message;
        return Response.json({
          success: false,
          message: `Refund failed (equipment remains locked): ${gqlMsg}`,
        });
      }
    }

    await prisma.rentalBooking.update({
      where: { id: booking.id },
      data: {
        status: "RETURNED_OK",
        conditionStatus: "RETURNED_OK",
        actualReturnedAt: now,
        lateFeeAmount: totalLateFee,
        refundedAmount: refundableAmount,
        pickupNotes:
          balanceDue > 0
            ? autoCharged
              ? `STRIPE_AUTO_CHARGED:$${balanceDue.toFixed(2)}`
              : `BALANCE_DUE:$${balanceDue.toFixed(2)}${invoiceUrl ? ` | Invoice: ${invoiceUrl}` : ""}`
            : booking.pickupNotes,
      },
    });

    return Response.json({
      success: true,
      message: `Equipment unlocked! ${refundNote}`,
      invoiceUrl,
    });
  }

  return Response.json({ success: false, message: "Invalid intent" }, { status: 400 });
}

export default function RentalDashboard() {
  const { bookings } = useLoaderData();
  const fetcher = useFetcher();
  const now = new Date();

  return (
    <s-page heading="Rental & Real-Time Return Inspection Engine">
      {fetcher.data?.message && (
        <s-banner tone={fetcher.data.success ? "success" : "critical"}>
          <s-text>
            {fetcher.data.message}{" "}
            {fetcher.data.invoiceUrl && (
              <a
                href={fetcher.data.invoiceUrl}
                target="_blank"
                rel="noopener noreferrer"
                style={{ fontWeight: "700", textDecoration: "underline", color: "inherit" }}
              >
                Open Balance Invoice →
              </a>
            )}
          </s-text>
        </s-banner>
      )}

      <s-section heading="Active & Completed Equipment Rentals (24-Hour Rolling Windows)">
        {bookings.length === 0 ? (
          <s-box padding="base" borderWidth="base" borderRadius="base">
            <s-text>
              No rental bookings yet. Place a test order on your storefront to lock dates.
            </s-text>
          </s-box>
        ) : (
          <s-box padding="base" borderWidth="base" borderRadius="base">
            <table
              style={{
                width: "100%",
                borderCollapse: "collapse",
                textAlign: "left",
                fontSize: "13px",
              }}
            >
              <thead>
                <tr style={{ borderBottom: "1px solid #e1e3e5" }}>
                  <th style={{ padding: "10px" }}>Order</th>
                  <th style={{ padding: "10px" }}>Product</th>
                  <th style={{ padding: "10px" }}>24h Rolling Window</th>
                  <th style={{ padding: "10px" }}>Deposit &amp; Late Fee</th>
                  <th style={{ padding: "10px" }}>Inspection Status</th>
                  <th style={{ padding: "10px" }}>Real-Time Check-In Action</th>
                </tr>
              </thead>
              <tbody>
                {bookings.map((b) => {
                  const endObj = new Date(b.endDate);
                  const isOverdue =
                    now > endObj && !["RETURNED_OK", "CANCELLED"].includes(b.status);

                  const alreadyDeducted = Number(b.lateFeeAmount || 0);
                  const remainingDeposit = Math.max(
                    0,
                    Number(b.depositAmount || 0) - alreadyDeducted
                  );

                  // Live waterfall preview of overdue fee before admin clicks check-in
                  const previewLateDays = isOverdue
                    ? Math.ceil((now.getTime() - endObj.getTime()) / (1000 * 60 * 60 * 24))
                    : 0;
                  const previewRawLateFee = previewLateDays * Number(b.dailyRate || 0);
                  const previewDeducted = Math.min(remainingDeposit, previewRawLateFee);
                  const previewNetRefund = Math.max(0, remainingDeposit - previewDeducted);
                  const previewBalanceDue = Math.max(0, previewRawLateFee - remainingDeposit);

                  const savedInvoiceUrl = extractInvoiceUrl(b.pickupNotes);
                  const hasBalanceDue = b.pickupNotes?.includes("BALANCE_DUE:");

                  return (
                    <tr key={b.id} style={{ borderBottom: "1px solid #f1f2f3" }}>
                      <td style={{ padding: "10px", fontWeight: "600" }}>{b.orderName}</td>
                      <td style={{ padding: "10px" }}>{b.productTitle}</td>
                      <td style={{ padding: "10px" }}>
                        <div>{formatDateTime(b.startDate)}</div>
                        <div style={{ color: "#6d7175", fontSize: "12px" }}>
                          → {formatDateTime(endObj)} ({b.rentalDays} × 24h)
                        </div>
                      </td>
                      <td style={{ padding: "10px" }}>
                        <div>Deposit: ${Number(b.depositAmount).toFixed(2)}</div>
                        {alreadyDeducted > 0 && b.status !== "RETURNED_OK" && (
                          <div style={{ fontSize: "11px", color: "#b45309" }}>
                            Prior Deducted: -${alreadyDeducted.toFixed(2)} (Left: $
                            {remainingDeposit.toFixed(2)})
                          </div>
                        )}
                        {b.status === "RETURNED_OK" ? (
                          <>
                            {Number(b.lateFeeAmount) > 0 && (
                              <div style={{ fontSize: "11px", color: "#c92a2a" }}>
                                Late/Ext Fee Deducted: -${Number(b.lateFeeAmount).toFixed(2)}
                              </div>
                            )}
                            <div style={{ fontSize: "11px", color: "#155724", fontWeight: "600" }}>
                              Refunded: ${Number(b.refundedAmount).toFixed(2)}
                            </div>
                            {hasBalanceDue && (
                              <div style={{ fontSize: "11px", color: "#b91c1c", fontWeight: "700" }}>
                                {b.pickupNotes.split(" | ")[0]}
                              </div>
                            )}
                          </>
                        ) : (
                          isOverdue && (
                            <div style={{ fontSize: "11px", color: "#c92a2a" }}>
                              Overdue ({previewLateDays}d): ${previewRawLateFee.toFixed(2)}
                              {previewBalanceDue > 0 ? (
                                <div style={{ fontWeight: "700" }}>
                                  Deposit exhausted! Extra Due: ${previewBalanceDue.toFixed(2)}
                                </div>
                              ) : (
                                <div>
                                  -${previewDeducted.toFixed(2)} → Net Refund: $
                                  {previewNetRefund.toFixed(2)}
                                </div>
                              )}
                            </div>
                          )
                        )}
                      </td>
                      <td style={{ padding: "10px" }}>
                        <span
                          style={{
                            padding: "4px 8px",
                            borderRadius: "4px",
                            fontSize: "11px",
                            fontWeight: "600",
                            background: isOverdue
                              ? "#ffd2d2"
                              : b.status === "RETURNED_OK"
                              ? "#d4edda"
                              : "#fff3cd",
                            color: isOverdue
                              ? "#8a1f1f"
                              : b.status === "RETURNED_OK"
                              ? "#155724"
                              : "#856404",
                          }}
                        >
                          {isOverdue ? "OVERDUE (LOCKED)" : b.status}
                        </span>
                      </td>
                      <td style={{ padding: "10px" }}>
                        {!["RETURNED_OK", "CANCELLED"].includes(b.status) ? (
                          <fetcher.Form method="post" style={{ display: "flex", gap: "6px" }}>
                            <input type="hidden" name="bookingId" value={b.id} />
                            <button
                              type="submit"
                              name="intent"
                              value="MARK_RETURNED"
                              disabled={fetcher.state !== "idle"}
                              style={{
                                padding: "6px 10px",
                                background: previewBalanceDue > 0 ? "#b91c1c" : "#111",
                                color: "#fff",
                                border: "none",
                                borderRadius: "4px",
                                cursor: "pointer",
                                fontSize: "12px",
                              }}
                            >
                              {isOverdue
                                ? previewBalanceDue > 0
                                  ? `Keep $${remainingDeposit.toFixed(0)} & Invoice $${previewBalanceDue.toFixed(0)}`
                                  : `Deduct $${previewDeducted.toFixed(0)} & Refund $${previewNetRefund.toFixed(0)}`
                                : "Mark Returned & Refund"}
                            </button>
                            <button
                              type="submit"
                              name="intent"
                              value="MARK_DAMAGED"
                              disabled={fetcher.state !== "idle"}
                              style={{
                                padding: "6px 10px",
                                background: "#fff",
                                color: "#c92a2a",
                                border: "1px solid #c92a2a",
                                borderRadius: "4px",
                                cursor: "pointer",
                                fontSize: "12px",
                              }}
                            >
                              Damage Hold
                            </button>
                          </fetcher.Form>
                        ) : (
                          <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                            <span style={{ color: "#6d7175" }}>
                              {b.actualReturnedAt
                                ? `Checked in ${formatDateTime(b.actualReturnedAt)}`
                                : "Closed"}
                            </span>
                            {savedInvoiceUrl && (
                              <a
                                href={savedInvoiceUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                style={{
                                  fontSize: "11px",
                                  fontWeight: "600",
                                  color: "#b91c1c",
                                  textDecoration: "underline",
                                }}
                              >
                                View Balance Due Invoice →
                              </a>
                            )}
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </s-box>
        )}
      </s-section>
    </s-page>
  );
}