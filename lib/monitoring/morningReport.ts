import { Resend } from "resend";
import { createAdminClient } from "@/lib/supabase/admin";
import { renderEmailLayout, type EmailRow } from "@/lib/email/templates";
import type { CronJobOutcome } from "@/lib/monitoring/cronRuns";

/**
 * The morning report: ONE email to the HavnLine admin covering every
 * restaurant, and only on mornings when something actually went wrong in
 * the last 24 hours. "Went wrong" means an error in the logs (an order
 * that didn't print, a payment text that didn't arrive, the AI failing
 * mid-call, a Twilio error...) or an owner pressing Report a problem.
 * Warnings alone (the AI corrected by a check, a tool refused and retried)
 * are normal on a busy night, so they're counted in the email but never
 * send one by themselves.
 */

const resend = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null;
const APP_URL = process.env.NEXT_PUBLIC_APP_URL || "https://havnline.com";
const WINDOW_HOURS = 24;
const MAX_ROWS = 5000;

interface ProblemLine {
  business_id: string;
  call_id: string | null;
  level: "warn" | "error";
  message: string;
}

interface Section {
  businessId: string;
  name: string;
  errors: number;
  warnings: number;
  reports: { note: string; callId: string | null }[];
  /** Most common error messages, "3× ..." */
  topErrors: { message: string; count: number; callId: string | null }[];
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Groups messages that differ only by numbers, amounts or quoted words. */
function shape(message: string): string {
  return message
    .replace(/"[^"]*"/g, '""')
    .replace(/\$?\d[\d.,:]*/g, "#")
    .replace(/\+?\d{7,}/g, "#")
    .slice(0, 160);
}

export function buildSections(lines: ProblemLine[], reports: { business_id: string; call_id: string | null; note: string }[], names: Map<string, string>): Section[] {
  const by = new Map<string, Section>();
  const section = (id: string) => {
    let s = by.get(id);
    if (!s) {
      s = { businessId: id, name: names.get(id) || "Unknown restaurant", errors: 0, warnings: 0, reports: [], topErrors: [] };
      by.set(id, s);
    }
    return s;
  };
  const groups = new Map<string, Map<string, { message: string; count: number; callId: string | null }>>();
  for (const l of lines) {
    const s = section(l.business_id);
    if (l.level === "error") {
      s.errors++;
      const g = groups.get(l.business_id) || new Map();
      groups.set(l.business_id, g);
      const key = shape(l.message);
      const found = g.get(key);
      if (found) found.count++;
      else g.set(key, { message: l.message, count: 1, callId: l.call_id });
    } else s.warnings++;
  }
  for (const r of reports) section(r.business_id).reports.push({ note: r.note, callId: r.call_id });
  for (const [id, g] of groups) {
    section(id).topErrors = [...g.values()].sort((a, b) => b.count - a.count).slice(0, 4);
  }
  // Only restaurants with something real to look at; worst first.
  return [...by.values()]
    .filter((s) => s.errors > 0 || s.reports.length > 0)
    .sort((a, b) => b.reports.length * 100 + b.errors - (a.reports.length * 100 + a.errors));
}

function sectionHtml(s: Section): string {
  const logs = `${APP_URL}/admin/businesses/${s.businessId}/logs`;
  const parts: string[] = [];
  const counts = [
    s.reports.length ? `${s.reports.length} owner report${s.reports.length === 1 ? "" : "s"}` : "",
    s.errors ? `${s.errors} error${s.errors === 1 ? "" : "s"}` : "",
    s.warnings ? `${s.warnings} warning${s.warnings === 1 ? "" : "s"}` : "",
  ].filter(Boolean);
  parts.push(`<div style="font-size:12px;color:#5B6475;">${counts.join(" · ")}</div>`);
  for (const r of s.reports.slice(0, 3)) {
    const link = r.callId ? ` <a href="${escapeHtml(`${logs}?call=${r.callId}`)}">call log</a>` : "";
    parts.push(`<div style="margin-top:6px;">Owner: “${escapeHtml(r.note.slice(0, 200))}”${link}</div>`);
  }
  for (const e of s.topErrors) {
    const link = e.callId ? ` <a href="${escapeHtml(`${logs}?call=${e.callId}`)}">call</a>` : "";
    parts.push(`<div style="margin-top:6px;">${e.count > 1 ? `${e.count}× ` : ""}${escapeHtml(e.message.slice(0, 220))}${link}</div>`);
  }
  parts.push(`<div style="margin-top:8px;"><a href="${escapeHtml(`${logs}?level=problems&range=7d`)}">Open their logs</a></div>`);
  return parts.join("");
}

function recipients(): string[] {
  return (process.env.PLATFORM_ADMIN_EMAIL || "")
    .split(/[,;]/)
    .map((e) => e.trim())
    .filter(Boolean);
}

export async function runMorningReport(now: Date = new Date()): Promise<CronJobOutcome> {
  const admin = createAdminClient();
  const since = new Date(now.getTime() - WINDOW_HOURS * 60 * 60 * 1000).toISOString();

  const [logsRes, reportsRes] = await Promise.all([
    admin.from("call_logs").select("business_id, call_id, level, message").neq("level", "info").gte("created_at", since).limit(MAX_ROWS),
    admin.from("problem_reports").select("business_id, call_id, note").gte("created_at", since).limit(200),
  ]);
  if (logsRes.error) {
    // Before migration 055 there's nothing to report on; not a failure.
    if (/call_logs|relation|schema cache/i.test(logsRes.error.message)) return { ok: true, result: { sent: false, skipped: "migration 055 not run" } };
    return { ok: false, result: { error: logsRes.error.message } };
  }
  const lines = (logsRes.data || []) as ProblemLine[];
  const reports = (reportsRes.data || []) as { business_id: string; call_id: string | null; note: string }[];

  const ids = [...new Set([...lines.map((l) => l.business_id), ...reports.map((r) => r.business_id)])];
  const { data: businesses } = ids.length ? await admin.from("businesses").select("id, name").in("id", ids) : { data: [] as { id: string; name: string }[] };
  const names = new Map((businesses || []).map((b) => [b.id, b.name]));
  const sections = buildSections(lines, reports, names);

  const totals = {
    restaurants: sections.length,
    errors: sections.reduce((n, s) => n + s.errors, 0),
    reports: sections.reduce((n, s) => n + s.reports.length, 0),
    warningsEverywhere: lines.filter((l) => l.level === "warn").length,
  };
  if (sections.length === 0) return { ok: true, result: { sent: false, ...totals } };

  const to = recipients();
  if (!to.length || !resend) {
    console.error("[morning-report] not emailed (PLATFORM_ADMIN_EMAIL or RESEND_API_KEY missing)");
    return { ok: false, result: { sent: false, reason: "email not configured", ...totals } };
  }

  const what = [totals.reports ? `${totals.reports} owner report${totals.reports === 1 ? "" : "s"}` : "", totals.errors ? `${totals.errors} error${totals.errors === 1 ? "" : "s"}` : ""].filter(Boolean).join(", ");
  const subject = `HavnLine morning report: ${what} at ${sections.length} restaurant${sections.length === 1 ? "" : "s"}`;
  const rows: EmailRow[] = sections.map((s) => ({ label: s.name, value: sectionHtml(s) }));
  const html = renderEmailLayout({
    preheader: subject,
    heading: "What went wrong in the last 24 hours",
    intro: `Only restaurants with an error or an owner report are listed. Everything else ran clean${totals.warningsEverywhere ? ` (${totals.warningsEverywhere} warnings in total, which are normal on a busy night)` : ""}.`,
    rows,
    cta: { label: "Open the admin dashboard", url: `${APP_URL}/admin` },
    footerNote: "One email a morning, and only when something went wrong. Logs are kept 30 days.",
  });
  try {
    await resend.emails.send({ from: "HavnLine Alerts <notifications@havnline.com>", to, subject, html });
  } catch (err) {
    return { ok: false, result: { sent: false, error: err instanceof Error ? err.message : String(err), ...totals } };
  }
  return { ok: true, result: { sent: true, ...totals } };
}
