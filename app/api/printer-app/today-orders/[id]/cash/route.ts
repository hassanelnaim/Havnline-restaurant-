import { guardRoute } from "@/lib/api/routeGuard";
import { NextRequest, NextResponse } from "next/server";
import { authenticateDevice } from "@/lib/integrations/printer-app";
import { closeCashOrder } from "@/lib/orders/cashOrders";
import { createAdminClient } from "@/lib/supabase/admin";
import { logEvent } from "@/lib/monitoring/callLog";

export const dynamic = "force-dynamic";

function bearerToken(request: NextRequest): string | null {
  const header = request.headers.get("authorization") || "";
  return header.startsWith("Bearer ") ? header.slice(7).trim() : null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * POST /api/printer-app/today-orders/[id]/cash  { action: "paid" | "no_show", tenderedCents? }
 *
 * The tablet's "Paid in cash" and "No-show" buttons on a cash-at-pickup
 * order. Device auth only, no PIN: taking the customer's cash is the
 * everyday end of a cash order, and a no-show moves no money.
 */
async function handlePOST(request: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const device = await authenticateDevice(bearerToken(request));
  if (!device) return NextResponse.json({ success: false, error: "Not paired." }, { status: 401 });
  if (!UUID.test(id)) return NextResponse.json({ success: false, error: "Order not found." }, { status: 404 });
  const body = await request.json().catch(() => null);
  const action = body?.action === "paid" || body?.action === "no_show" ? body.action : null;
  if (!action) return NextResponse.json({ success: false, error: "Unknown action." }, { status: 400 });
  const tendered = body?.tenderedCents;
  if (tendered !== undefined && (typeof tendered !== "number" || !Number.isInteger(tendered) || tendered < 0 || tendered > 1_000_000)) {
    return NextResponse.json({ success: false, error: "Enter the cash given." }, { status: 400 });
  }
  const result = await closeCashOrder(device.businessId, id, action, tendered);
  if (result.success) {
    const { data: o } = await createAdminClient().from("orders").select("call_id, total_cents, customer_name").eq("id", id).maybeSingle();
    const total = `$${((o?.total_cents || 0) / 100).toFixed(2)}`;
    logEvent({
      businessId: device.businessId,
      callId: o?.call_id || null,
      kind: "tablet",
      message:
        action === "paid"
          ? `Tablet: paid in cash ${total}${typeof tendered === "number" ? ` · given $${(tendered / 100).toFixed(2)}` : ""}`
          : `Tablet: marked a no-show (${o?.customer_name || "customer"}, ${total})`,
      data: { orderId: id },
    });
  }
  return NextResponse.json(result, { status: result.success ? 200 : 409 });
}

export const POST = guardRoute("printer-app/today-orders cash POST", handlePOST);
