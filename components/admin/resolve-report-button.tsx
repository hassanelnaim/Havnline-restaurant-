"use client";
import { useTransition } from "react";
import { useRouter } from "next/navigation";
import { resolveProblemReportAction } from "@/app/actions/problem-reports";

export function ResolveReportButton({ businessId, reportId }: { businessId: string; reportId: string }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  return (
    <button
      type="button"
      disabled={pending}
      onClick={() =>
        startTransition(async () => {
          await resolveProblemReportAction(businessId, reportId);
          router.refresh();
        })
      }
      className="inline-flex h-7 items-center rounded-md border border-border bg-card px-2.5 text-[12px] font-medium text-text hover:bg-paper disabled:opacity-50"
    >
      {pending ? "Saving…" : "Mark handled"}
    </button>
  );
}
