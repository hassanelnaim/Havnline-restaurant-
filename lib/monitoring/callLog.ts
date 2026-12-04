import { createAdminClient } from "@/lib/supabase/admin";
import { runAfterResponse } from "@/lib/runtime/afterResponse";

/**
 * HavnLine's own logs (migration 055), read in Admin › Restaurants › Logs.
 *
 * logEvent only adds the line to a small in-memory batch; the batch is
 * written once the response has gone back (runAfterResponse), so logging
 * never slows a call down. A failed write is reported once to the server
 * log and otherwise ignored: logging must never break the thing it logs.
 */

export type LogLevel = "info" | "warn" | "error";

export interface LogEvent {
  businessId: string | null | undefined;
  callId?: string | null;
  level?: LogLevel;
  /** A short type, shown as the line's tag: call, turn, tool, order, payment, kitchen, tablet, check, noise, twilio, error. */
  kind: string;
  message: string;
  data?: Record<string, unknown>;
}

const MAX_MESSAGE = 600;
const MAX_DATA = 8_000;

let batch: Record<string, unknown>[] = [];
let scheduled = false;
let warnedOnce = false;

function clip(data: Record<string, unknown> | undefined): Record<string, unknown> | null {
  if (!data) return null;
  try {
    const text = JSON.stringify(data);
    return text.length <= MAX_DATA ? data : { truncated: true, preview: text.slice(0, MAX_DATA) };
  } catch {
    return { unserializable: true };
  }
}

async function flush(): Promise<void> {
  // Let the rest of this request add its lines first.
  await new Promise((r) => setTimeout(r, 25));
  const rows = batch;
  batch = [];
  scheduled = false;
  if (!rows.length) return;
  try {
    const { error } = await createAdminClient().from("call_logs").insert(rows);
    if (error && !warnedOnce) {
      warnedOnce = true;
      console.warn("[call-log] not saved (has migration 055 been run?):", error.message);
    }
  } catch (err) {
    if (!warnedOnce) {
      warnedOnce = true;
      console.warn("[call-log] not saved:", err);
    }
  }
}

export function logEvent(event: LogEvent): void {
  if (!event.businessId) return;
  batch.push({
    business_id: event.businessId,
    call_id: event.callId || null,
    level: event.level || "info",
    kind: event.kind,
    message: event.message.length > MAX_MESSAGE ? event.message.slice(0, MAX_MESSAGE - 1) + "…" : event.message,
    data: clip(event.data),
    created_at: new Date().toISOString(),
  });
  if (!scheduled) {
    scheduled = true;
    runAfterResponse("call log", flush());
  }
}

/** Reads the outcome of a tool result for the log: worked, or why it didn't. */
export function toolOutcome(result: unknown): { ok: boolean; reason: string | null } {
  const r = (result || {}) as Record<string, unknown>;
  // "Which one did they mean?" is the normal flow (the AI asks the caller), not a failure.
  if (r.needs_choice || r.needs_confirmation) {
    const why = (r.reason || r.message || "needs a choice") as string;
    return { ok: true, reason: String(why).slice(0, 300) };
  }
  if (r.success === false || r.error) {
    const reason = (r.reason || r.error || r.message) as string | null;
    return { ok: false, reason: reason ? String(reason).slice(0, 300) : "failed" };
  }
  return { ok: true, reason: null };
}

/** "Caller said" text with its Twilio confidence, for the turn line. */
export function quote(text: string, max = 160): string {
  const t = text.replace(/\s+/g, " ").trim();
  return `"${t.length > max ? t.slice(0, max - 1) + "…" : t}"`;
}
