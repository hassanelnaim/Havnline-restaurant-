import { createAdminClient } from "@/lib/supabase/admin";
import { loadBusinessContext } from "./context";
import { runTurn, type ConversationMessage, type RunTurnResult } from "./claude";
import { TOOL_HANDLERS, type ToolContext } from "./tools";
import { amountsIn, correctPrices, knownPrices } from "./priceCheck";
import { unsureNote } from "./noise";
import { claimNote, claimedItems, orderLines, unbackedClaims } from "./orderClaims";
import { logEvent, quote, toolOutcome } from "@/lib/monitoring/callLog";
import { allergiesOnCall, allergyFirstReply, allergyFromSpeech, askedAboutAllergy, findAllergyMentions, headsUpLine, unsaidMentions, type AllergyMention } from "./allergyCheck";
import { allergyQuestionDone } from "./tools";
import { createTimer, shortId, type Timer } from "@/lib/monitoring/timing";
import { loadCurrentOrder } from "./orderState";
import { encodeToolCalls, decodeToolCalls, waitForTurnReply } from "./turnRecord";
import { checkCallerWords } from "@/lib/compliance/checks";
import { runAfterResponse } from "@/lib/runtime/afterResponse";
import { TURN_RETRY_LINE } from "./fillers";

export interface HandleTurnResult {
  reply: string;
  toolCalls: { name: string; input: unknown; result: any }[];
  /**
   * How many things the caller has said so far on this call, counting this
   * one. The next <Gather> carries it back as `seq` so a repeat of THIS
   * request can be told apart from the caller genuinely saying the same
   * word again (see handleTurn).
   */
  turnCount?: number;
}

export interface HandleTurnOptions {
  /** The calling webhook's timer, so one log line shows the whole turn. */
  timer?: Timer;
  /**
   * `seq` from the request URL: how many caller messages existed when the
   * TwiML that led to this request was issued. Absent on paths that don't
   * carry it (and on the dashboard's test chat).
   */
  seq?: number | null;
  /** Twilio's score for the speech (lib/ai/noise.ts); low scores get a note for the AI. */
  confidence?: number | null;
}

/**
 * What the AI should know about this caller before payment comes up. Right
 * now: a number that can only pay by card after a cash no-show, so the AI
 * says why from the start instead of offering cash and then backing out
 * (launch test, Dec 2).
 */
async function callerNoteFor(businessId: string, callerPhone: string | null | undefined, cashOn: boolean): Promise<string | null> {
  if (!cashOn || !callerPhone) return null;
  try {
    const { data } = await createAdminClient()
      .from("customers")
      .select("card_only_since")
      .eq("business_id", businessId)
      .eq("phone", callerPhone)
      .not("card_only_since", "is", null)
      .limit(1)
      .maybeSingle();
    if (!data) return null;
    return `CALLER: this number can only pay by card, because a cash order from it wasn't picked up. Don't offer cash. When you get to payment, say it plainly and kindly, for example: "Since your last cash order wasn't picked up, this one needs to be paid by card. I'll text you a secure link, and your order goes to the kitchen once it's paid." Then ask permission to text and place it with payment_method "card". If they insist on cash, explain that's not possible for this order and offer to connect them with the restaurant.`;
  } catch {
    return null;
  }
}

export async function startCall(businessId: string, callerNumber: string, dialedNumber: string, twilioCallSid?: string | null): Promise<string> {
  const admin = createAdminClient();
  const row: Record<string, unknown> = {
    business_id: businessId,
    customer_name: "Phone Caller",
    phone: callerNumber,
    started_at: new Date().toISOString(),
    duration_seconds: 0,
    outcome: "no_action",
    status: "in_progress",
    handled_by: "ai",
  };
  // Twilio's own id for the call, so the call-ended report can find exactly
  // this call (migration 037). Retried without it if that column doesn't
  // exist yet: a missing column must never stop a call being answered.
  let { data: call, error } = await admin
    .from("calls")
    .insert(twilioCallSid ? { ...row, twilio_call_sid: twilioCallSid } : row)
    .select()
    .single();
  if (error && twilioCallSid && /twilio_call_sid/.test(error.message)) {
    ({ data: call, error } = await admin.from("calls").insert(row).select().single());
  }

  if (error || !call) throw new Error(error?.message || "Could not start call.");
  return call.id;
}

export async function startTestSession(businessId: string): Promise<string> {
  const admin = createAdminClient();
  const { data: call, error } = await admin
    .from("calls")
    .insert({
      business_id: businessId,
      customer_name: "Test Session",
      phone: "test",
      started_at: new Date().toISOString(),
      duration_seconds: 0,
      outcome: "no_action",
      status: "in_progress",
      handled_by: "ai",
    })
    .select()
    .single();

  if (error || !call) throw new Error(error?.message || "Could not start test session.");
  return call.id;
}

export const PAYMENT_LINK_REMINDER = "I just texted you a link to pay. Your order goes to the kitchen as soon as it's paid.";

export async function handleTurn(
  businessId: string,
  callId: string,
  userMessage: string,
  channel: "test" | "phone",
  options: HandleTurnOptions = {}
): Promise<HandleTurnResult> {
  const admin = createAdminClient();
  const timer = options.timer ?? createTimer("turn", { call: shortId(callId) });

  try {
    // Everything this turn needs to read, fetched at once. These used to run
    // one after another — retry check, business, caller's number, history —
    // and the caller was waiting in silence through each round trip. None of
    // them depends on another's result, and none of them reads the customer
    // message this turn is about to write.
    const [context, { data: callRow }, { data: priorMessages }, currentOrder] = await Promise.all([
      loadBusinessContext(businessId, { fresh: channel === "test" }),
      admin.from("calls").select("phone").eq("id", callId).maybeSingle(),
      admin.from("call_messages").select("role, content, tool_call, created_at").eq("call_id", callId).neq("role", "system").order("created_at", { ascending: true }),
      loadCurrentOrder(callId),
    ]);
    timer.mark("load");

    const priorCustomerCount = (priorMessages || []).filter((m) => m.role === "customer").length;

    // Retry protection. Twilio can deliver the same webhook request twice
    // (for example if the connection drops mid-request), sending the exact
    // same speech text again. Reprocessing it would add the items twice and
    // double the AI cost.
    //
    // A repeat is recognised by the request itself, not by its words: every
    // <Gather> we send back carries `seq`, the number of things the caller
    // had said when it was issued. A genuine next request carries a seq equal
    // to the number of messages recorded so far; a repeat of a request that
    // was already handled carries an OLDER seq (the original has since
    // recorded another caller message). Comparing words instead — "has the
    // caller said this same thing in the last 25 seconds?" — can't tell a
    // repeated request from a caller who legitimately says "no" and then "no"
    // again, and answered the second "no" with a replay of the reply to the
    // first, so the assistant asked the same question twice in a row.
    if (typeof options.seq === "number" && priorCustomerCount > options.seq) {
      const rows = priorMessages || [];
      const customerRows = rows.filter((m) => m.role === "customer");
      const original = customerRows[options.seq];
      if (original && original.content === userMessage) {
        const originalIndex = rows.indexOf(original);
        const next = rows[originalIndex + 1];
        const reply = next && next.role === "ai" ? next : undefined;
        if (reply) {
          // Already fully processed once — return the stored result instead
          // of doing everything (including side effects like placing the
          // order and texting) a second time.
          timer.set("retry", true);
          return {
            reply: reply.content,
            toolCalls: decodeToolCalls(reply.tool_call),
            turnCount: priorCustomerCount,
          };
        }
        // No AI reply logged yet — the original request may still be
        // genuinely in progress. Fall through rather than risk returning
        // nothing to a real, still-in-flight turn.
      }
    }

    if (!context) {
      return { reply: "Sorry, I'm having trouble accessing business information right now.", toolCalls: [] };
    }

    // A repeat of this same turn while the first copy is still thinking
    // (Twilio retried before we answered) used to run the AI a second
    // time, which could add the item twice. Each turn is claimed once
    // (migration 036); a second request for it waits for the first one's
    // reply instead.
    if (channel === "phone" && typeof options.seq === "number") {
      const { error: claimError } = await admin.from("call_turn_claims").insert({ call_id: callId, seq: options.seq });
      if (claimError && (claimError as { code?: string }).code === "23505") {
        timer.set("retry_in_flight", true);
        const stored = await waitForTurnReply(callId, options.seq, 9000);
        if (stored) return stored;
        return { reply: TURN_RETRY_LINE, toolCalls: [], turnCount: priorCustomerCount };
      }
      if (claimError) console.error(`[handleTurn] could not claim turn ${options.seq} of call ${callId} (run migration 036?):`, claimError.message);
    }

    const callerPhone = channel === "phone" ? callRow?.phone || null : null;

    let history: ConversationMessage[] = (priorMessages || []).map((m) => ({
      role: m.role === "ai" ? "assistant" : "user",
      content: m.content,
    }));

    // Phone calls run on a smaller, faster model (see claude.ts) chosen
    // for latency, not for how well it holds up across a long, growing
    // transcript. The full system prompt (menu, hours, rules) is already
    // rebuilt fresh on every single turn, so nothing there gets "lost" —
    // but an uncapped back-and-forth history does dilute a small model's
    // attention the longer a call runs, which is what actually produces
    // that "gets dumber as the call goes on" effect. Keeping only the
    // most recent turns keeps the model's attention on what's currently
    // relevant (the order being built) without losing anything it needs,
    // since order state itself lives in the database, not in the
    // conversation history, and get_current_order can always be called
    // to see the real, current order regardless of how far back it
    // started.
    const MAX_PHONE_HISTORY_MESSAGES = 20;
    if (channel === "phone" && history.length > MAX_PHONE_HISTORY_MESSAGES) {
      history = history.slice(-MAX_PHONE_HISTORY_MESSAGES);
    }

    // The customer's message is saved while the model is thinking instead of
    // before it — nothing the model or its tools do needs that row. It is
    // started right now (so it is in the database within milliseconds, long
    // before a Twilio retry could arrive) and awaited before this turn
    // finishes, so it is never left running after the response is sent, and
    // always lands before the assistant's reply row.
    const saveCustomerMessage = (async () => {
      try {
        const { error } = await admin.from("call_messages").insert({ call_id: callId, role: "customer", content: userMessage });
        if (error) console.error(`[handleTurn] could not save the customer message for call ${callId}:`, error.message);
        // Signs the restaurant may be contacting callers outside their order
        // (lib/compliance/checks.ts). After the reply; the caller never waits on it.
        if (channel === "phone") runAfterResponse("compliance check", checkCallerWords(businessId, callId, userMessage));
      } catch (err) {
        console.error(`[handleTurn] could not save the customer message for call ${callId}:`, err);
      }
    })();

    // The caller's own recent words (this turn first) and the assistant's
    // last reply, for the "which fries did they mean?" check in
    // add_item_to_order. Taken from the rows already loaded above, so this
    // costs no extra database work.
    const priorRows = priorMessages || [];
    // The caller's last several lines: an item named a few turns back
    // ("Superman's breakfast", then a back-and-forth about its sides) still
    // counts as named when it's finally added (launch call, Dec 3).
    const recentCustomer = priorRows.filter((m) => m.role === "customer").slice(-8).map((m) => m.content).reverse();
    const lastAi = [...priorRows].reverse().find((m) => m.role === "ai");
    const recentWords = { customer: [userMessage, ...recentCustomer], lastAssistant: lastAi ? lastAi.content : null };

    // Every phone order is paid by card through the texted link before it
    // reaches the kitchen; no caller can skip that.
    // Allergies the caller has named so far, heard in code rather than left
    // to the AI (the launch test: "allergic to tomatoes" on a cheeseburger
    // got only "I'll note it"). The current message is checked against the
    // AI's last line, so "yes, tomatoes" after "any allergies?" counts.
    const menuNames = context.menu.map((m) => m.name);
    const callerAllergies = allergiesOnCall([...priorRows, { role: "customer", content: userMessage }], menuNames);
    const allergyThisTurn = allergyFromSpeech(userMessage, askedAboutAllergy(recentWords.lastAssistant), menuNames);
    const toolCtx: ToolContext = { businessId, callId, channel, context, callerPhone, recentWords, callerAllergies };
    let result: RunTurnResult;
    try {
      const [callerNote] = await Promise.all([
        callerNoteFor(businessId, callerPhone, context.business.accepts_cash === true),
      ]);
      // A phrase Twilio wasn't sure of goes to the AI with a note to check it
      // with the caller before changing the order (lib/ai/noise.ts). The
      // saved conversation keeps exactly what was heard.
      const forModel = channel === "phone" ? userMessage + unsureNote(options.confidence ?? null) : userMessage;
      result = await runTurn(history, forModel, toolCtx, { currentOrder, callerNote });
      // Never tell the caller something is on the order when it isn't
      // (lib/ai/orderClaims.ts): one more go with a plain note if so.
      result = await ensureClaimsBacked(result, toolCtx, async (note) =>
        runTurn(history, forModel + note, toolCtx, { currentOrder: await loadCurrentOrder(callId), callerNote })
      );
    } finally {
      await saveCustomerMessage;
    }
    timer.mark("ai");
    if (result.stats) {
      timer.set("model_calls", result.stats.modelCalls);
      timer.set("model_ms", result.stats.modelMs);
      timer.set("tool_ms", result.stats.toolMs);
      timer.set("tools", result.toolCalls.map((t) => t.name).join("+") || "none");
      if (result.stats.firstPassReply) timer.set("first_pass", true);
      timer.set("cache_read", result.stats.cacheReadTokens);
      timer.set("cache_write", result.stats.cacheWriteTokens);
      timer.set("input_tokens", result.stats.inputTokens);
    }

    // An allergy named this turn always gets checked against the order, and
    // whatever the menu says about it is always said, even if the AI skipped
    // note_allergy or left the warning out of its reply.
    result = await ensureAllergyHandled(result, allergyThisTurn, toolCtx);

    // The allergy question comes before the name and payment, not after
    // (lib/ai/allergyCheck.ts allergyFirstReply).
    if (channel === "phone" && !allergyThisTurn) result = await ensureAllergyAskedFirst(result, toolCtx);

    // Every price the caller is about to hear is checked against the real
    // ones (lib/ai/priceCheck.ts); a wrong one is fixed or left out.
    result = await ensurePricesRight(result, toolCtx);

    // The caller must hear that the order only goes to the kitchen once
    // they pay the texted link. The model is told to say it, but if a reply
    // after a successful order leaves it out, it's added here so it can't
    // be skipped.
    const linkSent = result.toolCalls.some(
      (t) => t.name === "confirm_and_place_order" && (t.result as { success?: boolean; payment_link_sent?: boolean } | null)?.success && (t.result as { payment_link_sent?: boolean }).payment_link_sent
    );
    if (linkSent && !/\blink\b/i.test(result.reply)) {
      result = { ...result, reply: `${result.reply.trim()} ${PAYMENT_LINK_REMINDER}`.trim() };
    }

    await admin.from("call_messages").insert({
      call_id: callId,
      role: "ai",
      content: result.reply,
      tool_call: encodeToolCalls(result.toolCalls),
    });
    timer.mark("save_reply");
    logTurn({ businessId, callId, channel, heard: userMessage, confidence: options.confidence ?? null, result, elapsedMs: timer.elapsed() });

    return { ...result, turnCount: priorCustomerCount + 1 };
  } finally {
    // A timer this function created is finished here; one handed in by a
    // webhook is finished by that webhook.
    if (!options.timer) timer.done();
  }
}

/**
 * Twilio's call-ended callback is configured on the phone NUMBER (see
 * provisionNumber), so it can't carry this app's own call id the way a
 * per-call URL could — it only carries the caller's number, the dialed
 * number and Twilio's CallSid. Without a way back to the call row, every
 * call stayed "in_progress" with a duration of 0 forever and the
 * call-finished email never went out. The caller's number is what
 * startCall stored in calls.phone, so the call that just ended is that
 * business's newest still-in-progress call from that number. (Two
 * simultaneous calls from the same number to the same business are the
 * only case this could mix up.)
 */
export async function findCallIdBySid(businessId: string, callSid: string): Promise<string | null> {
  const admin = createAdminClient();
  const { data, error } = await admin.from("calls").select("id").eq("business_id", businessId).eq("twilio_call_sid", callSid).maybeSingle();
  return error ? null : data?.id ?? null;
}

export async function findInProgressCallId(businessId: string, callerNumber: string): Promise<string | null> {
  const admin = createAdminClient();
  const { data } = await admin
    .from("calls")
    .select("id")
    .eq("business_id", businessId)
    .eq("phone", callerNumber)
    .eq("status", "in_progress")
    .order("started_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  return data?.id ?? null;
}

export async function endCall(callId: string, durationSeconds: number): Promise<void> {
  const admin = createAdminClient();
  // One retry: a call left "in_progress" forever never shows a duration
  // or sends its end-of-call email, and Twilio does not resend this
  // callback if our server answered with an error.
  let lastError: { message: string } | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const { error } = await admin.from("calls").update({ status: "completed", duration_seconds: durationSeconds }).eq("id", callId);
    if (!error) return;
    lastError = error;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(`Could not mark call ${callId} completed: ${lastError?.message}`);
}

const ALLERGY_LINE = "I've noted your allergy for the kitchen, but I can't guarantee anything is allergen-free, so please let the staff know when you pick up.";

/**
 * The code-side half of the allergy check (lib/ai/allergyCheck.ts). If the
 * caller named an allergy this turn and the AI didn't call note_allergy, it
 * is run here, now that any items from this turn are on the order. Every
 * menu mention from note_allergy or add_item_to_order that the reply doesn't
 * already say is put in front of the reply.
 */
async function ensureAllergyHandled(result: RunTurnResult, allergyThisTurn: string | null, toolCtx: ToolContext): Promise<RunTurnResult> {
  const placed = result.toolCalls.some((t) => t.name === "confirm_and_place_order" && (t.result as { success?: boolean } | null)?.success);
  const calledNote = result.toolCalls.some((t) => t.name === "note_allergy");
  let toolCalls = result.toolCalls;
  let ranHere = false;
  if (allergyThisTurn && !calledNote && !placed) {
    try {
      const noteResult = await TOOL_HANDLERS.note_allergy({ allergy: allergyThisTurn }, toolCtx);
      toolCalls = [...toolCalls, { name: "note_allergy", input: { allergy: allergyThisTurn, by: "havnline" }, result: noteResult }];
      ranHere = true;
    } catch (err) {
      console.error("[allergy] could not run note_allergy for the caller:", err);
    }
  }
  const mentions: AllergyMention[] = [];
  for (const t of toolCalls) {
    const r = (t.result || {}) as { menu_mentions?: string[]; allergy_warning?: string[] };
    const lines = t.name === "note_allergy" ? r.menu_mentions : t.name === "add_item_to_order" ? r.allergy_warning : undefined;
    for (const line of lines || []) {
      const m = parseMentionLine(line);
      if (m && !mentions.some((x) => x.item === m.item && x.allergen === m.allergen)) mentions.push(m);
    }
  }
  const unsaid = unsaidMentions(result.reply, mentions);
  let reply = result.reply.trim();
  if (ranHere && !/allerg/i.test(reply)) reply = `${ALLERGY_LINE} ${reply}`.trim();
  if (unsaid.length) reply = `${headsUpLine(unsaid, { ask: !reply })} ${reply}`.trim();
  if (reply === result.reply.trim() && toolCalls === result.toolCalls) return result;
  if (unsaid.length || ranHere) {
    console.log(`[allergy] call ${toolCtx.callId}: ${ranHere ? "ran the check in code" : "AI ran it"}; added ${unsaid.length} warning(s) the reply left out`);
    logEvent({
      businessId: toolCtx.businessId, callId: toolCtx.callId, level: "info", kind: "allergy",
      message: `${allergyThisTurn ? `Allergy heard: ${allergyThisTurn}. ` : ""}${ranHere ? "Checked in code (the AI skipped it). " : ""}${unsaid.length ? `Added ${unsaid.length} warning(s) the AI left out.` : ""}`.trim(),
      data: { unsaid },
    });
  }
  return { ...result, reply, toolCalls };
}

/** Reads back `Cheeseburger: the menu says "lettuce, tomato" (tomatoes)` into a mention. */
function parseMentionLine(line: string): AllergyMention | null {
  const m = /^(.*?): the menu says "(.*)" \((.*)\)$/.exec(line);
  if (!m) return null;
  const found = findAllergyMentions(m[3], [{ name: m[1], description: m[2] }]);
  return found[0] || null;
}

async function ensurePricesRight(result: RunTurnResult, toolCtx: ToolContext): Promise<RunTurnResult> {
  if (!amountsIn(result.reply).length) return result;
  try {
    const known = await knownPrices(toolCtx.context, toolCtx.callId, {
      toolResults: result.toolCalls.map((t) => t.result),
      callerWords: toolCtx.recentWords?.customer || [],
    });
    const checked = correctPrices(result.reply, known);
    if (!checked.changed) return result;
    // The whole sentence before and after, so every change can be checked by a person.
    console.warn(
      `[price check] call ${toolCtx.callId}: ${checked.wrong.map((w) => `said ${w.said}${w.fixedTo ? `, fixed to ${w.fixedTo}` : ", sentence left out"} in "${w.sentence}"`).join("; ")}` +
        ` | order subtotal ${known.order.subtotalCents ?? "none"} | reply now: "${checked.reply}"`
    );
    logEvent({
      businessId: toolCtx.businessId, callId: toolCtx.callId, level: "warn", kind: "price check",
      message: checked.wrong.map((w) => `Said ${w.said}${w.fixedTo ? `, fixed to ${w.fixedTo}` : ", sentence left out"}`).join("; "),
      data: { wrong: checked.wrong, subtotalCents: known.order.subtotalCents, before: result.reply, after: checked.reply },
    });
    return { ...result, reply: checked.reply };
  } catch (err) {
    console.error("[price check] failed; reply left as is:", err);
    logEvent({ businessId: toolCtx.businessId, callId: toolCtx.callId, level: "error", kind: "error", message: `Price check failed: ${String((err as Error)?.message || err).slice(0, 200)}` });
    return result;
  }
}

async function ensureAllergyAskedFirst(result: RunTurnResult, toolCtx: ToolContext): Promise<RunTurnResult> {
  try {
    const swapped = allergyFirstReply(result.reply);
    if (!swapped) return result;
    if (result.toolCalls.some((t) => t.name === "confirm_and_place_order" && (t.result as { success?: boolean } | null)?.success)) return result;
    if (await allergyQuestionDone(toolCtx)) return result;
    const lines = await orderLines(toolCtx.callId, toolCtx.context.menu);
    if (!lines || lines.length === 0) return result;
    logEvent({ businessId: toolCtx.businessId, callId: toolCtx.callId, level: "warn", kind: "allergy", message: "AI went on to the name or payment without asking about allergies: asked it first", data: { reply: result.reply } });
    return { ...result, reply: swapped };
  } catch (err) {
    console.error("[allergy first] check failed; reply left as is:", err);
    return result;
  }
}

/**
 * The reply may only say an item is on the order if it is. A claim the
 * order doesn't back up gets one retry with a note naming what's missing;
 * if the retry still claims it, those sentences are left out.
 */
async function ensureClaimsBacked(
  result: RunTurnResult,
  toolCtx: ToolContext,
  retry: (note: string) => Promise<RunTurnResult>
): Promise<RunTurnResult> {
  const menu = toolCtx.context.menu;
  const check = async (r: RunTurnResult) => {
    const claims = claimedItems(r.reply, menu);
    if (!claims.length) return [];
    const lines = await orderLines(toolCtx.callId, menu);
    return lines === null ? [] : unbackedClaims(claims, lines);
  };
  try {
    const missing = await check(result);
    if (!missing.length) return result;
    console.warn(`[order check] call ${toolCtx.callId}: reply claimed ${missing.map((m) => `${m.item}${m.combo ? " (combo)" : ""}`).join(", ")} but the order doesn't have it; asking the AI again | "${result.reply}"`);
    logEvent({
      businessId: toolCtx.businessId, callId: toolCtx.callId, level: "warn", kind: "order check",
      message: `AI said ${missing.map((m) => `${m.item}${m.combo ? " (combo)" : ""}`).join(", ")} was on the order, but it wasn't. Sent back to fix it.`,
      data: { reply: result.reply, missing },
    });
    const second = await retry(claimNote(missing));
    const merged: RunTurnResult = {
      ...second,
      toolCalls: [...result.toolCalls, ...second.toolCalls],
      stats: result.stats && second.stats ? {
        ...second.stats,
        modelCalls: result.stats.modelCalls + second.stats.modelCalls,
        modelMs: result.stats.modelMs + second.stats.modelMs,
        toolMs: result.stats.toolMs + second.stats.toolMs,
      } : second.stats ?? result.stats,
    };
    const still = await check(merged);
    if (!still.length) return merged;
    // Still not on the order: leave those sentences out rather than say them.
    const bad = new Set(still.map((c) => c.sentence));
    const sentences = merged.reply.match(/(?:[^.!?]|\.(?=\d))+[.!?]*\s*/g) || [merged.reply];
    const kept = sentences.filter((x) => !bad.has(x.trim())).join("").trim();
    console.warn(`[order check] call ${toolCtx.callId}: still claimed after the retry; left out: ${[...bad].join(" | ")}`);
    logEvent({ businessId: toolCtx.businessId, callId: toolCtx.callId, level: "error", kind: "order check", message: `Still claimed after the retry, so left out: ${[...bad].join(" ")}`, data: { reply: merged.reply } });
    return { ...merged, reply: kept || "Sorry, I haven't been able to add that yet. Could you tell me again what you'd like?" };
  } catch (err) {
    console.error("[order check] failed; reply left as is:", err);
    return result;
  }
}

/**
 * One log line per turn (Admin › Restaurants › Logs): what was heard, what
 * the AI said, which actions it took, plus a warning line for each action
 * that didn't work and an order line when one was placed.
 */
function logTurn(input: {
  businessId: string;
  callId: string;
  channel: string;
  heard: string;
  confidence: number | null;
  result: RunTurnResult;
  elapsedMs: number;
}): void {
  const { businessId, callId, result } = input;
  const tools = result.toolCalls.map((t) => ({ name: t.name, input: t.input, ...toolOutcome(t.result) }));
  const failed = tools.filter((t) => !t.ok);
  const sure = input.confidence === null ? "" : ` (${Math.round(input.confidence * 100)}% sure)`;
  logEvent({
    businessId, callId, kind: "turn",
    level: failed.length ? "warn" : "info",
    message: `Heard ${quote(input.heard)}${sure} → said ${quote(result.reply)}${tools.length ? ` · ${tools.map((t) => (!t.ok ? `${t.name} ✗` : t.reason ? `${t.name} (asked the caller)` : t.name)).join(", ")}` : ""} · ${(input.elapsedMs / 1000).toFixed(1)}s`,
    data: {
      channel: input.channel, heard: input.heard, confidence: input.confidence, reply: result.reply, tools,
      stats: result.stats ? { modelCalls: result.stats.modelCalls, modelMs: result.stats.modelMs, toolMs: result.stats.toolMs } : null,
      ms: input.elapsedMs,
    },
  });
  for (const t of failed) {
    const item = (t.input as { item_name?: string } | null)?.item_name;
    logEvent({ businessId, callId, kind: "tool", level: "warn", message: `${t.name}${item ? ` (${item})` : ""} didn't work: ${t.reason}`, data: { input: t.input } });
  }
  for (const t of result.toolCalls) {
    if (t.name !== "confirm_and_place_order") continue;
    const r = (t.result || {}) as Record<string, unknown>;
    if (r.success !== true || r.already_placed) continue;
    const total = typeof r.total === "number" ? `$${(r.total as number).toFixed(2)}` : "";
    logEvent({
      businessId, callId, kind: "order",
      level: r.cash && r.sent_to_kitchen === false && r.tablet_paired !== false ? "error" : "info",
      message: r.cash
        ? `Order placed · ${total} · cash at pickup${r.sent_to_kitchen === false ? (r.tablet_paired === false ? " · no tablet paired, on the dashboard only" : " · could NOT be sent to the tablet") : " · sent to the tablet"}`
        : r.free_order
          ? "Order placed · $0.00 (free) · sent to the kitchen"
          : `Payment link texted · ${total} · goes to the kitchen once paid${r.test_mode ? " (test mode)" : ""}`,
      data: { result: r },
    });
  }
}
