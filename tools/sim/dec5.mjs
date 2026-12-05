// The Dec 5 test call, replayed: the AI doesn't bring up unpriced items on
// its own; the allergy question comes before the name and payment (not
// when placing, which made the caller hear the texting question twice);
// silence after a question repeats that question, so a missed "yeah" is
// just said again; and a re-asked texting question is plain.
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");
import { sql, one, scenario, check, note, control, pool, results, runCall, sleep } from "./lib.mjs";
import { createLiveRestaurant } from "./journey.mjs";
import { key, caller, openAllDay, orderFor, toolResults, textsTo } from "./calls.mjs";

const browser = await chromium.launch();
let R;
const ALLERGY_Q = /does anyone have a food allergy/i;
const aiLines = async (callSid) =>
  (await sql("select m.content from call_messages m join calls c on c.id=m.call_id where c.twilio_call_sid=$1 and m.role='ai' order by m.created_at, m.id", [callSid])).map((r) => r.content);

await scenario("dec5: set up (one burger with no price)", async () => {
  R = await createLiveRestaurant(browser, { name: "Dec5 Grill", label: "dec5" });
  await openAllDay(R.biz.id);
  const burger = await one("select category_id from menu_items where business_id=$1 and name='Cheeseburger'", [R.biz.id]);
  await sql("insert into menu_items(business_id, category_id, name, price_cents, description) values ($1,$2,'Double Cheeseburger',0,'')", [R.biz.id, burger.category_id]);
  await sleep(21000);
});

await scenario("prices: the AI is told never to bring up a missing price unless that exact item is asked for", async () => {
  const k = key();
  await control("/ai/script", { key: k, turns: [[{ text: "Sure, what can I get you?" }]] });
  await runCall({ to: R.number, from: caller(), token: R.token, say: [`I'd like a cheeseburger ${k}`] });
  const raw = (await control("/ai/last-system")).system;
  let sys = raw;
  try { const blocks = JSON.parse(raw); if (Array.isArray(blocks)) sys = blocks.map((b) => b.text || "").join("\n"); } catch {}
  const line = (sys.split("\n").find((l) => /Double Cheeseburger/.test(l)) || "").slice(0, 300);
  note(line);
  check(/Only if the caller asks for this exact item/.test(line) && /Never bring up missing prices otherwise/.test(line), "menu line: " + line);
});

await scenario("allergy first: name question with no allergy asked -> allergy question instead; then the name", async () => {
  const k = key();
  await control("/ai/script", {
    key: k,
    turns: [
      [{ tools: [{ name: "add_item_to_order", input: { item_name: "Cheeseburger", quantity: 1 } }] }, { text: "Got it. Anything else?" }],
      [{ text: "Perfect, one cheeseburger. Can I get a name for the order?" }],
      [{ text: "Great! Can I get a name for the order?" }],
    ],
  });
  const c = await runCall({ to: R.number, from: caller(), token: R.token, say: [`a cheeseburger ${k}`, "no that's it", "no allergies"] });
  const said = await aiLines(c.callSid);
  note(said.join(" | "));
  check(said[1] === "Perfect, one cheeseburger. Before we finish up, does anyone have a food allergy the kitchen should know about?", "2nd reply: " + said[1]);
  check(said[2] === "Great! Can I get a name for the order?", "after the allergy answer the name question goes through: " + said[2]);
  const log = await one("select level from call_logs where call_id=(select id from calls where twilio_call_sid=$1) and kind='allergy'", [c.callSid]);
  check(log?.level === "warn", "not in the call's log");
});

await scenario("allergy first: card-or-cash and texting questions are caught too; empty order is left alone", async () => {
  const k = key();
  await control("/ai/script", {
    key: k,
    turns: [
      [{ text: "Can I get a name for the order?" }],
      [{ tools: [{ name: "add_item_to_order", input: { item_name: "Cheeseburger", quantity: 1 } }] }, { text: "Thanks, Aim. Would you like to pay by card now, or cash when you pick it up?" }],
    ],
  });
  const c = await runCall({ to: R.number, from: caller(), token: R.token, say: [`hi ${k}`, "a cheeseburger, I'm Aim"] });
  const said = await aiLines(c.callSid);
  check(said[0] === "Can I get a name for the order?", "nothing on the order yet, but it was changed: " + said[0]);
  check(/^Thanks, Aim\. Before we finish up, does anyone have a food allergy/.test(said[1]), "card-or-cash: " + said[1]);
});

await scenario("silence after the texting question -> that question again; a 'yeah' then places it, asked once", async () => {
  const k = key();
  const from = caller();
  const Q = "Your order won't go through until it's paid. Is it okay to text you a payment link at the number you're calling from?";
  await control("/ai/script", {
    key: k,
    turns: [
      [{ tools: [{ name: "add_item_to_order", input: { item_name: "Cheeseburger", quantity: 1 } }] }, { text: "Got it. Does anyone have a food allergy the kitchen should know about?" }],
      [{ text: `Thanks, Aim. ${Q}` }],
      [{ tools: [{ name: "confirm_and_place_order", input: { customer_name: "Aim", text_consent: true } }] }, { text: "I just texted you the payment link. Your order is not placed yet. It only goes to the kitchen once you pay." }],
    ],
  });
  const c = await runCall({ to: R.number, from, token: R.token, say: [`a cheeseburger for Aim ${k}`, "no", null, "yeah"] });
  const spoken = c.transcript.filter((t) => t.who === "ai").map((t) => t.text);
  note(spoken.join(" | ").slice(0, 600));
  check(spoken.some((t) => t === `Sorry, I didn't catch that. Is it okay to text you a payment link at the number you're calling from?`), "silence check-in wasn't the question again");
  check(!spoken.some((t) => /still there/i.test(t)), "asked 'are you still there?'");
  const o = await orderFor(c.callSid);
  check(o && (await textsTo(from)).length >= 1, "order/link after the yeah: " + JSON.stringify(o && o.status));
  check(spoken.filter((t) => /text you a payment link/i.test(t)).length === 2, "texting question count (asked + repeated once): " + spoken.filter((t) => /text you a payment link/i.test(t)).length);
});

await scenario("silence after a line with no question -> 'Are you still there?'", async () => {
  const k = key();
  await control("/ai/script", { key: k, turns: [[{ text: "Got it, one moment." }]] });
  const c = await runCall({ to: R.number, from: caller(), token: R.token, say: [`hello ${k}`, null] });
  check(c.transcript.some((t) => t.who === "ai" && t.text === "Are you still there?"), "no still-there line: " + c.transcript.map((t) => t.text).join(" | ").slice(0, 300));
});

await scenario("re-asked texting question: the AI is told to ask plainly, no apology", async () => {
  const k = key();
  await control("/ai/script", {
    key: k,
    turns: [
      [{ tools: [{ name: "add_item_to_order", input: { item_name: "Cheeseburger", quantity: 1 } }] }, { text: "Got it. Any food allergies?" }],
      [{ tools: [{ name: "confirm_and_place_order", input: { customer_name: "Aim", text_consent: true } }] }, { text: "x" }, { text: "Is it okay to text you a payment link at the number you're calling from?" }],
    ],
  });
  await runCall({ to: R.number, from: caller(), token: R.token, say: [`a cheeseburger ${k}`, "no, I'm Aim, card"] });
  const reason = (await toolResults(k)).map((t) => t.content).join(" ");
  check(/plainly, with no apology/.test(reason), "reason: " + reason.slice(0, 200));
});

const fails = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - fails}/${results.length} passed`);
await browser.close();
await pool.end();
