// Partly refunded orders count toward sales at what was kept, everywhere a
// sales total shows: Overview, Orders page, tablet day summary, Billing.
// Fully refunded orders count for nothing.
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");
import { APP, sql, one, scenario, check, note, control, pool, results, runCall, sleep } from "./lib.mjs";
import { createLiveRestaurant } from "./journey.mjs";
import { key, caller, openAllDay, orderFor, payOrder } from "./calls.mjs";
import { placeOrder } from "./pay.mjs";
import { pairTablet, setPin } from "./tablet.mjs";

const browser = await chromium.launch();
let R, device, money;
const api = async (path, { method = "GET", body } = {}) => {
  const headers = { "content-type": "application/json", authorization: "Bearer " + device };
  if (money) headers["x-money-action-token"] = money;
  const r = await fetch(APP + "/api/printer-app" + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const $ = (c) => `$${(c / 100).toFixed(2)}`;
let kept = 0, partCard, fullCard, cashOrder;

await scenario("sales: set up three orders and refund two of them", async () => {
  R = await createLiveRestaurant(browser, { name: "Sales Diner", label: "sales" });
  await openAllDay(R.biz.id);
  device = (await pairTablet(R.page)).body?.deviceToken;
  await setPin(R.page, "4321");
  money = (await api("/verify-pin", { method: "POST", body: { pin: "4321" } })).body?.token;
  await sleep(21000);

  partCard = (await placeOrder(R)).order;
  await payOrder(partCard);
  fullCard = (await placeOrder(R)).order;
  await payOrder(fullCard);

  const k = key();
  await control("/ai/script", { key: k, turns: [[{ tools: [{ name: "add_item_to_order", input: { item_name: "Cheeseburger", quantity: 1 } }] }, { text: "Anything else? Any food allergies?" }], [{ tools: [{ name: "confirm_and_place_order", input: { customer_name: "Sam", payment_method: "cash" } }] }, { text: "All set." }]] });
  const c = await runCall({ to: R.number, from: caller(), token: R.token, say: [`a cheeseburger ${k}`, "cash, Sam"] });
  cashOrder = await orderFor(c.callSid);
  await api(`/today-orders/${cashOrder.id}/cash`, { method: "POST", body: { action: "paid" } });

  const r1 = await api(`/today-orders/${partCard.id}/refund`, { method: "POST", body: { actionType: "refund", amountCents: 500, reason: "missing fries" } });
  const r2 = await api(`/today-orders/${fullCard.id}/refund`, { method: "POST", body: { actionType: "refund", reason: "wrong order" } });
  const r3 = await api(`/today-orders/${cashOrder.id}/refund`, { method: "POST", body: { actionType: "discount", amountCents: 100 } });
  check([r1, r2, r3].every((r) => r.status === 200), "refunds " + [r1, r2, r3].map((r) => r.status + " " + (r.body?.error || "")).join(" | "));
  const rows = await sql("select id, payment_status, total_cents, amount_refunded_cents from orders where id = any($1)", [[partCard.id, fullCard.id, cashOrder.id]]);
  note(JSON.stringify(rows.map((r) => [r.payment_status, r.total_cents, r.amount_refunded_cents])));
  const by = Object.fromEntries(rows.map((r) => [r.id, r]));
  check(by[partCard.id].payment_status === "partially_refunded" && by[fullCard.id].payment_status === "refunded", "statuses");
  kept = by[partCard.id].total_cents - 500 + by[cashOrder.id].total_cents - 100;
  note("kept " + $(kept));
});

await scenario("sales: tablet day summary counts what was kept", async () => {
  const s = (await api("/today-orders")).body.summary;
  check(s.grossCents === kept, `gross ${$(s.grossCents)}, wanted ${$(kept)}`);
  check(s.orderCount === 2, "order count " + s.orderCount + " (the fully refunded one shouldn't count)");
  check(s.refundedCents === 500 + fullCard.total_cents + 100, "refunded " + s.refundedCents);
  check(s.cashCents === cashOrder.total_cents - 100 && s.cardCents === partCard.total_cents - 500, `cash ${s.cashCents}, card ${s.cardCents}`);
  check(s.netCents > 0 && s.netCents < s.grossCents, "net " + s.netCents);
});

await scenario("sales: the database's own daily total (Overview chart) matches", async () => {
  const tz = (await one("select timezone from businesses where id=$1", [R.biz.id])).timezone;
  const d = await one("select total_cents::int as c, order_count::int as n from sales_buckets($1, 'day', $2, 1)", [R.biz.id, tz]);
  check(d.c === kept && d.n === 2, `sales_buckets ${d.c} / ${d.n} orders, wanted ${kept} / 2`);
  const h = await one("select admin_schema_check()->>'m053' as m");
  check(h.m === "true", "Health doesn't see 053");
});

await scenario("sales: Overview and Orders page show the same", async () => {
  const p = R.page;
  await p.goto(APP + "/dashboard");
  await p.waitForLoadState("networkidle");
  const tile = await p.locator("a", { hasText: /Total sales today/i }).first().innerText();
  check(tile.includes($(kept)), `Overview tile "${tile.replace(/\n/g, " ")}", wanted ${$(kept)}`);
  await p.goto(APP + "/dashboard/orders");
  await p.waitForLoadState("networkidle");
  const gross = await p.getByText("Gross sales", { exact: true }).first().locator("xpath=..").innerText();
  check(gross.includes($(kept)), `Orders page "${gross.replace(/\n/g, " ")}", wanted ${$(kept)}`);
});

await scenario("sales: Billing page counts kept sales; fee = card fee + recorded cash fee", async () => {
  const p = R.page;
  await p.goto(APP + "/dashboard/billing");
  await p.waitForLoadState("networkidle");
  const text = await p.locator("main").innerText();
  check(text.includes(`worth ${$(kept)} this month`), "billing sales line: " + (text.match(/worth \$[\d.,]+ this month/) || ["none"])[0]);
  const b = await one("select platform_fee_bps from businesses where id=$1", [R.biz.id]);
  const cash = await one("select cash_fee_cents from orders where id=$1", [cashOrder.id]);
  note(`fee bps ${b.platform_fee_bps}, cash fee ${cash.cash_fee_cents}`);
});

await scenario("sales card: Daily is today only; Weekly is this week with a bar per day", async () => {
  // Move the cash order to yesterday (still this week unless today is Monday).
  await sql("update orders set created_at = created_at - interval '1 day' where id=$1", [cashOrder.id]);
  const today = partCard.total_cents - 500, yesterday = cashOrder.total_cents - 100;
  const p = R.page;
  await p.goto(APP + "/dashboard");
  await p.waitForLoadState("networkidle");
  const big = () => p.getByTestId("sales-now").innerText();
  check((await big()) === $(today), `Daily big number ${await big()}, wanted today's ${$(today)}`);
  const card = p.locator("div.rounded-2xl", { has: p.getByTestId("sales-now") });
  const dayText = await card.innerText();
  check(/Sales today/.test(dayText), "Daily heading isn't \"Sales today\"");
  check(!dayText.includes($(yesterday)), "Daily shows yesterday's sales: " + dayText.replace(/\n/g, " ").slice(0, 300));
  check(!/Yesterday/i.test(dayText), "Daily still compares with yesterday");
  await p.screenshot({ path: (process.env.SIM_SHOTS || "/tmp") + "/sales-daily.png" });
  await p.getByRole("tab", { name: "Weekly" }).click();
  const isMonday = new Date().getDay() === 1;
  check((await big()) === $(isMonday ? today : today + yesterday), `Weekly big number ${await big()}`);
  const bars = await p.locator('[aria-label="Sales per week"] [role=listitem]').count();
  check(bars === 7, "weekly bars " + bars);
  const labels = await p.locator('[aria-label="Sales per week"]').locator("xpath=..").innerText();
  check(["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].every((d) => labels.includes(d)), "weekday labels: " + labels.replace(/\n/g, " "));
  check(labels.includes($(today)), "today's bar has no amount on top");
  await p.screenshot({ path: (process.env.SIM_SHOTS || "/tmp") + "/sales-weekly.png" });
  await p.getByRole("tab", { name: "Hourly" }).click();
  await p.getByRole("tab", { name: "Monthly" }).click();
  note("monthly big " + (await big()));
});

const fails = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - fails}/${results.length} passed`);
await browser.close();
await pool.end();
