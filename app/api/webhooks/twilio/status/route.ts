import { NextRequest, NextResponse } from "next/server";
import { endCall, findInProgressCallId, findCallIdBySid } from "@/lib/ai/receptionist";
import { resolveBusinessFromPhoneNumber } from "@/lib/ai/context";
import { validateTwilioSignature } from "@/lib/integrations/telephony/twilioProvider";
import { getRequestUrl } from "@/lib/ai/twimlHelpers";
import { sendCallNotificationEmail } from "@/lib/notifications/call-email";
import { reportCallErrors } from "@/lib/monitoring/callErrorReport";
import { settleWithin, sendPlatformAlert } from "@/lib/monitoring/platformAlert";
import { logEvent } from "@/lib/monitoring/callLog";
import { createAdminClient } from "@/lib/supabase/admin";

const OUTCOME_WORDS: Record<string, string> = {
  order_placed: "order placed",
  question_answered: "question answered",
  escalated: "needs a call back",
  no_action: "no order",
  missed: "missed",
};

function lengthText(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return m ? `${m}m ${s}s` : `${s}s`;
}

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * POST /api/webhooks/twilio/status
 *
 * Twilio posts here when a call's status changes — not just once at
 * the end. If this route is configured to fire on every status change
 * (ringing, in-progress, completed, etc.), calling endCall() on an
 * early event would record duration=0 before the real duration is
 * ever known, since Twilio's CallDuration is only meaningful once the
 * call has actually completed. This is a likely real cause of calls
 * always showing "0m" — added a check so duration is only ever
 * recorded on a genuine terminal status.
 */
const TERMINAL_STATUSES = ["completed", "busy", "failed", "no-answer", "canceled"];

export async function POST(request: NextRequest) {
  const formData = await request.formData();
  const params: Record<string, string> = {};
  formData.forEach((value, key) => (params[key] = String(value)));

  const resolved = await resolveBusinessFromPhoneNumber(params.To);
  const signature = request.headers.get("x-twilio-signature");
  const fullUrl = getRequestUrl(request);
  if (!validateTwilioSignature(signature, fullUrl, params, resolved?.subAccountAuthToken)) {
    return new NextResponse("Invalid signature", { status: 403 });
  }

  let callId = request.nextUrl.searchParams.get("callId");
  const callStatus = params.CallStatus;
  const duration = parseInt(params.CallDuration || "0", 10);

  // The number-level callback URL has no callId (see
  // findInProgressCallId), so find the call by who was calling.
  // Matched by Twilio's call id first (exact, migration 037); by the
  // caller's number only for calls started before that, which could pick
  // the wrong call when one number had two calls open.
  if (!callId && resolved && TERMINAL_STATUSES.includes(callStatus)) {
    if (params.CallSid) callId = await findCallIdBySid(resolved.businessId, params.CallSid);
    if (!callId && params.From) callId = await findInProgressCallId(resolved.businessId, params.From);
  }

  if (callId && TERMINAL_STATUSES.includes(callStatus)) {
    // Each step below is independent: a failure closing the call must
    // not also skip the end-of-call email and the Twilio error report.
    try {
      await endCall(callId, duration);
      if (resolved) {
        const { data: ended } = await createAdminClient().from("calls").select("outcome").eq("id", callId).maybeSingle();
        const outcome = ended?.outcome ? OUTCOME_WORDS[ended.outcome] || ended.outcome.replace(/_/g, " ") : "no outcome";
        logEvent({
          businessId: resolved.businessId,
          callId,
          level: callStatus === "failed" ? "warn" : "info",
          kind: "call",
          message: `Call ended · ${lengthText(duration)} · ${outcome}${callStatus !== "completed" ? ` (${callStatus})` : ""}`,
          data: { callStatus, duration },
        });
      }
    } catch (err) {
      console.error("[twilio-status] endCall failed:", err);
      await settleWithin(
        sendPlatformAlert({
          key: "call-not-closed",
          subject: "HavnLine: a finished call could not be saved",
          heading: "A call was not marked completed",
          intro: "A call ended but HavnLine could not record that in the database after two tries. It will keep showing as in progress with no duration. This is usually a database problem.",
          rows: [{ label: "Detail", value: (err instanceof Error ? err.message : String(err)).slice(0, 300) }],
        }),
        1500
      );
    }

    // sendCallNotificationEmail no-ops on its own if the business hasn't
    // turned call notifications on. Awaited (briefly) rather than fired
    // and forgotten: on serverless, work left running after the response
    // is sent can be cut off before the email goes out.
    if (resolved) {
      await settleWithin(
        sendCallNotificationEmail(resolved.businessId, callId).catch((err) => console.error("Call notification email failed:", err)),
        5000
      );
    }
  } else if (TERMINAL_STATUSES.includes(callStatus)) {
    console.error(`[twilio-status] could not match ended call ${params.CallSid} from ${params.From} to a call record`);
    if (resolved) logEvent({ businessId: resolved.businessId, level: "warn", kind: "call", message: `A call from ${params.From || "unknown"} ended but couldn't be matched to a call record`, data: { callSid: params.CallSid || null, callStatus } });
  }

  // Independent of the block above (which needs a callId this callback
  // doesn't always carry): once a call is over, ask Twilio whether it
  // logged any errors for it, and email the platform owner if so. Bounded
  // so a slow Twilio API can't hold up this webhook.
  if (resolved?.subAccountAuthToken && params.CallSid && params.AccountSid && TERMINAL_STATUSES.includes(callStatus)) {
    await settleWithin(
      reportCallErrors({
        businessId: resolved.businessId,
        accountSid: params.AccountSid,
        authToken: resolved.subAccountAuthToken,
        callSid: params.CallSid,
        callStatus,
      }).catch((err) => console.error("Call error report failed:", err)),
      6000
    );
  }

  return new NextResponse("OK");
}
