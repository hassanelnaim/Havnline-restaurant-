"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getCurrentBusinessId } from "@/lib/supabase/business";
import { isPlatformAdmin } from "@/lib/supabase/platform-admin";
import { checkRateLimit } from "@/lib/security/rateLimit";
import { sendPlatformAlert, settleWithin } from "@/lib/monitoring/platformAlert";
import { logEvent } from "@/lib/monitoring/callLog";

export interface ReportResult {
  success: boolean;
  error?: string;
}

const APP_URL = process.env.NEXT_PUBLIC_APP_URL || "https://havnline.com";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * An owner's "Report a problem" on a call. Saved for HavnLine (migration
 * 055), added to that call's log, and emailed to the platform admin with a
 * link straight to the call's log. Owners never see the logs themselves.
 */
export async function reportCallProblemAction(callId: string, note: string): Promise<ReportResult> {
  const text = (note || "").trim().slice(0, 1000);
  if (!UUID.test(callId)) return { success: false, error: "Call not found." };
  if (text.length < 3) return { success: false, error: "Say what went wrong." };

  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { success: false, error: "Please sign in again." };
  const businessId = await getCurrentBusinessId();
  if (!businessId) return { success: false, error: "No business found for this account." };

  const admin = createAdminClient();
  const { data: call } = await admin.from("calls").select("id, phone, started_at").eq("id", callId).eq("business_id", businessId).maybeSingle();
  if (!call) return { success: false, error: "Call not found." };

  // A handful an hour is plenty; this keeps the admin's inbox safe.
  if (!(await checkRateLimit(`problem-report:${businessId}`, 10, 60))) {
    return { success: false, error: "You've sent a lot of reports this hour. Try again a bit later." };
  }

  const { data: report, error } = await admin
    .from("problem_reports")
    .insert({ business_id: businessId, call_id: callId, reported_by: user.id, note: text })
    .select("id")
    .single();
  if (error || !report) {
    console.error("[problem-report] not saved (has migration 055 been run?):", error?.message);
    return { success: false, error: "Couldn't send that. Try again in a minute." };
  }

  logEvent({ businessId, callId, level: "warn", kind: "report", message: `Owner reported a problem: "${text.slice(0, 300)}"`, data: { reportId: report.id } });

  const { data: business } = await admin.from("businesses").select("name").eq("id", businessId).maybeSingle();
  await settleWithin(
    sendPlatformAlert({
      key: `problem-report-${report.id}`,
      subject: `HavnLine: ${business?.name || "A restaurant"} reported a problem with a call`,
      heading: "A restaurant reported a problem",
      intro: "The owner pressed Report a problem on a call. Their note is below; the call's full log is one click away.",
      rows: [
        { label: "Restaurant", value: business?.name || businessId },
        { label: "Caller", value: call.phone || "unknown" },
        { label: "Call time", value: call.started_at ? new Date(call.started_at).toUTCString() : "unknown" },
        { label: "Note", value: text },
      ],
      cta: { label: "Open this call's log", url: `${APP_URL}/admin/businesses/${businessId}/logs?call=${callId}` },
      footerNote: "You're getting this because you're the HavnLine platform admin.",
    }),
    4000
  );
  return { success: true };
}

/** Admin: mark a report handled, so it leaves the list at the top of the Logs page. */
export async function resolveProblemReportAction(businessId: string, reportId: string): Promise<ReportResult> {
  if (!(await isPlatformAdmin())) return { success: false, error: "Not authorized." };
  if (!UUID.test(reportId)) return { success: false, error: "Report not found." };
  const { error } = await createAdminClient()
    .from("problem_reports")
    .update({ resolved_at: new Date().toISOString() })
    .eq("id", reportId)
    .eq("business_id", businessId);
  if (error) return { success: false, error: "Couldn't save that." };
  revalidatePath(`/admin/businesses/${businessId}/logs`);
  return { success: true };
}
