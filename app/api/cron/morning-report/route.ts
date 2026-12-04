import { NextRequest, NextResponse } from "next/server";
import { runMorningReport } from "@/lib/monitoring/morningReport";
import { runCronJob } from "@/lib/monitoring/cronRuns";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * GET /api/cron/morning-report — runs every morning (vercel.json): one
 * email to the HavnLine admin listing what went wrong at any restaurant in
 * the last 24 hours, sent only if something did (lib/monitoring/morningReport.ts).
 */
export async function GET(request: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) return new NextResponse("Not configured", { status: 500 });
  if (request.headers.get("authorization") !== `Bearer ${cronSecret}`) return new NextResponse("Unauthorized", { status: 401 });

  const outcome = await runCronJob("morning-report", "schedule", () => runMorningReport());
  return NextResponse.json(outcome.result);
}
