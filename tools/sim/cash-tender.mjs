// The tablet's Paid in cash screen: the cash given has to cover what's due,
// it's saved with the change, and shows on the tablet and the dashboard.
// Before migration 054 the order still closes (the cash given just isn't kept).
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");
import { APP, sql, one, scenario, check, note, control, pool, results, runCall, sleep } from "./lib.mjs";
import { createLiveRestaurant } from "./journey.mjs";
import { key, caller, openAllDay, orderFor } from "./calls.mjs";
import { pairTablet } from "./tablet.mjs";

const browser = await chromium.launch();
let R, device;
const api = async (path, { method = "GET", body } = {}) => {
  const r = await fetch(APP + "/api/printer-app" + path, { method, headers: { "content-type": "application/json", authorization: "Bearer " + device }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
};
async function cashOrder() {
  const k = key();
  await control("/ai/script", { key: k, turns: [[{ tools: [{ name: "add_item_to_order", input: { item_name: "Cheeseburger", quantity: 1 } }] }, { text: "Anything else? Any food allergies?" }], [{ tools: [{ name: "confirm_and_place_order", input: { customer_name: "Sam", payment_method: "cash" } }] }, { text: "All set." }]] });
  const c = await runCall({ to: R.number, from: caller(), token: R.token, say: [`a cheeseburger ${k}`, "cash, Sam"] });
  return orderFor(c.callSid);
}

await scenario("cash given: set up", async () => {
  R = await createLiveRestaurant(browser, { name: "Change Diner", label: "change" });
  await openAllDay(R.biz.id);
  device = (await pairTablet(R.page)).body?.deviceToken;
  await sleep(21000);
});

await scenario("cash given: less than due is refused; $20 saves the change", async () => {
  const o = await cashOrder();
  const short = await api(`/today-orders/${o.id}/cash`, { method: "POST", body: { action: "paid", tenderedCents: o.total_cents - 1 } });
  check(short.status === 409 && /less than/.test(short.body?.error || ""), "short -> " + short.status + " " + short.body?.error);
  check(!(await one("select cash_collected_at from orders where id=$1", [o.id])).cash_collected_at, "short amount closed the order");
  const ok = await api(`/today-orders/${o.id}/cash`, { method: "POST", body: { action: "paid", tenderedCents: 2000 } });
  check(ok.status === 200 && ok.body?.success, "paid -> " + ok.status + " " + JSON.stringify(ok.body));
  const row = await one("select payment_status, cash_tendered_cents, cash_change_cents, total_cents from orders where id=$1", [o.id]);
  check(row.payment_status === "paid" && row.cash_tendered_cents === 2000 && row.cash_change_cents === 2000 - row.total_cents, "saved " + JSON.stringify(row));
  const t = (await api("/today-orders")).body.orders.find((x) => x.id === o.id);
  check(t.cash_tendered_cents === 2000 && t.cash_change_cents === 2000 - row.total_cents, "tablet list " + JSON.stringify({ g: t.cash_tendered_cents, c: t.cash_change_cents }));
  await R.page.goto(APP + "/dashboard/orders");
  await R.page.waitForLoadState("networkidle");
  const shown = await R.page.getByTestId("cash-given").first().innerText().catch(() => "");
  check(shown === `Cash given $20.00 · change $${((2000 - row.total_cents) / 100).toFixed(2)}`, "dashboard: " + shown);
});

await scenario("cash given: exact amount -> no change; older tablets without it still work", async () => {
  const o = await cashOrder();
  const ok = await api(`/today-orders/${o.id}/cash`, { method: "POST", body: { action: "paid", tenderedCents: o.total_cents } });
  check(ok.status === 200, "exact -> " + ok.status);
  check((await one("select cash_change_cents from orders where id=$1", [o.id])).cash_change_cents === 0, "change not 0");
  const o2 = await cashOrder();
  const old = await api(`/today-orders/${o2.id}/cash`, { method: "POST", body: { action: "paid" } });
  check(old.status === 200, "no amount -> " + old.status);
  const r2 = await one("select payment_status, cash_tendered_cents from orders where id=$1", [o2.id]);
  check(r2.payment_status === "paid" && r2.cash_tendered_cents === null, "old tablet " + JSON.stringify(r2));
  const bad = await api(`/today-orders/${o2.id}/cash`, { method: "POST", body: { action: "paid", tenderedCents: "20" } });
  check(bad.status === 400 || bad.status === 409, "bad amount -> " + bad.status);
});

await scenario("cash given: before migration 054 the order still closes", async () => {
  await sql("alter table orders drop column cash_tendered_cents, drop column cash_change_cents");
  try {
    const o = await cashOrder();
    const r = await api(`/today-orders/${o.id}/cash`, { method: "POST", body: { action: "paid", tenderedCents: 2000 } });
    check(r.status === 200 && r.body?.success, "without 054 -> " + r.status + " " + JSON.stringify(r.body));
    check((await one("select payment_status from orders where id=$1", [o.id])).payment_status === "paid", "not closed");
    const list = await api("/today-orders");
    check(list.status === 200, "tablet list broke without 054: " + list.status);
  } finally {
    await sql("alter table orders add column if not exists cash_tendered_cents integer, add column if not exists cash_change_cents integer");
  }
  const h = await one("select admin_schema_check()->>'m054' as m");
  check(h.m === "true", "Health doesn't see 054");
});

const fails = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - fails}/${results.length} passed`);
await browser.close();
await pool.end();
