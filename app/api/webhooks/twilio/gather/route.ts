import { NextRequest, NextResponse } from "next/server";
import { withCallKey, hasValidCallKey } from "@/lib/ai/callUrlKey";
import { storeSpeech, speechParam } from "@/lib/ai/speechHandoff";
import { createAdminClient } from "@/lib/supabase/admin";
import { runPhoneTurn } from "@/lib/ai/turnRunner";
import { loadCallWebhookState } from "@/lib/ai/callWebhook";
import { validateTwilioSignature } from "@/lib/integrations/telephony/twilioProvider";
import { twiml, escapeXml, getLastAiTurn, getContextualFiller, sayLine, getRequestUrl, gatherActionUrl, readSeqParam, readMissParam, speechGatherOpen, letCallerInterrupt } from "@/lib/ai/twimlHelpers";
import { NOISE_CONFIDENCE, isLikelyNoise, menuWords, parseConfidence } from "@/lib/ai/noise";
import { loadBusinessContext } from "@/lib/ai/context";
import { isFarewell, saysGoodbye, POST_ORDER_GOODBYE, CALL_CAP_LINE, STILL_THERE_LINE, silenceLine } from "@/lib/ai/fillers";
import { warmResponse } from "@/lib/ai/warmup";
import { createTimer, shortId, type Timer } from "@/lib/monitoring/timing";
import { getSiteUrl } from "@/lib/env";
import { logEvent, quote } from "@/lib/monitoring/callLog";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const SITE_URL = getSiteUrl();

// Re-prompts after silence before giving up on the call. One: 15 seconds
// of silence, "Are you still there?", 15 more, then goodbye (about 30s in
// all). The listen itself stays 15 seconds so a slow answer isn't cut off.
const MAX_MISSED_LISTENS = 1;

const MAX_CALL_MINUTES = 25;
const MAX_CALL_TURNS = 80;

function callTooLong(startedAt: string | null, seq: number | null): boolean {
  if (typeof seq === "number" && seq >= MAX_CALL_TURNS) return true;
  return Boolean(startedAt && Date.now() - Date.parse(startedAt) > MAX_CALL_MINUTES * 60_000);
}

// Start-up ping sent from the voice webhook while the greeting plays (see
// lib/ai/warmup.ts). Does no work and returns nothing.
export async function GET() {
  return warmResponse();
}

export async function POST(request: NextRequest) {
  const callId = request.nextUrl.searchParams.get("callId");
  if (!callId) return new NextResponse("Missing callId", { status: 400 });
  // Checked before anything touches the database (lib/ai/callUrlKey.ts).
  if (!hasValidCallKey(request.nextUrl, callId)) return new NextResponse("Invalid link", { status: 403 });

  const timer = createTimer("gather", { call: shortId(callId) });
  try {
    return await handleGather(request, callId, timer);
  } finally {
    timer.done();
  }
}

async function handleGather(request: NextRequest, callId: string, timer: Timer) {
  const formData = await request.formData();
  const params: Record<string, string> = {};
  formData.forEach((value, key) => (params[key] = String(value)));

  // The call row (which tells us the business, then the token and voice) and
  // the assistant's last reply (for the filler decision) don't depend on
  // each other, so they load side by side.
  const [state, lastAiTurn] = await Promise.all([loadCallWebhookState(callId, "gather"), getLastAiTurn(callId)]);
  timer.mark("load_call");
  if (!state) return twiml(`<Response><Say>Sorry, something went wrong. Goodbye.</Say><Hangup/></Response>`);

  const { call, authToken, voice } = state;
  const admin = createAdminClient();

  const signature = request.headers.get("x-twilio-signature");
  const fullUrl = getRequestUrl(request);
  if (!validateTwilioSignature(signature, fullUrl, params, authToken)) {
    return new NextResponse("Invalid signature", { status: 403 });
  }

  const speechResult = params.SpeechResult;
  // How many things the caller had said when this request's TwiML was issued
  // (see gatherActionUrl). Carried forward unchanged when nothing new has
  // been recorded yet: the re-prompt below and the filler path both lead to
  // the same point in the conversation.
  const seq = readSeqParam(request.nextUrl);
  const gatherAction = gatherActionUrl(callId, seq);

  if (!speechResult) {
    // Nothing was heard (Twilio now asks us instead of moving straight on to
    // "goodbye" — see speechGatherOpen). Ask once more, so a short "yes" the
    // recogniser missed doesn't end the call, then say goodbye.
    const missed = readMissParam(request.nextUrl);
    timer.set("path", "no_speech");
    if (missed >= MAX_MISSED_LISTENS) {
      logEvent({ businessId: call.business_id, callId, level: "warn", kind: "call", message: "Heard nothing again: hung up (\"I'm not able to hear you\")" });
      return twiml(`<Response>
  ${sayLine(voice, "I'm not able to hear you — please call back. Goodbye.", call.business_id)}
  <Hangup/>
</Response>`);
    }
    const again = silenceLine(lastAiTurn.content);
    logEvent({ businessId: call.business_id, callId, kind: "noise", message: again === STILL_THERE_LINE ? "Heard nothing: asked if they're still there" : `Heard nothing: asked again ${quote(again)}` });
    return twiml(`<Response>
  ${speechGatherOpen(gatherActionUrl(callId, seq, missed + 1), 15, { retryOnSilence: true, businessId: call.business_id })}
    ${sayLine(voice, again, call.business_id)}
  </Gather>
  ${sayLine(voice, "I'm not able to hear you — please call back. Goodbye.", call.business_id)}
  <Hangup/>
</Response>`);
  }

  // A stray sound, not an answer: a one- or two-word scrap Twilio wasn't
  // sure of that isn't a real short answer or a menu word (lib/ai/noise.ts).
  // It never reaches the AI or the conversation; the AI's last line is said
  // again, since the noise may have cut it off. Only once in a row, so a
  // real answer Twilio scored low still gets through on the second try.
  const confidence = parseConfidence(params.Confidence);
  const afterNoise = request.nextUrl.searchParams.get("noise") === "1";
  // Never right after the AI asked for a name, a number or a spelling: a
  // name like "Mark" or "Hassan, Hassan" is short and often scored low
  // (both were dropped as noise on Dec 3).
  const askedForAnswerWithNoMenuWord = /\b(name|number|spell|phone|digits|address)\b/i.test(lastAiTurn.content || "");
  if (!afterNoise && !askedForAnswerWithNoMenuWord && confidence !== null && confidence < NOISE_CONFIDENCE && speechResult.trim().split(/\s+/).length <= 2) {
    if (isLikelyNoise(speechResult, confidence, menuWords(await menuNamesFor(call.business_id)))) {
      timer.set("path", "noise");
      console.log(`[noise] call ${shortId(callId)}: ignored "${speechResult}" (confidence ${confidence})`);
      logEvent({ businessId: call.business_id, callId, kind: "noise", message: `Ignored background sound ${quote(speechResult)} (${Math.round(confidence * 100)}% sure): repeated the last line`, data: { heard: speechResult, confidence } });
      const again = lastAiTurn.content || "Sorry, I didn't catch that. Could you say it again?";
      return twiml(`<Response>
  ${speechGatherOpen(`${gatherActionUrl(callId, seq)}&noise=1`, 15, { retryOnSilence: true, businessId: call.business_id, bargeIn: letCallerInterrupt(again) })}
    ${sayLine(voice, again, call.business_id)}
  </Gather>
  ${sayLine(voice, "I'm not able to hear you — please call back. Goodbye.", call.business_id)}
  <Hangup/>
</Response>`);
    }
  }

  // Order already placed and the caller is just saying thanks / goodbye:
  // end the call now. Sending "thanks" through the AI only produces
  // another "you're welcome" and another 15 seconds of waiting. Both
  // sides are still recorded so the transcript shows how the call ended.
  // A call can't run forever: a phone left off the hook next to a TV, or a
  // bot, used to keep the AI talking (and paying for every turn) for up to
  // Twilio's 4-hour limit. A real order takes a few minutes.
  if (callTooLong(state.call.started_at, seq)) {
    timer.set("path", "call_cap");
    logEvent({ businessId: call.business_id, callId, level: "warn", kind: "call", message: "Call ran past the time limit: hung up" });
    return twiml(`<Response>
  ${sayLine(voice, CALL_CAP_LINE, call.business_id)}
  <Hangup/>
</Response>`);
  }

  const goodbyeAfterOrder =
    call.outcome === "order_placed" &&
    (isFarewell(speechResult) ||
      (/\bbye\b/i.test(speechResult) && saysGoodbye(speechResult, menuWords(await menuNamesFor(call.business_id)))));
  if (goodbyeAfterOrder) {
    await admin.from("call_messages").insert([
      { call_id: callId, role: "customer", content: speechResult },
      { call_id: callId, role: "ai", content: POST_ORDER_GOODBYE },
    ]);
    timer.set("path", "farewell");
    logEvent({ businessId: call.business_id, callId, kind: "call", message: `Caller said goodbye after ordering ${quote(speechResult)}: hung up` });
    return twiml(`<Response>
  ${sayLine(voice, POST_ORDER_GOODBYE, call.business_id)}
  <Hangup/>
</Response>`);
  }

  // A filler only plays before the genuinely slow turns (placing the order,
  // handing the caller to a person) — see fillers.ts for why. Everything
  // else goes straight to the real answer in this same request, which also
  // skips the second round trip (and a possible second cold start) that the
  // filler path needs.
  const filler = getContextualFiller(speechResult, lastAiTurn.usedTool, lastAiTurn.content);
  timer.mark("decide");

  if (!filler) {
    timer.set("path", "direct");
    return runPhoneTurn({ businessId: call.business_id, callId, speech: speechResult, seq, timer, voice, confidence });
  }

  timer.set("path", "filler");
  const seqParam = seq === null ? "" : `&seq=${seq}`;
  const handoffId = await storeSpeech(callId, speechResult);
  const processUrl = withCallKey(`${SITE_URL}/api/webhooks/twilio/process?callId=${callId}&${speechParam("speech", speechResult, handoffId)}${seqParam}`, callId);

  // The filler used to be a bare <Say> with no <Gather> around it —
  // Twilio isn't listening for speech at all while a bare <Say> plays,
  // so a customer who kept talking through "sure, one sec" (continuing
  // the same thought, e.g. "...and a coke too") was simply never heard
  // at all, not just delayed. Wrapping it in its own <Gather> means
  // that speech is still captured (barge-in during the filler, plus a
  // short grace window after it finishes) and sent to gather-continue,
  // which stitches it onto the speech that triggered this filler
  // before processing the turn — so a continued order doesn't silently
  // lose its back half. If nothing more is heard, this falls through
  // to the same /process redirect as before. timeout is kept short
  // (1s) since this adds pure wait time to the common case where the
  // customer really is done talking.
  const continueAction = withCallKey(`${SITE_URL}/api/webhooks/twilio/gather-continue?callId=${callId}&${speechParam("original", speechResult, handoffId)}${seqParam}`, callId);

  return twiml(`<Response>
  ${speechGatherOpen(continueAction, 1, { businessId: call.business_id })}
    ${sayLine(voice, filler, call.business_id)}
  </Gather>
  <Redirect method="POST">${escapeXml(processUrl)}</Redirect>
</Response>`);
}

/** Item and add-on names on the restaurant's menu (cached with its info). */
async function menuNamesFor(businessId: string): Promise<string[]> {
  const context = await loadBusinessContext(businessId).catch(() => null);
  if (!context) return [];
  return [...context.menu.map((m) => m.name), ...context.menu.flatMap((m) => m.modifier_groups.flatMap((g) => g.modifiers.map((x) => x.name)))];
}
