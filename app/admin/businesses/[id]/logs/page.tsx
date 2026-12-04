import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft, Radio, Search } from "lucide-react";
import { requirePlatformAdmin } from "@/lib/supabase/platform-admin";
import { createAdminClient } from "@/lib/supabase/admin";
import { isSupabaseConfigured } from "@/lib/supabase/server";
import { AutoRefresh } from "@/components/admin/auto-refresh";
import { ResolveReportButton } from "@/components/admin/resolve-report-button";
import {
  LOG_RANGES,
  parseRange,
  rangeStart,
  readLogs,
  countProblems,
  readProblemReports,
  readCallSummary,
  type LogRow,
} from "@/lib/admin/logs";

export const dynamic = "force-dynamic";

type Search = { range?: string; level?: string; q?: string; call?: string; live?: string; before?: string };

const LEVEL_STYLE: Record<LogRow["level"], string> = {
  info: "bg-paper text-text-muted",
  warn: "bg-amber-50 text-amber-800",
  error: "bg-danger-soft text-danger",
};
const ROW_STYLE: Record<LogRow["level"], string> = {
  info: "",
  warn: "bg-amber-50/40",
  error: "bg-danger-soft/40",
};

function timeText(iso: string, timezone: string, withDate: boolean): string {
  const d = new Date(iso);
  const opts: Intl.DateTimeFormatOptions = { timeZone: timezone, hour: "numeric", minute: "2-digit", second: "2-digit" };
  if (withDate) Object.assign(opts, { month: "short", day: "numeric" });
  try {
    return d.toLocaleString("en-US", opts);
  } catch {
    return d.toISOString();
  }
}

function lengthText(seconds: number | null): string {
  if (!seconds) return "0s";
  const m = Math.floor(seconds / 60);
  return m ? `${m}m ${seconds % 60}s` : `${seconds}s`;
}

export default async function BusinessLogsPage(props: { params: Promise<{ id: string }>; searchParams: Promise<Search> }) {
  const [{ id }, sp] = await Promise.all([props.params, props.searchParams]);
  await requirePlatformAdmin();
  if (!isSupabaseConfigured()) notFound();

  const admin = createAdminClient();
  const { data: business } = await admin.from("businesses").select("id, name, timezone").eq("id", id).maybeSingle();
  if (!business) notFound();
  const timezone = business.timezone || "America/New_York";

  const range = parseRange(sp.range);
  const problemsOnly = sp.level === "problems";
  const q = (sp.q || "").slice(0, 100);
  const callId = sp.call || null;
  const live = sp.live === "1";

  const [logs, counts, reports, call] = await Promise.all([
    readLogs({ businessId: id, timezone, range, problemsOnly, q, callId, before: sp.before || null }),
    countProblems(id, rangeStart(range, timezone)),
    readProblemReports(id, callId),
    callId ? readCallSummary(id, callId) : Promise.resolve(null),
  ]);

  const base = `/admin/businesses/${id}/logs`;
  const href = (change: Partial<Search>) => {
    const next: Record<string, string> = {};
    const merged: Search = { range: sp.range, level: sp.level, q: sp.q, call: sp.call, live: sp.live, ...change };
    for (const [k, v] of Object.entries(merged)) if (v) next[k] = v;
    delete next.before;
    if (change.before) next.before = change.before;
    const qs = new URLSearchParams(next).toString();
    return qs ? `${base}?${qs}` : base;
  };
  const withDate = range === "7d" || range === "30d" || !!callId;

  return (
    <div>
      {live && <AutoRefresh intervalMs={4000} />}
      <Link
        href={callId ? href({ call: undefined }) : `/admin/businesses/${id}`}
        className="flex items-center gap-1.5 text-[13px] font-medium text-text-muted hover:text-text"
      >
        <ArrowLeft className="h-3.5 w-3.5" /> {callId ? "All logs" : `Back to ${business.name}`}
      </Link>

      <div className="mt-4 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-[24px] font-semibold text-ink">{callId ? "Call log" : "Logs"}</h1>
          <p className="mt-1 text-[13px] text-text-muted">
            {business.name} · times in {timezone.replace(/_/g, " ")}
          </p>
        </div>
        {!callId && (
          <div className="flex gap-2 text-[12.5px]" data-testid="log-counts">
            <span className="rounded-lg bg-amber-50 px-2.5 py-1 font-medium text-amber-800">{counts.warn} warnings</span>
            <span className="rounded-lg bg-danger-soft px-2.5 py-1 font-medium text-danger">{counts.error} errors</span>
          </div>
        )}
      </div>

      {call && (
        <div className="mt-4 flex flex-wrap gap-x-6 gap-y-1 rounded-2xl border border-border bg-card px-5 py-4 text-[13px] shadow-card" data-testid="call-summary">
          <span><span className="text-text-faint">Caller</span> <span className="font-medium text-ink">{call.phone || "unknown"}</span></span>
          <span><span className="text-text-faint">Started</span> <span className="font-medium text-ink">{call.started_at ? timeText(call.started_at, timezone, true) : "unknown"}</span></span>
          <span><span className="text-text-faint">Length</span> <span className="font-medium text-ink">{lengthText(call.duration_seconds)}</span></span>
          <span><span className="text-text-faint">Outcome</span> <span className="font-medium text-ink">{(call.outcome || call.status || "unknown").replace(/_/g, " ")}</span></span>
        </div>
      )}

      {reports.length > 0 && (
        <div className="mt-4 rounded-2xl border border-amber-200 bg-amber-50 px-5 py-4" data-testid="problem-reports">
          <div className="text-[12px] font-semibold uppercase tracking-wide text-amber-800">
            {callId ? "Reported by the owner" : "Open reports from the owner"}
          </div>
          <div className="mt-2 divide-y divide-amber-200">
            {reports.map((r) => (
              <div key={r.id} className="flex flex-wrap items-start justify-between gap-3 py-2.5 text-[13px]">
                <div className="min-w-0 flex-1">
                  <p className="text-ink">“{r.note}”</p>
                  <p className="mt-0.5 text-[12px] text-text-muted">
                    {timeText(r.created_at, timezone, true)}
                    {r.resolved_at && " · handled"}
                    {!callId && r.call_id && (
                      <>
                        {" · "}
                        <Link className="font-medium text-brand hover:underline" href={href({ call: r.call_id })}>
                          View the call
                        </Link>
                      </>
                    )}
                  </p>
                </div>
                {!r.resolved_at && <ResolveReportButton businessId={id} reportId={r.id} />}
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="mt-4 flex flex-wrap items-center gap-2">
        {!callId && (
          <div className="flex rounded-lg border border-border bg-card p-0.5">
            {LOG_RANGES.map((r) => (
              <Link
                key={r.key}
                href={href({ range: r.key === "today" ? undefined : r.key })}
                className={`rounded-md px-3 py-1.5 text-[12.5px] font-medium ${range === r.key ? "bg-ink text-white" : "text-text-muted hover:text-text"}`}
              >
                {r.label}
              </Link>
            ))}
          </div>
        )}
        <div className="flex rounded-lg border border-border bg-card p-0.5">
          <Link href={href({ level: undefined })} className={`rounded-md px-3 py-1.5 text-[12.5px] font-medium ${!problemsOnly ? "bg-ink text-white" : "text-text-muted hover:text-text"}`}>
            Everything
          </Link>
          <Link href={href({ level: "problems" })} className={`rounded-md px-3 py-1.5 text-[12.5px] font-medium ${problemsOnly ? "bg-ink text-white" : "text-text-muted hover:text-text"}`}>
            Warnings &amp; errors
          </Link>
        </div>
        <form action={base} method="get" className="flex min-w-[220px] flex-1 items-center gap-2 rounded-lg border border-border bg-card px-3">
          <Search className="h-3.5 w-3.5 text-text-faint" />
          {sp.range && <input type="hidden" name="range" value={sp.range} />}
          {sp.level && <input type="hidden" name="level" value={sp.level} />}
          {sp.call && <input type="hidden" name="call" value={sp.call} />}
          {sp.live && <input type="hidden" name="live" value={sp.live} />}
          <input
            name="q"
            defaultValue={q}
            placeholder="Search: a caller's words, an item, an error…"
            className="h-9 w-full bg-transparent text-[13px] text-text outline-none placeholder:text-text-faint"
          />
        </form>
        <Link
          href={href({ live: live ? undefined : "1" })}
          className={`inline-flex h-9 items-center gap-1.5 rounded-lg border px-3 text-[12.5px] font-medium ${live ? "border-success/30 bg-success-soft text-success" : "border-border bg-card text-text-muted hover:text-text"}`}
          data-testid="live-toggle"
        >
          <Radio className="h-3.5 w-3.5" /> {live ? "Live" : "Go live"}
        </Link>
      </div>

      <div className="mt-4 overflow-hidden rounded-2xl border border-border bg-card shadow-card">
        {!logs.available ? (
          <p className="px-5 py-6 text-[13px] text-text-muted">Logs aren't set up yet. Run migration 055 (Admin › Health shows when it has run).</p>
        ) : logs.rows.length === 0 ? (
          <p className="px-5 py-6 text-[13px] text-text-muted">
            {callId ? "Nothing logged for this call." : q || problemsOnly ? "Nothing matches." : "Nothing logged in this time range."}
          </p>
        ) : (
          <div className="divide-y divide-border-soft font-mono text-[12px]" data-testid="log-rows">
            {logs.rows.map((row) => (
              <details key={row.id} className={`group ${ROW_STYLE[row.level]}`} data-level={row.level} data-kind={row.kind}>
                <summary className="flex cursor-pointer list-none items-start gap-3 px-4 py-2 hover:bg-paper/70">
                  <span className="w-[118px] shrink-0 whitespace-nowrap text-text-faint sm:w-[150px]">{timeText(row.created_at, timezone, withDate)}</span>
                  <span className={`w-[46px] shrink-0 rounded px-1.5 text-center text-[10.5px] font-semibold uppercase leading-5 ${LEVEL_STYLE[row.level]}`}>{row.level}</span>
                  <span className="hidden w-[64px] shrink-0 text-text-muted sm:inline">{row.kind}</span>
                  <span className="min-w-0 flex-1 break-words text-text" data-testid="log-message">{row.message}</span>
                  {!callId && row.call_id && (
                    <Link href={href({ call: row.call_id })} className="shrink-0 font-sans text-[11.5px] font-medium text-brand hover:underline">
                      Call ›
                    </Link>
                  )}
                </summary>
                <div className="space-y-1 border-t border-border-soft bg-paper px-4 py-3 text-[11.5px] text-text-muted">
                  <div>{new Date(row.created_at).toISOString()} · {row.kind}{row.call_id ? ` · call ${row.call_id}` : ""}</div>
                  {row.data && <pre className="overflow-x-auto whitespace-pre-wrap break-words text-text">{JSON.stringify(row.data, null, 2)}</pre>}
                </div>
              </details>
            ))}
          </div>
        )}
      </div>

      {logs.more && !callId && (
        <div className="mt-3 flex justify-center">
          <Link href={href({ before: logs.rows[logs.rows.length - 1].created_at })} className="rounded-lg border border-border bg-card px-4 py-2 text-[12.5px] font-medium text-text hover:bg-paper">
            Show older
          </Link>
        </div>
      )}
    </div>
  );
}
