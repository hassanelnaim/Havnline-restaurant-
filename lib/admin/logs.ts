import { createAdminClient } from "@/lib/supabase/admin";
import { localDateKeyNow } from "@/lib/business/hours";
import { localDayBoundsUtc } from "@/lib/format";

/**
 * Reads HavnLine's own logs (migration 055) for Admin › Restaurants › Logs.
 * Platform admin only: the page that calls this checks that first.
 */

export type LogRange = "hour" | "today" | "7d" | "30d";
export const LOG_RANGES: { key: LogRange; label: string }[] = [
  { key: "hour", label: "Last hour" },
  { key: "today", label: "Today" },
  { key: "7d", label: "7 days" },
  { key: "30d", label: "30 days" },
];

export interface LogRow {
  id: number;
  call_id: string | null;
  created_at: string;
  level: "info" | "warn" | "error";
  kind: string;
  message: string;
  data: Record<string, unknown> | null;
}

export interface ProblemReport {
  id: string;
  call_id: string | null;
  note: string;
  reported_by: string | null;
  created_at: string;
  resolved_at: string | null;
}

export interface CallSummary {
  id: string;
  phone: string | null;
  started_at: string | null;
  duration_seconds: number | null;
  outcome: string | null;
  status: string | null;
}

export const PAGE_SIZE = 300;

export function parseRange(value: string | undefined): LogRange {
  return value === "hour" || value === "7d" || value === "30d" ? value : "today";
}

/** When the range starts, as an ISO time. "Today" is the restaurant's own today. */
export function rangeStart(range: LogRange, timezone: string, now: Date = new Date()): string {
  if (range === "hour") return new Date(now.getTime() - 60 * 60 * 1000).toISOString();
  if (range === "7d") return new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
  if (range === "30d") return new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString();
  return localDayBoundsUtc(localDateKeyNow(timezone, now), timezone).startIso;
}

/** Search text safe to put inside an ilike pattern. */
export function searchPattern(q: string): string | null {
  const clean = q.replace(/[%_\\,()*]/g, " ").replace(/\s+/g, " ").trim().slice(0, 100);
  return clean ? `%${clean}%` : null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function readLogs(input: {
  businessId: string;
  timezone: string;
  range: LogRange;
  problemsOnly: boolean;
  q: string;
  callId: string | null;
  /** Only lines older than this (for "Show older"). */
  before: string | null;
}): Promise<{ available: boolean; rows: LogRow[]; more: boolean }> {
  const admin = createAdminClient();
  const callId = input.callId && UUID.test(input.callId) ? input.callId : null;
  let query = admin
    .from("call_logs")
    .select("id, call_id, created_at, level, kind, message, data")
    .eq("business_id", input.businessId)
    .order("created_at", { ascending: !!callId })
    .order("id", { ascending: !!callId })
    .limit(PAGE_SIZE + 1);
  // One call's timeline: every line of it, oldest first, whatever the range.
  if (callId) query = query.eq("call_id", callId);
  else query = query.gte("created_at", rangeStart(input.range, input.timezone));
  if (input.problemsOnly) query = query.neq("level", "info");
  const pattern = searchPattern(input.q);
  if (pattern) query = query.ilike("message", pattern);
  if (input.before && !callId && !Number.isNaN(Date.parse(input.before))) query = query.lt("created_at", input.before);
  const { data, error } = await query;
  if (error) return { available: false, rows: [], more: false };
  const rows = (data || []) as LogRow[];
  return { available: true, rows: rows.slice(0, PAGE_SIZE), more: rows.length > PAGE_SIZE };
}

/** How many warnings and errors in the range, for the counters at the top. */
export async function countProblems(businessId: string, since: string): Promise<{ warn: number; error: number }> {
  const admin = createAdminClient();
  const [w, e] = await Promise.all([
    admin.from("call_logs").select("id", { count: "exact", head: true }).eq("business_id", businessId).eq("level", "warn").gte("created_at", since),
    admin.from("call_logs").select("id", { count: "exact", head: true }).eq("business_id", businessId).eq("level", "error").gte("created_at", since),
  ]);
  return { warn: w.count || 0, error: e.count || 0 };
}

export async function readProblemReports(businessId: string, callId: string | null): Promise<ProblemReport[]> {
  const admin = createAdminClient();
  let query = admin
    .from("problem_reports")
    .select("id, call_id, note, reported_by, created_at, resolved_at")
    .eq("business_id", businessId)
    .order("created_at", { ascending: false })
    .limit(20);
  if (callId && UUID.test(callId)) query = query.eq("call_id", callId);
  else query = query.is("resolved_at", null);
  const { data, error } = await query;
  return error ? [] : ((data || []) as ProblemReport[]);
}

export async function readCallSummary(businessId: string, callId: string): Promise<CallSummary | null> {
  if (!UUID.test(callId)) return null;
  const { data } = await createAdminClient()
    .from("calls")
    .select("id, phone, started_at, duration_seconds, outcome, status")
    .eq("id", callId)
    .eq("business_id", businessId)
    .maybeSingle();
  return (data as CallSummary | null) || null;
}
