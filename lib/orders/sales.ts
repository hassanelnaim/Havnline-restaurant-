import type { OrderPaymentStatus } from "@/lib/database/types";

export type OrderStatusLike = "building" | "confirmed" | "submitted" | "failed" | "cancelled";

/**
 * Whether an order represents money that will actually be collected —
 * the single rule every sales total in the app should use (Overview's
 * "Total sales today", the Orders page's "Today" summary, End of day,
 * exported reports, the weekly digest email).
 *
 * Two things have to both be true:
 * 1. The order wasn't abandoned (not "building", not "cancelled").
 * 2. Payment is actually settled — "paid", or "not_required" (a
 *    pay-at-pickup order that was never gated on payment up front).
 *
 * A phone-payments order sits at status "confirmed" the moment the AI
 * takes it over the phone, *before* the customer has paid — it only
 * reaches payment_status "paid" once they tap the texted Stripe link.
 * Before this existed, every sales total in the app only checked
 * `status`, so an order still waiting on that payment (or one whose
 * payment link expired and was never paid) was counted as revenue the
 * moment the call ended — overstating sales for any restaurant using
 * phone payments. Orders that are still building, or were cancelled
 * (including an expired/failed payment link — see the Connect webhook
 * in app/api/webhooks/stripe-connect/route.ts), never count.
 */
export function countsTowardSales(order: { status: OrderStatusLike | string; payment_status: OrderPaymentStatus | string }): boolean {
  if (order.status === "building" || order.status === "cancelled") return false;
  // A partly refunded order is still a sale, at what was kept (keptCents).
  // It used to drop out entirely: a $40 order with $5 back counted as $0.
  return order.payment_status === "paid" || order.payment_status === "not_required" || order.payment_status === "partially_refunded";
}

type Amounts = { total_cents: number; subtotal_cents?: number | null; tax_cents?: number | null; amount_refunded_cents?: number | null };

/** What the restaurant kept on an order: its total minus anything refunded or discounted. */
export function keptCents(order: Amounts): number {
  return Math.max(0, (order.total_cents || 0) - (order.amount_refunded_cents || 0));
}

/**
 * The order's subtotal and tax, scaled down by the share that was kept, so
 * Net sales and Tax follow refunds the same way Gross does.
 */
export function keptParts(order: Amounts): { subtotalCents: number; taxCents: number } {
  const total = order.total_cents || 0;
  const subtotal = order.subtotal_cents || 0;
  const tax = order.tax_cents || 0;
  const refunded = order.amount_refunded_cents || 0;
  if (!refunded || total <= 0) return { subtotalCents: subtotal, taxCents: tax };
  const share = keptCents(order) / total;
  return { subtotalCents: Math.round(subtotal * share), taxCents: Math.round(tax * share) };
}

/** Gross (kept), net and tax across sales orders. */
export function salesTotals(orders: Amounts[]): { grossCents: number; netCents: number; taxCents: number } {
  let grossCents = 0, netCents = 0, taxCents = 0;
  for (const o of orders) {
    grossCents += keptCents(o);
    const p = keptParts(o);
    netCents += p.subtotalCents;
    taxCents += p.taxCents;
  }
  return { grossCents, netCents, taxCents };
}
