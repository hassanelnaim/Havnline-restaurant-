"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { compactDollars, type SalesBucket, type SalesData, type SalesUnit } from "@/lib/analytics/shared";

const LABELS: Record<SalesUnit, string> = { hour: "Hourly", day: "Daily", week: "Weekly", month: "Monthly" };
// The big number is always the period you're in right now (this hour,
// today, this week, this month), never the whole chart added up.
const NOW_LABEL: Record<SalesUnit, string> = { hour: "this hour", day: "today", week: "this week", month: "this month" };
const PREV_LABEL: Record<SalesUnit, string> = { hour: "Last hour", day: "Yesterday", week: "Last week", month: "Last month" };
const CHART_LABEL: Record<SalesUnit, string> = {
  hour: "Each hour, last 24 hours",
  day: "Each hour today",
  week: "Each day this week",
  month: "Each month, last 12 months",
};
const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

type ChartBucket = SalesBucket & { future?: boolean; label?: string };

/** "YYYY-MM-DD" plus n days, as plain calendar dates. */
function addDays(dateKey: string, n: number): string {
  const [y, m, d] = dateKey.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return t.toISOString().slice(0, 10);
}
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const REFRESH_MS = 60_000;
// On a narrow screen 24 bars can't each fit a money label, so the chart
// scrolls sideways instead of squeezing the labels into each other.
const MIN_COLUMN_PX = 46;

const dollars = (cents: number) => `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Short axis label from the bucket's local start ("YYYY-MM-DDTHH:MM:SS"). */
function bucketLabel(unit: SalesUnit, local: string): string {
  const [date, time] = local.split("T");
  const [, m, d] = date.split("-").map(Number);
  const hour = parseInt(time.slice(0, 2), 10);
  if (unit === "hour") return `${hour % 12 === 0 ? 12 : hour % 12}${hour >= 12 ? "p" : "a"}`;
  if (unit === "month") return MONTHS[m - 1];
  return `${MONTHS[m - 1]} ${d}`;
}

/** Full description for screen readers. */
function bucketDescription(unit: SalesUnit, b: SalesBucket): string {
  const [date, time] = b.local.split("T");
  const [y, m, d] = date.split("-").map(Number);
  const hour = parseInt(time.slice(0, 2), 10);
  const when =
    unit === "hour" ? `${MONTHS[m - 1]} ${d}, ${hour % 12 === 0 ? 12 : hour % 12} ${hour >= 12 ? "PM" : "AM"}`
    : unit === "month" ? `${MONTHS[m - 1]} ${y}`
    : unit === "week" ? `Week of ${MONTHS[m - 1]} ${d}`
    : `${MONTHS[m - 1]} ${d}, ${y}`;
  return `${when}: ${dollars(b.totalCents)}, ${b.orders} order${b.orders === 1 ? "" : "s"}`;
}

// The period still in progress is drawn striped, so it doesn't read as a
// bad day/week when it has only just started.
const IN_PROGRESS_STYLE = {
  backgroundImage:
    "repeating-linear-gradient(135deg, rgba(255,255,255,0.45) 0 6px, rgba(255,255,255,0) 6px 12px), linear-gradient(to top, #60A5FA, #2563EB)",
};

export function SalesCard({ data }: { data: SalesData | null }) {
  const router = useRouter();
  const [unit, setUnit] = useState<SalesUnit>("day");
  const [selected, setSelected] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  // On a phone the chart scrolls sideways; start at the newest periods.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    // Today's hours and this week's days run into the future, so center the
    // current bar instead of jumping to the empty end.
    const now = el.querySelector<HTMLElement>("[data-now]");
    if (!now) { el.scrollLeft = el.scrollWidth; return; }
    el.scrollLeft = 0;
    const box = el.getBoundingClientRect();
    const bar = now.getBoundingClientRect();
    el.scrollLeft = Math.max(0, bar.left - box.left - el.clientWidth / 2 + bar.width / 2);
  }, [unit, data]);

  // Re-run the server query every minute (and when the tab comes back into
  // view) so the newest period fills in and the oldest one drops off
  // without anyone reloading the page.
  useEffect(() => {
    const tick = () => { if (document.visibilityState === "visible") router.refresh(); };
    const id = setInterval(tick, REFRESH_MS);
    document.addEventListener("visibilitychange", tick);
    return () => { clearInterval(id); document.removeEventListener("visibilitychange", tick); };
  }, [router]);

  if (!data) {
    return (
      <div className="rounded-2xl border border-border bg-card p-5 shadow-card">
        <h2 className="font-display text-[15px] font-semibold text-ink">Sales</h2>
        <p className="mt-2 text-[12.5px] text-text-faint">Sales charts aren&apos;t available right now. They&apos;ll appear once the latest database update has been applied.</p>
      </div>
    );
  }

  const series = data.series[unit];
  const current = series[series.length - 1] || { local: "", totalCents: 0, orders: 0 };
  const prior = series[series.length - 2] || null;
  const total = current.totalCents;
  const orders = current.orders;
  const avgOrderCents = orders > 0 ? Math.round(total / orders) : 0;
  const todayKey = (data.series.day[data.series.day.length - 1]?.local || "").slice(0, 10);

  // Weekly: one bar per day of this week, Monday to Sunday, each with what
  // it made on top. Days still to come are empty.
  // Daily is today and nothing else: today's total, and its hours so far.
  const buckets: ChartBucket[] =
    unit === "day"
      ? Array.from({ length: 24 }, (_, h) => {
          const local = `${todayKey}T${String(h).padStart(2, "0")}:00:00`;
          const hour = data.series.hour.find((b) => b.local === local);
          const nowLocal = data.series.hour[data.series.hour.length - 1]?.local || "";
          return { local, totalCents: hour?.totalCents || 0, orders: hour?.orders || 0, future: local > nowLocal };
        })
      : unit === "week" && current.local
      ? WEEKDAYS.map((name, i) => {
          const key = addDays(current.local.slice(0, 10), i);
          const day = data.series.day.find((b) => b.local.startsWith(key));
          return { local: `${key}T00:00:00`, totalCents: day?.totalCents || 0, orders: day?.orders || 0, future: key > todayKey, label: name };
        })
      : series;
  const max = Math.max(1, ...buckets.map((b) => b.totalCents));
  const labelEvery = unit === "hour" || unit === "day" ? 3 : 1;
  const nowHour = data.series.hour[data.series.hour.length - 1]?.local || "";
  const isNow = (b: ChartBucket, i: number) => (unit === "week" ? b.local.startsWith(todayKey) : unit === "day" ? b.local === nowHour : i === buckets.length - 1);
  // What one bar is: an hour on Hourly and Daily, a day on Weekly.
  const barUnit: SalesUnit = unit === "day" ? "hour" : unit === "week" ? "day" : unit;
  const busiest = unit === "day" ? buckets.reduce<ChartBucket | null>((best, b) => (b.totalCents > (best?.totalCents || 0) ? b : best), null) : null;

  return (
    <div className="rounded-2xl border border-border bg-card p-5 shadow-card sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="font-display text-[15px] font-semibold text-ink">{unit === "day" ? "Sales today" : "Sales"}</h2>
          <p className="mt-0.5 text-[12px] text-text-faint">{CHART_LABEL[unit]}</p>
        </div>
        <div role="tablist" aria-label="Sales timeframe" className="inline-flex rounded-lg border border-border bg-paper p-0.5">
          {(Object.keys(LABELS) as SalesUnit[]).map((u) => (
            <button
              key={u}
              role="tab"
              aria-selected={u === unit}
              onClick={() => { setUnit(u); setSelected(null); }}
              className={`rounded-md px-3 py-1 text-[12px] font-medium transition-colors ${u === unit ? "bg-card text-ink shadow-sm" : "text-text-muted hover:text-ink"}`}
            >
              {LABELS[u]}
            </button>
          ))}
        </div>
      </div>

      <div className="mt-4 flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <div className="font-display text-[32px] font-semibold leading-none text-ink" data-testid="sales-now">{dollars(total)}</div>
        <div className="text-[13px] text-text-muted">{orders} paid order{orders === 1 ? "" : "s"} {NOW_LABEL[unit]}</div>
      </div>

      {/* Figures strip */}
      <div className="mt-4 grid grid-cols-1 gap-px overflow-hidden rounded-xl border border-border bg-border sm:grid-cols-2">
        {unit === "day" ? (
          <div className="bg-paper px-4 py-3">
            <div className="text-[11px] font-semibold uppercase tracking-wide text-text-faint">Busiest hour today</div>
            <div className="mt-1 text-[15px] font-semibold text-ink">
              {busiest ? (
                <>
                  {bucketLabel("hour", busiest.local).replace(/([ap])$/, " $1m").toUpperCase()}
                  <span className="ml-1.5 text-[12px] font-normal text-text-faint">{dollars(busiest.totalCents)}</span>
                </>
              ) : (
                <span className="text-[14px] font-medium text-text-muted">No sales yet today</span>
              )}
            </div>
          </div>
        ) : (
          <div className="bg-paper px-4 py-3">
            <div className="text-[11px] font-semibold uppercase tracking-wide text-text-faint">{PREV_LABEL[unit]}</div>
            <div className="mt-1 text-[15px] font-semibold text-ink">
              {dollars(prior?.totalCents || 0)}
              <span className="ml-1.5 text-[12px] font-normal text-text-faint">{prior?.orders || 0} order{prior?.orders === 1 ? "" : "s"}</span>
            </div>
          </div>
        )}
        <div className="bg-paper px-4 py-3">
          <div className="text-[11px] font-semibold uppercase tracking-wide text-text-faint">Average order {NOW_LABEL[unit]}</div>
          <div className="mt-1 text-[15px] font-semibold text-ink">{dollars(avgOrderCents)}</div>
        </div>
      </div>

      {/* Chart */}
      <div ref={scrollRef} className="mt-5 overflow-x-auto pb-1">
        <div style={{ minWidth: buckets.length * MIN_COLUMN_PX }}>
          <div className="flex h-52 items-end gap-1.5 border-b border-border pt-7" role="list" aria-label={`Sales per ${unit}`}>
            {buckets.map((b, i) => {
              const inProgress = isNow(b, i);
              const pct = b.totalCents === 0 ? 0 : Math.max(4, Math.round((b.totalCents / max) * 100));
              const isSelected = selected === b.local;
              return (
                <button
                  type="button"
                  key={b.local}
                  role="listitem"
                  data-now={inProgress && unit !== "hour" && unit !== "month" ? "" : undefined}
                  aria-label={bucketDescription(barUnit, b)}
                  onClick={() => setSelected(isSelected ? null : b.local)}
                  className="relative flex h-full min-w-0 flex-1 flex-col justify-end focus:outline-none"
                >
                  <div
                    className={`relative w-full rounded-t-md transition-all ${b.totalCents === 0 ? "bg-transparent" : inProgress ? "" : "bg-gradient-to-t from-brand-light to-brand"} ${isSelected ? "ring-2 ring-brand-dark ring-offset-1" : ""}`}
                    style={{ height: `${pct}%`, ...(inProgress && b.totalCents > 0 ? IN_PROGRESS_STYLE : {}) }}
                  >
                    {!b.future && (
                      <span
                        className={`absolute -top-5 left-1/2 -translate-x-1/2 whitespace-nowrap text-[11px] font-semibold ${b.totalCents === 0 ? "text-text-faint/70" : "text-brand-dark"}`}
                      >
                        {unit === "week" ? dollars(b.totalCents) : compactDollars(b.totalCents)}
                      </span>
                    )}
                  </div>
                </button>
              );
            })}
          </div>
          <div className="mt-1.5 flex gap-1.5">
            {buckets.map((b, i) => {
              const inProgress = isNow(b, i);
              const show = unit === "day" ? i % labelEvery === 0 || inProgress : (buckets.length - 1 - i) % labelEvery === 0;
              return (
                <div key={b.local} className="min-w-0 flex-1 text-center">
                  <div className={`truncate text-[10.5px] ${selected === b.local ? "font-semibold text-ink" : "text-text-faint"}`}>{b.label ? `${b.label} ${bucketLabel("day", b.local).split(" ")[1]}` : show ? bucketLabel(barUnit, b.local) : ""}</div>
                  {inProgress && <div className="text-[9.5px] font-medium uppercase tracking-wide text-brand">so far</div>}
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {selected && (() => {
        const b = buckets.find((x) => x.local === selected);
        return b ? <p className="mt-3 text-[12.5px] text-text-muted">{bucketDescription(barUnit, b)}</p> : null;
      })()}
      <p className="mt-3 text-[11px] text-text-faint">Only paid orders count, after any refunds. The striped bar is {NOW_LABEL[barUnit]}, still filling in.</p>
    </div>
  );
}
