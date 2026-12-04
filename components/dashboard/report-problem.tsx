"use client";
import { useState, useTransition } from "react";
import { Flag } from "lucide-react";
import { reportCallProblemAction } from "@/app/actions/problem-reports";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";

/**
 * "Report a problem" on a call (or on the order that came from it). The
 * owner says what went wrong in their own words; HavnLine gets it with the
 * call's full log, so nobody has to dig up screenshots or call times.
 */
export function ReportProblemButton({ callId, size = "sm" }: { callId: string; size?: "sm" | "default" }) {
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);
  const [pending, startTransition] = useTransition();

  function submit() {
    setError(null);
    startTransition(async () => {
      const result = await reportCallProblemAction(callId, note);
      if (!result.success) {
        setError(result.error || "Couldn't send that.");
        return;
      }
      setSent(true);
      setNote("");
    });
  }

  return (
    <>
      <Button
        size={size}
        variant="ghost"
        data-testid="report-problem"
        onClick={() => {
          setSent(false);
          setError(null);
          setOpen(true);
        }}
      >
        <Flag className="h-3.5 w-3.5" /> Report a problem
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogTitle className="font-display text-[17px] font-semibold text-ink">Report a problem with this call</DialogTitle>
          {sent ? (
            <div data-testid="report-sent">
              <DialogDescription className="mt-2 text-[13.5px] text-text">
                Thanks. HavnLine has been told and can see exactly what happened on this call. We'll look into it.
              </DialogDescription>
              <div className="mt-5 flex justify-end">
                <Button size="sm" variant="outline" onClick={() => setOpen(false)}>
                  Close
                </Button>
              </div>
            </div>
          ) : (
            <>
              <DialogDescription className="mt-1.5 text-[13px] text-text-muted">
                What went wrong? For example: "it charged the wrong price", "it didn't hang up", "the order never printed".
              </DialogDescription>
              <Textarea
                className="mt-3"
                rows={4}
                maxLength={1000}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="What happened"
                data-testid="report-note"
              />
              {error && <p className="mt-2 text-[12.5px] text-danger">{error}</p>}
              <div className="mt-4 flex justify-end gap-2">
                <Button size="sm" variant="ghost" onClick={() => setOpen(false)}>
                  Cancel
                </Button>
                <Button size="sm" variant="brand" onClick={submit} disabled={pending || note.trim().length < 3} data-testid="report-send">
                  {pending ? "Sending…" : "Send to HavnLine"}
                </Button>
              </div>
            </>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
