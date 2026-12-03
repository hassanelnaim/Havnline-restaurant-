// The Dec 3 breakfast call, replayed: the AI must not say something is on
// the order unless it is; "Superman's breakfast" and "pancakes" match the
// menu's "Super Man's Breakfast" and "2 Pancakes"; a total with no order
// behind it is dropped; a name is never thrown away as noise.
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");
import { sql, one, scenario, check, note, control, pool, results, runCall, sleep } from "./lib.mjs";
import { createLiveRestaurant } from "./journey.mjs";
import { key, caller, openAllDay, orderFor, toolResults } from "./calls.mjs";

const browser = await chromium.launch();
let R;
const BFAST = "Super Man's Breakfast";
const COMBO = "Make it a combo (fries & a drink)";
async function aiLines(callSid) {
  return (await sql("select m.content from call_messages m join calls c on c.id=m.call_id where c.twilio_call_sid=$1 and m.role='ai' order by m.created_at", [callSid])).map((r) => r.content);
}
async function callerLines(callSid) {
  return (await sql("select m.content from call_messages m join calls c on c.id=m.call_id where c.twilio_call_sid=$1 and m.role='customer' order by m.created_at", [callSid])).map((r) => r.content);
}
async function lines(callSid) {
  return sql(
    "select oi.item_name, coalesce(string_agg(m.modifier_name, ', ' order by m.modifier_name), '') mods from orders o join order_items oi on oi.order_id=o.id left join order_item_modifiers m on m.order_item_id=oi.id where o.call_id=(select id from calls where twilio_call_sid=$1) group by oi.id, oi.item_name order by oi.item_name",
    [callSid]
  );
}

await scenario("claims: set up the menu from the Dec 3 call", async () => {
  R = await createLiveRestaurant(browser, { name: "Breakfast Diner", label: "claims" });
  await openAllDay(R.biz.id);
  const burger = await one("update menu_items set price_cents=799 where business_id=$1 and name='Cheeseburger' returning id, category_id", [R.biz.id]);
  const g = await one("insert into modifier_groups(business_id, menu_item_id, name, is_required, min_select, max_select, sort_order) values ($1,$2,'Combo',false,0,1,99) returning id", [R.biz.id, burger.id]);
  await sql("insert into modifiers(business_id, modifier_group_id, name, price_delta_cents, sort_order) values ($1,$2,$3,700,0)", [R.biz.id, g.id, COMBO]);
  for (const [name, price] of [[BFAST, 1399], ["Hungry Man's Breakfast", 1299], ["Turkey Breakfast", 1199]]) {
    const it = await one("insert into menu_items(business_id, category_id, name, price_cents, description) values ($1,$2,$3,$4,'3 XL eggs, 2 bacon, 2 sausage, ham') returning id", [R.biz.id, burger.category_id, name, price]);
    const side = await one("insert into modifier_groups(business_id, menu_item_id, name, is_required, min_select, max_select, sort_order) values ($1,$2,'Side',true,1,1,1) returning id", [R.biz.id, it.id]);
    const cakes = await one("insert into modifier_groups(business_id, menu_item_id, name, is_required, min_select, max_select, sort_order) values ($1,$2,'French toast or pancakes',true,1,1,2) returning id", [R.biz.id, it.id]);
    await sql("insert into modifiers(business_id, modifier_group_id, name, price_delta_cents, sort_order) values ($1,$2,'Hash Browns',0,0),($1,$2,'Grits',0,1)", [R.biz.id, side.id]);
    await sql("insert into modifiers(business_id, modifier_group_id, name, price_delta_cents, sort_order) values ($1,$2,'French Toast',0,0),($1,$2,'2 Pancakes',0,1)", [R.biz.id, cakes.id]);
  }
  await sleep(21000);
});

await scenario("claims: 'Got it, one cheeseburger' with nothing added -> the AI is sent back and adds it", async () => {
  const k = key();
  await control("/ai/script", {
    key: k,
    turns: [[{ text: "Got it, one cheeseburger. Would you like to make that a combo?" }]],
    checkTurns: [[{ tools: [{ name: "add_item_to_order", input: { item_name: "Cheeseburger", quantity: 1 } }], text: "x" }, { text: "Got it, one cheeseburger. Would you like to make that a combo?" }]],
  });
  const c = await runCall({ to: R.number, from: caller(), token: R.token, say: [`I would like a cheeseburger ${k}`] });
  const l = await lines(c.callSid);
  check(l.length === 1 && l[0].item_name === "Cheeseburger", "order " + JSON.stringify(l));
  check((await aiLines(c.callSid)).some((x) => /one cheeseburger/.test(x)), "reply lost");
});

await scenario("claims: 'So that's a cheeseburger combo' when it isn't a combo -> sent back to make it one", async () => {
  const k = key();
  await control("/ai/script", {
    key: k,
    turns: [
      [{ tools: [{ name: "add_item_to_order", input: { item_name: "Cheeseburger", quantity: 1 } }], text: "x" }, { text: "Got it. Would you like to make that a combo?" }],
      [{ text: "Perfect. So that's a cheeseburger combo. Anything else?" }],
    ],
    checkTurns: [null, [{ tools: [{ name: "update_item_modifiers", input: { item_name: "Cheeseburger", modifier_names: [COMBO] } }] }, { text: "Perfect. So that's a cheeseburger combo. Anything else?" }]],
  });
  const c = await runCall({ to: R.number, from: caller(), token: R.token, say: [`a cheeseburger ${k}`, "yes, yes"] });
  const l = await lines(c.callSid);
  check(l.length === 1 && /combo/i.test(l[0].mods), "combo not on the order: " + JSON.stringify(l));
});

await scenario("claims: a retry that still claims it -> those sentences are left out", async () => {
  const k = key();
  await control("/ai/script", { key: k, turns: [[{ text: "Got it, one cheeseburger. Anything else?" }]] });
  const c = await runCall({ to: R.number, from: caller(), token: R.token, say: [`a cheeseburger ${k}`] });
  const said = (await aiLines(c.callSid)).join(" | ");
  note(said);
  check(!/one cheeseburger/.test(said), "still told the caller it was added: " + said);
});

await scenario("breakfast: 'Superman's breakfast' with 'hash browns' and 'pancakes' is added", async () => {
  const k = key();
  await control("/ai/script", {
    key: k,
    turns: [
      [{ text: "Sure. Which breakfast would you like? We have the Super Man's Breakfast, the Hungry Man's Breakfast, or the Turkey Breakfast." }],
      [{ text: "Hash browns or grits?" }],
      [{ text: "French toast or 2 pancakes?" }],
      [{ tools: [{ name: "add_item_to_order", input: { item_name: "Super Man's Breakfast", quantity: 1, modifier_names: ["hash browns", "pancakes"], notes: "eggs scrambled" } }], text: "x" }, { text: "Got it, one Super Man's Breakfast with hash browns and pancakes, eggs scrambled. Anything else?" }],
    ],
  });
  const c = await runCall({ to: R.number, from: caller(), token: R.token, say: [`a breakfast ${k}`, "Superman's breakfast", "and hash browns", "pancakes"] });
  const res = (await toolResults(k)).map((t) => t.content).join(" ");
  note(res.slice(0, 300));
  const l = await lines(c.callSid);
  check(l.length === 1 && l[0].item_name === BFAST && /Hash Browns/.test(l[0].mods) && /2 Pancakes/.test(l[0].mods), "breakfast " + JSON.stringify(l));
  const notesRow = await one("select oi.notes from order_items oi join orders o on o.id=oi.order_id where o.call_id=(select id from calls where twilio_call_sid=$1)", [c.callSid]);
  check(/scrambled/.test(notesRow?.notes || ""), "eggs scrambled not in the notes");
});

await scenario("price check: a total with no order behind it is dropped, not swapped for the combo price", async () => {
  const k = key();
  await control("/ai/script", { key: k, turns: [[{ text: "Perfect. So to confirm, that's a cheeseburger combo with fries and a drink. That comes to $26.98 before tax. Does that sound right?" }]] });
  const c = await runCall({ to: R.number, from: caller(), token: R.token, say: [`that's it ${k}`] });
  const said = (await aiLines(c.callSid)).join(" | ");
  note(said);
  check(!/\$14\.99|\$26\.98/.test(said), "a total was said with no order: " + said);
});

await scenario("noise: a name right after 'can I get a name' is never thrown away", async () => {
  const k = key();
  await control("/ai/script", { key: k, turns: [[{ text: "Can I get a name for the order?" }], [{ text: "Thanks, Hassan." }]] });
  const c = await runCall({ to: R.number, from: caller(), token: R.token, say: [`hi ${k}`, { text: "Hassan, Hassan.", confidence: 0.25 }] });
  check((await callerLines(c.callSid)).includes("Hassan, Hassan."), "the name was dropped as noise");
});

const fails = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - fails}/${results.length} passed`);
await browser.close();
await pool.end();
