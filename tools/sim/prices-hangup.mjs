// Prices the caller hears are always real ones (combo prices worked out in
// code, a wrong amount fixed before it's said), a combo keeps its set price
// during the item's special, and the call hangs up right after goodbye.
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");
import { APP, sql, one, scenario, check, note, control, pool, results, runCall, sleep } from "./lib.mjs";
import { createLiveRestaurant } from "./journey.mjs";
import { key, caller, openAllDay, orderFor } from "./calls.mjs";

const browser = await chromium.launch();
let R, item;
const COMBO = "Make it a combo (fries & a drink)";

async function aiLines(callSid) {
  const rows = await sql("select m.content from call_messages m join calls c on c.id=m.call_id where c.twilio_call_sid=$1 and m.role='ai' order by m.created_at", [callSid]);
  return rows.map((r) => r.content);
}
const ADD = (mods = []) => ({ tools: [{ name: "add_item_to_order", input: { item_name: "Cheeseburger", quantity: 1, modifier_names: mods } }] });

await scenario("prices: set up a $7.99 Cheeseburger with a $14.99 combo", async () => {
  R = await createLiveRestaurant(browser, { name: "Price Diner", label: "prices" });
  await openAllDay(R.biz.id);
  item = await one("update menu_items set price_cents=799, special_price_cents=null, special_price_start_time=null, special_price_end_time=null where business_id=$1 and name='Cheeseburger' returning id", [R.biz.id]);
  const g = await one("insert into modifier_groups(business_id, menu_item_id, name, is_required, min_select, max_select, sort_order) values ($1,$2,'Combo',false,0,1,99) returning id", [R.biz.id, item.id]);
  await sql("insert into modifiers(business_id, modifier_group_id, name, price_delta_cents, sort_order) values ($1,$2,$3,700,0)", [R.biz.id, g.id, COMBO]);
  await sleep(21000);
});

await scenario("prices: the AI is told the full combo price", async () => {
  const k = key();
  await control("/ai/script", { key: k, turns: [[{ text: "Sure." }]] });
  await runCall({ to: R.number, from: caller(), token: R.token, say: [`hi ${k}`] });
  const sys = (await control("/ai/last-system")).system;
  check(sys.includes("As a combo the Cheeseburger is $14.99 in total"), "combo total not in the menu: " + (sys.match(/Combo \(optional[^\n]*/) || ["none"])[0]);
});

await scenario("prices: a wrong combo price is fixed before the caller hears it", async () => {
  const k = key();
  await control("/ai/script", { key: k, turns: [[{ ...ADD(), text: "Got it." }, { text: "Got it. Would you like to make that a combo? It comes with fries and a drink for $12.99." }]] });
  const c = await runCall({ to: R.number, from: caller(), token: R.token, say: [`a cheeseburger ${k}`] });
  const said = c.transcript.filter((t) => t.who === "ai").map((t) => t.text).join(" | ");
  note(said);
  check(/\$14\.99|14 dollars and 99 cents/.test(said) && !/12\.99|12 dollars and 99/.test(said), "caller heard: " + said);
  const lines = await aiLines(c.callSid);
  check(lines.some((l) => /\$14\.99/.test(l)), "saved line not corrected");
});

await scenario("prices: a wrong read-back total is fixed to the order's real subtotal", async () => {
  const k = key();
  await control("/ai/script", {
    key: k,
    turns: [
      [{ ...ADD([COMBO]), text: "Got it." }, { text: "Got it, one cheeseburger combo. Anything else?" }],
      [{ text: "So that's one cheeseburger combo, which comes to $13.50 before tax. Does that sound right?" }],
    ],
  });
  const c = await runCall({ to: R.number, from: caller(), token: R.token, say: [`a cheeseburger combo ${k}`, "that's it"] });
  const o = await orderFor(c.callSid);
  const lines = await aiLines(c.callSid);
  const readBack = lines.find((l) => /before tax/.test(l)) || "";
  note(readBack);
  check(readBack.includes("$14.99") && !readBack.includes("$13.50"), "read-back: " + readBack);
});

await scenario("prices: during a special the combo keeps its $14.99 price", async () => {
  await sql("update menu_items set special_price_cents=599, special_price_start_time='00:00', special_price_end_time='23:59', special_price_days=null where id=$1", [item.id]);
  await sleep(21000);
  const k = key();
  await control("/ai/script", { key: k, turns: [[{ ...ADD([COMBO]), text: "Got it." }, { text: "Got it. Anything else?" }]] });
  const c = await runCall({ to: R.number, from: caller(), token: R.token, say: [`a cheeseburger combo ${k}`] });
  const o = await orderFor(c.callSid);
  const line = await one("select oi.unit_price_cents u, coalesce(sum(m.price_delta_cents),0)::int d from order_items oi left join order_item_modifiers m on m.order_item_id=oi.id where oi.order_id=$1 group by oi.id", [o.id]);
  check(line.u === 599 && line.u + line.d === 1499, `combo during special: item ${line.u} + combo ${line.d} = ${line.u + line.d}, wanted 1499`);
  const sys = (await control("/ai/last-system")).system;
  check(sys.includes("$5.99 right now") && sys.includes("As a combo the Cheeseburger is $14.99 in total"), "prompt during special: " + (sys.match(/- Cheeseburger:[^\n]*\n[^\n]*/) || [""])[0]);
  // On its own, the special applies.
  const k2 = key();
  await control("/ai/script", { key: k2, turns: [[{ ...ADD(), text: "Got it." }, { text: "Got it, the cheeseburger is $5.99 right now. Anything else?" }]] });
  const c2 = await runCall({ to: R.number, from: caller(), token: R.token, say: [`a cheeseburger ${k2}`] });
  const o2 = await orderFor(c2.callSid);
  const l2 = await one("select unit_price_cents u from order_items where order_id=$1", [o2.id]);
  check(l2.u === 599, "special not charged on its own: " + l2.u);
  const said = (await aiLines(c2.callSid)).join(" ");
  check(said.includes("$5.99"), "correct special price changed: " + said);
  await sql("update menu_items set special_price_cents=null, special_price_start_time=null, special_price_end_time=null where id=$1", [item.id]);
});

await scenario("prices: right prices are left alone", async () => {
  await sleep(21000);
  const k = key();
  await control("/ai/script", { key: k, turns: [[{ text: "The cheeseburger is $7.99 on its own, or $14.99 as a combo with fries and a drink. That's $7 more for the combo." }]] });
  const c = await runCall({ to: R.number, from: caller(), token: R.token, say: [`how much is the cheeseburger ${k}`] });
  const said = (await aiLines(c.callSid)).join(" ");
  check(said === "The cheeseburger is $7.99 on its own, or $14.99 as a combo with fries and a drink. That's $7 more for the combo.", "changed: " + said);
});

await scenario("hang-up: the AI says goodbye -> the call ends right away", async () => {
  const k = key();
  await control("/ai/script", { key: k, turns: [[{ text: "We're open until 9 tonight." }], [{ text: "You're welcome! Thanks for calling, goodbye!" }]] });
  const c = await runCall({ to: R.number, from: caller(), token: R.token, say: [`what time do you close ${k}`, "ok thanks", "hello?"] });
  note("ended: " + c.ended + " | " + c.transcript.map((t) => `${t.who}: ${t.text}`).join(" / "));
  check(c.ended === "ai_hung_up", "ended " + c.ended);
  check(!c.transcript.some((t) => t.who === "caller" && t.text === "hello?"), "call stayed open after goodbye");
  check(!c.transcript.some((t) => /still there/i.test(t.text)), "asked if still there");
});

await scenario("hang-up: a question isn't a goodbye", async () => {
  const k = key();
  await control("/ai/script", { key: k, turns: [[{ text: "Before I say goodbye, is there anything else I can get you?" }], [{ text: "Okay, bye!" }]] });
  const c = await runCall({ to: R.number, from: caller(), token: R.token, say: [`hi ${k}`, "no that's it"] });
  check(c.transcript.some((t) => t.who === "caller" && t.text === "no that's it"), "hung up on a question");
  check(c.ended === "ai_hung_up", "ended " + c.ended);
});

const fails = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - fails}/${results.length} passed`);
await browser.close();
await pool.end();
