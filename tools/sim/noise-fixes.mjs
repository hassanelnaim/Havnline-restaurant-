// From the Dec 2 pilot test day: stray sounds don't reach the AI, menu words
// go to Twilio as hints, unsure phrases make the AI check, long lines can't
// be cut off, the allergy question can't be skipped, any goodbye after an
// order ends the call, and a card-only caller is told why from the start.
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");
import { sql, one, scenario, check, note, control, pool, results, runCall, sleep } from "./lib.mjs";
import { createLiveRestaurant } from "./journey.mjs";
import { key, caller, openAllDay, orderFor } from "./calls.mjs";

const browser = await chromium.launch();
let R;
const ADD = { name: "add_item_to_order", input: { item_name: "Cheeseburger", quantity: 1 } };
const PLACE = (pm = "cash") => ({ name: "confirm_and_place_order", input: { customer_name: "Sam", payment_method: pm } });
async function aiLines(callSid) {
  const rows = await sql("select m.content from call_messages m join calls c on c.id=m.call_id where c.twilio_call_sid=$1 and m.role='ai' order by m.created_at", [callSid]);
  return rows.map((r) => r.content);
}
async function callerLines(callSid) {
  const rows = await sql("select m.content from call_messages m join calls c on c.id=m.call_id where c.twilio_call_sid=$1 and m.role='customer' order by m.created_at", [callSid]);
  return rows.map((r) => r.content);
}
const gatherTags = (c) => c.twimls.flatMap((t) => t.match(/<Gather[^>]*>/g) || []);

await scenario("noise: set up", async () => {
  R = await createLiveRestaurant(browser, { name: "Noisy Diner", label: "noise" });
  await openAllDay(R.biz.id);
  await sleep(21000);
});

await scenario("noise: a stray 'uh' is ignored and the AI's line is said again", async () => {
  const k = key();
  await control("/ai/script", {
    key: k,
    turns: [
      [{ tools: [ADD], text: "Got it. Would you like fries with that?" }, { text: "Got it. Would you like fries with that?" }],
      [{ text: "No problem. Does anyone have a food allergy the kitchen should know about?" }],
    ],
  });
  const c = await runCall({ to: R.number, from: caller(), token: R.token, say: [`a cheeseburger ${k}`, { text: "uh", confidence: 0.18 }, "no thanks"] });
  const said = c.transcript.map((t) => `${t.who}: ${t.text}`);
  note(said.join(" / "));
  const fries = c.transcript.filter((t) => t.who === "ai" && /Would you like fries/.test(t.text)).length;
  check(fries === 2, "the AI's line wasn't said again after the noise");
  const heard = await callerLines(c.callSid);
  check(!heard.includes("uh"), "the noise was saved into the conversation: " + JSON.stringify(heard));
  check(heard.includes("no thanks"), "the real answer didn't get through");
  check((await aiLines(c.callSid)).some((l) => /allergy/.test(l)), "the conversation didn't carry on");
});

await scenario("noise: a menu word or 'yes' scored low still gets through; two in a row get through", async () => {
  const k = key();
  await control("/ai/script", { key: k, turns: [[{ text: "Sure, what would you like?" }], [{ text: "Okay." }], [{ text: "Okay again." }], [{ text: "Still here." }]] });
  const c = await runCall({ to: R.number, from: caller(), token: R.token, say: [`hi ${k}`, { text: "cheeseburger", confidence: 0.2 }, { text: "yes", confidence: 0.1 }, { text: "hmm", confidence: 0.1 }, { text: "blah", confidence: 0.1 }] });
  const heard = await callerLines(c.callSid);
  note(JSON.stringify(heard));
  check(heard.includes("cheeseburger") && heard.includes("yes"), "a real short answer was dropped");
  check(!heard.includes("hmm") && heard.includes("blah"), "second stray sound in a row should go through: " + JSON.stringify(heard));
});

await scenario("noise: an unsure longer phrase reaches the AI with a note to check", async () => {
  const k = key();
  await control("/ai/script", { key: k, turns: [[{ text: "Sure." }], [{ text: "Sorry, did you say a large fries?" }]] });
  await runCall({ to: R.number, from: caller(), token: R.token, say: [`hi ${k}`, { text: "add a large price please", confidence: 0.45 }] });
  const msgs = (await control("/ai/last-messages")).messages;
  const last = JSON.stringify(msgs[msgs.length - 1] || {});
  check(/wasn't sure it heard this right/.test(last), "no unsure note: " + last.slice(0, 200));
  const k2 = key();
  await control("/ai/script", { key: k2, turns: [[{ text: "Sure." }], [{ text: "Okay." }]] });
  await runCall({ to: R.number, from: caller(), token: R.token, say: [`hi ${k2}`, { text: "add a large fries please", confidence: 0.9 }] });
  const last2 = JSON.stringify((await control("/ai/last-messages")).messages.slice(-1)[0] || {});
  check(!/wasn't sure/.test(last2), "a confident phrase got the note");
});

await scenario("noise: menu words go to Twilio; long lines can't be cut off, short ones can", async () => {
  const k = key();
  await control("/ai/script", {
    key: k,
    turns: [[{ text: "Would you like fries?" }], [{ text: "I'll text you a secure link to pay, and your order goes to the kitchen as soon as it's paid. Is that okay?" }]],
  });
  const c = await runCall({ to: R.number, from: caller(), token: R.token, say: [`hi ${k}`, "that's it"] });
  const tags = gatherTags(c);
  check(tags.some((t) => /hints="[^"]*Cheeseburger/.test(t)), "menu names not in the hints: " + (tags[1] || "").slice(0, 300));
  const shortQ = tags.find((t, i) => i > 0 && !/bargeIn/.test(t));
  const readBack = tags[tags.length - 1];
  check(Boolean(shortQ), "short question can't be interrupted");
  check(/bargeIn="false"/.test(readBack), "read-back can be cut off: " + readBack.slice(0, 120));
});

await scenario("allergy gate: the order isn't placed until the allergy question is asked", async () => {
  const k = key();
  await control("/ai/script", {
    key: k,
    turns: [
      [{ tools: [ADD], text: "Got it." }, { text: "Got it. Anything else?" }],
      [{ tools: [PLACE()] }, { text: "Before I put that in, does anyone have a food allergy the kitchen should know about?" }],
      [{ tools: [PLACE()] }, { text: "All set, see you soon." }],
    ],
  });
  const c = await runCall({ to: R.number, from: caller(), token: R.token, say: [`a cheeseburger ${k}`, "no that's it, cash", "no allergies"] });
  const lines = await aiLines(c.callSid);
  note(JSON.stringify(lines));
  check(lines.some((l) => /food allergy/.test(l)), "allergy question not asked");
  const o = await orderFor(c.callSid);
  check(o && o.status !== "building", "order wasn't placed after the question: " + o?.status);
  const refused = await sql("select count(*)::int n from orders where call_id=(select id from calls where twilio_call_sid=$1) and status <> 'building'", [c.callSid]);
  check(refused[0].n === 1, "orders placed " + refused[0].n);
});

await scenario("goodbye: any 'bye' after an order ends the call; a closing line too", async () => {
  const k = key();
  await control("/ai/script", {
    key: k,
    turns: [
      [{ tools: [ADD], text: "Got it." }, { text: "Got it. Any allergies?" }],
      [{ tools: [PLACE()] }, { text: "Your order is in and will be ready in 15 minutes. Anything else I can help with?" }],
    ],
  });
  const c = await runCall({ to: R.number, from: caller(), token: R.token, say: [`a cheeseburger ${k}`, "no, cash", "alright thanks man appreciate it bye", "hello?"] });
  note(c.transcript.map((t) => `${t.who}: ${t.text}`).join(" / "));
  check(c.ended === "ai_hung_up" && !c.transcript.some((t) => t.text === "hello?"), "didn't hang up on the goodbye: " + c.ended);
  const k2 = key();
  await control("/ai/script", { key: k2, turns: [[{ text: "We close at 9. Thanks for calling!" }]] });
  const c2 = await runCall({ to: R.number, from: caller(), token: R.token, say: [`when do you close ${k2}`, "hello?"] });
  check(c2.ended === "ai_hung_up" && !c2.transcript.some((t) => t.text === "hello?"), "\"Thanks for calling!\" didn't end the call");
});

await scenario("no-show: a card-only caller is told why from the start", async () => {
  const from = caller();
  await sql("insert into customers(business_id, name, phone, card_only_since) values ($1,'Sam',$2, now())", [R.biz.id, from]);
  const k = key();
  await control("/ai/script", { key: k, turns: [[{ text: "Sure." }]] });
  await runCall({ to: R.number, from, token: R.token, say: [`hi ${k}`] });
  const sys = (await control("/ai/last-system")).system;
  check(/Since your last cash order wasn't picked up, this one needs to be paid by card/.test(sys), "no card-only note for the AI");
  const k2 = key();
  await control("/ai/script", { key: k2, turns: [[{ text: "Sure." }]] });
  await runCall({ to: R.number, from: caller(), token: R.token, say: [`hi ${k2}`] });
  check(!/wasn't picked up/.test((await control("/ai/last-system")).system), "other callers got the note");
});

const fails = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - fails}/${results.length} passed`);
await browser.close();
await pool.end();
