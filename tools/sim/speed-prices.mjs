// From the Dec 1 launch call: the price check must never put the order's
// subtotal in place of a combo price, must log whole sentences, and a slow
// database load must fall back to the last good restaurant info.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");
import { sql, one, scenario, check, note, control, pool, results, runCall, sleep } from "./lib.mjs";
import { createLiveRestaurant } from "./journey.mjs";
import { key, caller, openAllDay } from "./calls.mjs";

const LOG = "/home/claude/sim/logs-app.txt";
const browser = await chromium.launch();
let R;
const COMBO = "Make it a combo (fries & a drink)";
const ADD = (name) => ({ name: "add_item_to_order", input: { item_name: name, quantity: 1 } });

async function aiLines(callSid) {
  const rows = await sql("select m.content from call_messages m join calls c on c.id=m.call_id where c.twilio_call_sid=$1 and m.role='ai' order by m.created_at", [callSid]);
  return rows.map((r) => r.content);
}

await scenario("speed/prices: set up a $7.99 burger with a $14.99 combo", async () => {
  R = await createLiveRestaurant(browser, { name: "Launch Diner", label: "launch" });
  await openAllDay(R.biz.id);
  const item = await one("update menu_items set price_cents=799 where business_id=$1 and name='Cheeseburger' returning id", [R.biz.id]);
  const g = await one("insert into modifier_groups(business_id, menu_item_id, name, is_required, min_select, max_select, sort_order) values ($1,$2,'Combo',false,0,1,99) returning id", [R.biz.id, item.id]);
  await sql("insert into modifiers(business_id, modifier_group_id, name, price_delta_cents, sort_order) values ($1,$2,$3,700,0)", [R.biz.id, g.id, COMBO]);
  const others = await sql("select name, price_cents from menu_items where business_id=$1 and name <> 'Cheeseburger' and coalesce(is_active, true) order by price_cents limit 2", [R.biz.id]);
  note("other items: " + JSON.stringify(others));
  await sleep(21000);
});

await scenario("speed/prices: combo price next to a total is left alone; a made-up combo total becomes the combo price", async () => {
  const others = await sql("select name from menu_items where business_id=$1 and name <> 'Cheeseburger' and coalesce(is_active, true) order by price_cents limit 2", [R.biz.id]);
  const k = key();
  await control("/ai/script", {
    key: k,
    turns: [
      [{ tools: [ADD("Cheeseburger"), ADD(others[0].name), ADD(others[1].name)], text: "Got it." }, { text: "Got it. If you make the cheeseburger a combo instead, it's $14.99 total. Want that?" }],
      [{ text: "With the combo your total would be $27.96. Anything else?" }],
    ],
  });
  const c = await runCall({ to: R.number, from: caller(), token: R.token, say: [`a cheeseburger and the rest ${k}`, "how much with the combo"] });
  const lines = await aiLines(c.callSid);
  note(JSON.stringify(lines));
  check(lines.some((l) => l === "Got it. If you make the cheeseburger a combo instead, it's $14.99 total. Want that?"), "the correct combo price was changed");
  const second = lines.find((l) => /Anything else/.test(l)) || "";
  check(/As a combo, the Cheeseburger is \$14\.99\./.test(second) && !/27\.96/.test(second), "made-up combo total: " + second);
  const log = readFileSync(LOG, "utf8");
  check(/\[price check\][^\n]*said \$27\.96[^\n]*in "With the combo your total would be \$27\.96\."/.test(log), "log doesn't show the whole sentence");
});

await scenario("speed/prices: a slow database load uses the last good copy", async () => {
  const k = key();
  await control("/ai/script", { key: k, turns: [[{ text: "Sure, what can I get you?" }], [{ text: "We're open all day." }]] });
  // First turn loads the restaurant's info; then hold the menu table locked
  // for 6 seconds once that copy is past its 20-second freshness.
  const holder = await pool.connect();
  let lockedAt = 0, turnMs = 0;
  const c = await runCall({
    to: R.number, from: caller(), token: R.token, say: [`hi ${k}`, "what are your hours"],
    onTurn: async ({ utter }) => {
      if (utter !== 2) return;
      await sleep(21500); // the first copy is now past its 20 seconds
      await holder.query("begin");
      await holder.query("lock table menu_items in access exclusive mode");
      lockedAt = Date.now();
      setTimeout(async () => { await holder.query("commit"); holder.release(); }, 6000);
    },
  });
  turnMs = Date.now() - lockedAt;
  const lines = await aiLines(c.callSid);
  note(`second turn finished ${turnMs}ms after the lock (lock held 6000ms); lines ${JSON.stringify(lines)}`);
  check(turnMs < 5000, "the caller waited for the slow load: " + turnMs + "ms");
  const log = readFileSync(LOG, "utf8");
  const used = /\[context\] load for [0-9a-f-]+ took over 2500ms; using the copy from/.test(log);
  check(used, "the slow load didn't fall back to the last good copy");
  check(lines.includes("We're open all day."), "second reply missing");
});

const fails = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - fails}/${results.length} passed`);
await browser.close();
await pool.end();
