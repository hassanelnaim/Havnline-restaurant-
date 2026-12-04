// HavnLine's own logs (migration 055): every call writes a timeline the
// admin can read in Admin > Restaurants > Logs; owners can press Report a
// problem (admin emailed with a link to that call's log); the morning
// report is ONE email, only when something went wrong; logs older than 30
// days are deleted; and nothing breaks before 055 is run.
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
const { chromium } = createRequire(import.meta.url)("playwright");
import { APP, sql, one, scenario, check, note, control, pool, results, runCall, sleep, twilioPost } from "./lib.mjs";
import { createLiveRestaurant, adminPage } from "./journey.mjs";
import { key, caller, openAllDay, orderFor } from "./calls.mjs";

const browser = await chromium.launch();
let R, admin, call1, callId1;
const MIGRATION = (() => {
  // In the repo (tools/sim) or in the sim folder (app/ is a copy of the repo).
  for (const rel of ["../../lib/database/migrations/055_call_logs.sql", "./app/lib/database/migrations/055_call_logs.sql"]) {
    try { return readFileSync(new URL(rel, import.meta.url), "utf8"); } catch {}
  }
  throw new Error("055_call_logs.sql not found");
})();
const logsFor = (callId) => sql("select level, kind, message from call_logs where call_id=$1 order by created_at, id", [callId]);
const cron = (job) => fetch(APP + "/api/cron/" + job, { headers: { authorization: "Bearer sim-cron-secret" } }).then((r) => r.json());
const emailsSince = async (n) => (await control("/emails")).slice(n);

await scenario("logs: set up", async () => {
  R = await createLiveRestaurant(browser, { name: "Log Diner", label: "logs" });
  await openAllDay(R.biz.id);
  admin = await adminPage(browser);
  await sleep(21000);
});

await scenario("logs: a cash order call writes its whole timeline", async () => {
  const k = key();
  await control("/ai/script", {
    key: k,
    turns: [
      [{ tools: [{ name: "add_item_to_order", input: { item_name: "Cheeseburger", quantity: 1 } }] }, { text: "Got it, one cheeseburger. Any food allergies?" }],
      [{ tools: [{ name: "add_item_to_order", input: { item_name: "Lobster Thermidor", quantity: 1 } }] }, { text: "Sorry, we don't have that. Anything else?" }],
      [{ tools: [{ name: "confirm_and_place_order", input: { customer_name: "Sam", payment_method: "cash" } }] }, { text: "You're all set, Sam. See you soon!" }],
    ],
  });
  call1 = await runCall({ to: R.number, from: caller(), token: R.token, say: [`a cheeseburger ${k}`, "and a lobster thermidor", "no allergies, cash, Sam"] });
  const order = await orderFor(call1.callSid);
  callId1 = order?.call_id;
  check(callId1, "no order/call");
  await sleep(1500);
  const rows = await logsFor(callId1);
  note(rows.map((r) => `${r.level} ${r.kind}: ${r.message}`).join("\n").slice(0, 1500));
  const text = rows.map((r) => r.message).join("\n");
  check(/^Call from \+1248\d+ answered/m.test(text), "no 'Call from … answered' line");
  check(rows.filter((r) => r.kind === "turn").length >= 3, "turn lines " + rows.filter((r) => r.kind === "turn").length);
  check(/Heard "a cheeseburger .*" .*→ said "Got it, one cheeseburger/.test(text), "turn line doesn't show heard -> said");
  check(rows.some((r) => r.kind === "tool" && r.level === "warn" && /Lobster Thermidor/.test(r.message)), "the failed add isn't a warning line");
  check(rows.some((r) => r.kind === "order" && /^Order placed · \$\d+\.\d\d · cash at pickup/.test(r.message)), "no order line");
  check(rows.some((r) => r.kind === "call" && /^Call ended · /.test(r.message)), "no 'Call ended' line");
  check(rows.some((r) => r.kind === "order" && /no tablet paired/.test(r.message) && r.level === "info"), "no-tablet order line wrong");
  check(!rows.some((r) => r.kind === "allergy"), "'and a lobster thermidor' was taken as an allergy");
});

await scenario("logs: background noise and silence are logged on the call", async () => {
  const k = key();
  await control("/ai/script", { key: k, turns: [[{ text: "What can I get for you?" }], [{ text: "Sure, anything else?" }]] });
  const c = await runCall({ to: R.number, from: caller(), token: R.token, say: [`hi ${k}`, { text: "uh", confidence: 0.2 }, "a cheeseburger please"] });
  await sleep(1500);
  const id = (await one("select id from calls where twilio_call_sid=$1", [c.callSid])).id;
  const rows = await logsFor(id);
  check(rows.some((r) => r.kind === "noise" && /Ignored background sound "uh" \(20% sure\)/.test(r.message)), "noise not logged: " + rows.map((r) => r.message).join(" | ").slice(0, 400));
});

await scenario("logs: the main handler failing (fallback) is an error line", async () => {
  const r = await twilioPost(APP + "/api/webhooks/twilio/voice-fallback", { AccountSid: "ACsim", CallSid: "CAfallback" + Date.now(), From: caller(), To: R.number, ErrorCode: "11200" }, R.token);
  check(r.status === 200, "fallback " + r.status);
  await sleep(1500);
  const row = await one("select level, message from call_logs where business_id=$1 and kind='error' order by id desc limit 1", [R.biz.id]);
  check(row?.level === "error" && /emergency path \(error 11200\)/.test(row.message), "fallback line " + JSON.stringify(row));
});

await scenario("logs: admin page lists them, filters, and shows one call's timeline in order", async () => {
  await admin.goto(APP + "/admin/businesses/" + R.biz.id);
  await admin.waitForLoadState("networkidle");
  check(await admin.getByTestId("open-logs").count(), "no Logs button on the restaurant page");
  await admin.getByTestId("open-logs").click();
  await admin.waitForURL(/\/logs/);
  await admin.waitForSelector('[data-testid="log-rows"]');
  const all = await admin.locator('[data-testid="log-message"]').allInnerTexts();
  check(all.length >= 8, "rows " + all.length);
  check(/1 errors?/.test(await admin.getByTestId("log-counts").innerText()), "counts " + (await admin.getByTestId("log-counts").innerText()));

  await admin.goto(APP + `/admin/businesses/${R.biz.id}/logs?level=problems`);
  const levels = await admin.locator("[data-level]").evaluateAll((els) => els.map((e) => e.getAttribute("data-level")));
  check(levels.length > 0 && levels.every((l) => l !== "info"), "problems filter shows info: " + levels.join(","));

  await admin.goto(APP + `/admin/businesses/${R.biz.id}/logs?q=lobster`);
  const found = await admin.locator('[data-testid="log-message"]').allInnerTexts();
  check(found.length >= 1 && found.every((m) => /lobster/i.test(m)), "search: " + found.join(" | ").slice(0, 300));

  await admin.goto(APP + `/admin/businesses/${R.biz.id}/logs?call=${callId1}`);
  await admin.waitForSelector('[data-testid="call-summary"]');
  const timeline = await admin.locator('[data-testid="log-message"]').allInnerTexts();
  check(/answered/.test(timeline[0] || "") && /^Call ended/.test(timeline[timeline.length - 1] || ""), "timeline order: " + [timeline[0], timeline[timeline.length - 1]].join(" … "));

  // Live mode refreshes on its own.
  await admin.goto(APP + `/admin/businesses/${R.biz.id}/logs?live=1`);
  const before = await admin.locator('[data-testid="log-message"]').count();
  await sql("insert into call_logs(business_id, level, kind, message) values ($1,'info','call','Live test line')", [R.biz.id]);
  await admin.waitForFunction(() => [...document.querySelectorAll('[data-testid="log-message"]')].some((e) => e.textContent === "Live test line"), null, { timeout: 12000 }).catch(() => {});
  const after = await admin.locator('[data-testid="log-message"]').allInnerTexts();
  check(after.includes("Live test line") && after.length === before + 1, `live didn't pick up the new line (${before} -> ${after.length})`);
});

await scenario("logs: an owner can't open the admin logs", async () => {
  await R.page.goto(APP + `/admin/businesses/${R.biz.id}/logs`);
  await R.page.waitForLoadState("networkidle");
  check((await R.page.locator('[data-testid="log-rows"]').count()) === 0, "owner saw the logs");
});

await scenario("report: owner reports a problem on a call -> saved, logged, admin emailed with the call's log link", async () => {
  const n = (await control("/emails")).length;
  await R.page.goto(APP + "/dashboard/calls/" + callId1);
  await R.page.getByTestId("report-problem").click();
  await R.page.getByTestId("report-note").fill("It said lobster wasn't on the menu but we have it on Fridays");
  await R.page.getByTestId("report-send").click();
  await R.page.waitForSelector('[data-testid="report-sent"]', { timeout: 10000 }).catch(() => {});
  check(await R.page.getByTestId("report-sent").count(), "no thank-you shown");
  const rep = await one("select note, call_id from problem_reports where business_id=$1", [R.biz.id]);
  check(rep?.call_id === callId1 && /Fridays/.test(rep.note), "report row " + JSON.stringify(rep));
  check(await one("select 1 as x from call_logs where call_id=$1 and kind='report' and level='warn'", [callId1]), "report not in the call's log");
  await sleep(1000);
  const mail = (await emailsSince(n)).find((e) => /reported a problem/.test(e.subject));
  check(mail && mail.html.includes(`/admin/businesses/${R.biz.id}/logs?call=${callId1}`) && /Fridays/.test(mail.html), "admin email: " + JSON.stringify(mail && mail.subject));
  check(mail && JSON.stringify(mail.to).includes("havnline.test"), "sent to " + JSON.stringify(mail?.to));
});

await scenario("report: also on the order card; empty note refused", async () => {
  await R.page.goto(APP + "/dashboard/orders");
  await R.page.waitForLoadState("networkidle");
  check((await R.page.getByTestId("report-problem").count()) >= 1, "no report button on the order card");
  await R.page.getByTestId("report-problem").first().click();
  check(await R.page.getByTestId("report-send").isDisabled(), "send enabled with no note");
  await R.page.keyboard.press("Escape");
});

await scenario("report: admin sees it at the top of Logs and marks it handled", async () => {
  await admin.goto(APP + `/admin/businesses/${R.biz.id}/logs`);
  const box = admin.getByTestId("problem-reports");
  check(/Fridays/.test(await box.innerText()), "report not shown");
  await box.getByText("Mark handled").click();
  await admin.waitForFunction(() => !document.querySelector('[data-testid="problem-reports"]'), null, { timeout: 8000 }).catch(() => {});
  check((await admin.getByTestId("problem-reports").count()) === 0, "still listed after handled");
  check((await one("select resolved_at from problem_reports where business_id=$1", [R.biz.id])).resolved_at, "not saved as handled");
});

await scenario("morning: nothing wrong -> no email; an error -> ONE email naming the restaurant", async () => {
  // Push everything so far out of the 24-hour window.
  await sql("update call_logs set created_at = now() - interval '2 days'");
  await sql("update problem_reports set created_at = now() - interval '2 days'");
  // A warning alone (normal on a busy night) doesn't send one.
  await sql("insert into call_logs(business_id, level, kind, message) values ($1,'warn','tool','add_item_to_order didn''t work: test')", [R.biz.id]);
  let n = (await control("/emails")).length;
  const quiet = await cron("morning-report");
  note("quiet " + JSON.stringify(quiet));
  check(quiet.sent === false, "sent on a clean night: " + JSON.stringify(quiet));
  check((await emailsSince(n)).length === 0, "an email went out");

  // Two errors at this restaurant and one at a second one -> still one email.
  await sql("insert into call_logs(business_id, call_id, level, kind, message) values ($1,$2,'error','kitchen','Kitchen ticket did NOT print after 3 tries: offline. Owner emailed.'),($1,$2,'error','kitchen','Kitchen ticket did NOT print after 3 tries: offline. Owner emailed.')", [R.biz.id, callId1]);
  const other = await one("select id, name from businesses where id <> $1 limit 1", [R.biz.id]);
  if (other) await sql("insert into call_logs(business_id, level, kind, message) values ($1,'error','twilio','Twilio error 11200: HTTP retrieval failure')", [other.id]);
  n = (await control("/emails")).length;
  const loud = await cron("morning-report");
  note("loud " + JSON.stringify(loud));
  const sent = (await emailsSince(n)).filter((e) => /morning report/i.test(e.subject));
  check(loud.sent === true && sent.length === 1, `emails ${sent.length}, result ${JSON.stringify(loud)}`);
  const html = sent[0]?.html || "";
  check(html.includes("Log Diner") && /2× Kitchen ticket did NOT print/.test(html), "email content: " + sent[0]?.subject);
  check(html.includes(`/admin/businesses/${R.biz.id}/logs`), "no link to the logs");
  check(!/1 warning/.test(html) || html.includes("Log Diner"), "");
  const runs = await one("select ok from cron_runs where job='morning-report' order by started_at desc limit 1");
  check(runs?.ok === true, "Health doesn't see the run");
});

await scenario("cleanup: logs older than 30 days are deleted, newer kept", async () => {
  await sql("insert into call_logs(business_id, level, kind, message, created_at) values ($1,'info','call','old line', now() - interval '31 days'),($1,'info','call','recent line', now() - interval '29 days')", [R.biz.id]);
  const r = await cron("cleanup");
  note(JSON.stringify(r["HavnLine logs older than 30 days"]));
  check(!(await one("select 1 as x from call_logs where message='old line'")), "old line kept");
  check(await one("select 1 as x from call_logs where message='recent line'"), "recent line deleted");
});

await scenario("before 055: calls, the report button, the admin page and both jobs still work", async () => {
  await sql("drop table call_logs; drop table problem_reports;");
  try {
    const k = key();
    await control("/ai/script", { key: k, turns: [[{ tools: [{ name: "add_item_to_order", input: { item_name: "Cheeseburger", quantity: 1 } }] }, { text: "Got it. Any food allergies?" }], [{ tools: [{ name: "confirm_and_place_order", input: { customer_name: "Sam", payment_method: "cash" } }] }, { text: "All set." }]] });
    const c = await runCall({ to: R.number, from: caller(), token: R.token, say: [`a cheeseburger ${k}`, "cash, Sam"] });
    check(c.problems.length === 0 && (await orderFor(c.callSid)), "call broke without 055: " + c.problems.join(" | "));
    await admin.goto(APP + `/admin/businesses/${R.biz.id}/logs`);
    check(/Run migration 055/.test(await admin.locator("body").innerText()), "admin page doesn't say to run 055");
    await R.page.goto(APP + "/dashboard/calls/" + callId1);
    await R.page.getByTestId("report-problem").click();
    await R.page.getByTestId("report-note").fill("test before migration");
    await R.page.getByTestId("report-send").click();
    await sleep(1500);
    check(/Couldn't send that/.test(await R.page.locator("body").innerText()), "no friendly error before 055");
    const m = await cron("morning-report");
    check(m.skipped || m.sent === false, "morning report before 055: " + JSON.stringify(m));
    const cl = await cron("cleanup");
    check(cl["HavnLine logs older than 30 days"] === 0, "cleanup step: " + JSON.stringify(cl["HavnLine logs older than 30 days"]));
  } finally {
    await pool.query(MIGRATION);
  }
  check((await one("select admin_schema_check()->>'m055' as m")).m === "true", "Health doesn't see 055");
});

const fails = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - fails}/${results.length} passed`);
await browser.close();
await pool.end();
