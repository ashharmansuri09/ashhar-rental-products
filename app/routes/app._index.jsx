import crypto from "node:crypto";
import { useLoaderData, useFetcher } from "react-router";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";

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
    return Response.json({ success: false, message: "Booking not found." }, { status: 404 });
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

    const lateFeeAmount = Math.min(booking.depositAmount, lateDays * booking.dailyRate);
    const refundableAmount = Math.max(0, booking.depositAmount - lateFeeAmount);

    let refundNote =
      lateDays > 0
        ? `Overdue by ${lateDays} day(s): $${lateFeeAmount.toFixed(2)} deducted from deposit ($0.00 remaining to refund).`
        : "No deposit held on order.";

    // Trigger Shopify Admin GraphQL refundCreate only if refundableAmount > 0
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
            lateDays > 0
              ? `Security deposit refund after deducting ${lateDays} overdue day(s) late fee ($${lateFeeAmount.toFixed(2)})`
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

        // Attach deposit line item only when full deposit is refunded (no late fee deduction)
        if (depositLine && lateDays === 0) {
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
          lateDays > 0
            ? `Overdue by ${lateDays} day(s): deducted $${lateFeeAmount.toFixed(2)} late fee & refunded remaining $${refundableAmount.toFixed(2)} deposit!`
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
        lateFeeAmount,
        refundedAmount: refundableAmount,
      },
    });

    return Response.json({
      success: true,
      message: `Equipment unlocked! ${refundNote}`,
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
          <s-text>{fetcher.data.message}</s-text>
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

                  // Live preview of overdue fee before admin clicks check-in
                  const previewLateDays = isOverdue
                    ? Math.ceil((now.getTime() - endObj.getTime()) / (1000 * 60 * 60 * 24))
                    : 0;
                  const previewLateFee = Math.min(
                    b.depositAmount,
                    previewLateDays * b.dailyRate
                  );
                  const previewNetRefund = Math.max(0, b.depositAmount - previewLateFee);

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
                        {b.status === "RETURNED_OK" ? (
                          <>
                            {Number(b.lateFeeAmount) > 0 && (
                              <div style={{ fontSize: "11px", color: "#c92a2a" }}>
                                Late Fee Deducted: -${Number(b.lateFeeAmount).toFixed(2)}
                              </div>
                            )}
                            <div style={{ fontSize: "11px", color: "#155724", fontWeight: "600" }}>
                              Refunded: ${Number(b.refundedAmount).toFixed(2)}
                            </div>
                          </>
                        ) : (
                          isOverdue && (
                            <div style={{ fontSize: "11px", color: "#c92a2a" }}>
                              Overdue ({previewLateDays}d): -${previewLateFee.toFixed(2)} → Net
                              Refund: ${previewNetRefund.toFixed(2)}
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
                                background: "#111",
                                color: "#fff",
                                border: "none",
                                borderRadius: "4px",
                                cursor: "pointer",
                                fontSize: "12px",
                              }}
                            >
                              {isOverdue
                                ? `Deduct $${previewLateFee.toFixed(0)} & Refund $${previewNetRefund.toFixed(0)}`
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
                          <span style={{ color: "#6d7175" }}>
                            {b.actualReturnedAt
                              ? `Checked in ${formatDateTime(b.actualReturnedAt)}`
                              : "Closed"}
                          </span>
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