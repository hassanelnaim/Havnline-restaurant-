"use client";

import { useEffect, useRef, useState } from "react";
import { TURNSTILE_SITE_KEY } from "@/lib/security/captcha";

declare global {
  interface Window {
    turnstile?: {
      render: (el: HTMLElement, opts: Record<string, unknown>) => string;
      reset: (id?: string) => void;
      remove: (id: string) => void;
    };
  }
}

const SCRIPT_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
let scriptPromise: Promise<void> | null = null;

function loadScript(): Promise<void> {
  if (typeof window === "undefined") return Promise.resolve();
  if (window.turnstile) return Promise.resolve();
  if (scriptPromise) return scriptPromise;
  scriptPromise = new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = SCRIPT_SRC;
    s.async = true;
    s.defer = true;
    s.onload = () => resolve();
    s.onerror = () => {
      scriptPromise = null;
      reject(new Error("Couldn't load the security check."));
    };
    document.head.appendChild(s);
  });
  return scriptPromise;
}

/**
 * Cloudflare's "are you human" check. Most people never see a puzzle: it
 * passes on its own in a second or two. Puts the token in a hidden
 * "captchaToken" field for server-action forms, and hands it to onToken for
 * forms that submit from the browser. Renders nothing when no site key is
 * set. A token works once, so remount it (change its key) after each submit.
 *
 * Pressing the button before the check has finished (easy with a saved
 * password) used to send no token and come back with "Please complete the
 * security check", over and over, with nothing to complete. Now the form
 * holds the press, says it's finishing the check, and sends itself as soon
 * as the token arrives. If Cloudflare wants a click, it says so.
 */
export function Turnstile({ onToken, className }: { onToken?: (token: string) => void; className?: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [token, setToken] = useState("");
  const [failed, setFailed] = useState(false);
  const [needsClick, setNeedsClick] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [slow, setSlow] = useState(false);
  const onTokenRef = useRef(onToken);
  onTokenRef.current = onToken;
  const tokenRef = useRef("");
  const waitingRef = useRef(false);

  useEffect(() => {
    if (!TURNSTILE_SITE_KEY) return;
    let id: string | null = null;
    let cancelled = false;
    let slowTimer: ReturnType<typeof setTimeout> | null = null;
    const form = box.current?.closest("form") || null;
    const set = (t: string) => {
      tokenRef.current = t;
      setToken(t);
      onTokenRef.current?.(t);
      if (t) {
        setNeedsClick(false);
        setSlow(false);
        if (slowTimer) clearTimeout(slowTimer);
        // A press that was waiting for the check goes through now. The short
        // delay lets a form that reads the token from state see it first.
        if (waitingRef.current && form) {
          waitingRef.current = false;
          setWaiting(false);
          setTimeout(() => {
            if (!cancelled && form.isConnected) form.requestSubmit();
          }, 80);
        }
      }
    };
    loadScript()
      .then(() => {
        if (cancelled || !box.current || !window.turnstile) return;
        id = window.turnstile.render(box.current, {
          sitekey: TURNSTILE_SITE_KEY,
          appearance: "interaction-only",
          "refresh-expired": "auto",
          callback: (t: string) => set(t),
          "expired-callback": () => set(""),
          "timeout-callback": () => {
            set("");
            if (id && window.turnstile) window.turnstile.reset(id);
          },
          "before-interactive-callback": () => setNeedsClick(true),
          "after-interactive-callback": () => setNeedsClick(false),
          "error-callback": () => {
            set("");
            setFailed(true);
          },
        });
      })
      .catch(() => setFailed(true));

    const onSubmit = (e: Event) => {
      if (!tokenRef.current) {
        // Not ready yet: hold this press and send it when the check passes.
        e.preventDefault();
        e.stopImmediatePropagation();
        waitingRef.current = true;
        setWaiting(true);
        if (slowTimer) clearTimeout(slowTimer);
        slowTimer = setTimeout(() => {
          if (!cancelled && waitingRef.current) setSlow(true);
        }, 12000);
        return;
      }
      // A token works once. After the form sends it, fetch a fresh one so a
      // second try (wrong password, typo) doesn't send a used token.
      setTimeout(() => {
        if (cancelled || !id || !window.turnstile) return;
        tokenRef.current = "";
        setToken("");
        onTokenRef.current?.("");
        window.turnstile.reset(id);
      }, 0);
    };
    form?.addEventListener("submit", onSubmit, true);
    return () => {
      cancelled = true;
      if (slowTimer) clearTimeout(slowTimer);
      form?.removeEventListener("submit", onSubmit, true);
      if (id && window.turnstile) window.turnstile.remove(id);
    };
  }, []);

  if (!TURNSTILE_SITE_KEY) return null;
  const status = failed
    ? null
    : needsClick
      ? "Tick “Verify you are human” above to continue."
      : slow
        ? "The security check is taking longer than usual. Check your connection, or reload the page."
        : waiting
          ? "Finishing a quick security check… this goes through on its own in a moment."
          : null;
  return (
    <div className={className}>
      <div ref={box} />
      <input type="hidden" name="captchaToken" value={token} />
      {status && (
        <p className="mt-1 text-[12px] text-text-muted" role="status" data-testid="captcha-status">
          {status}
        </p>
      )}
      {failed && (
        <p className="mt-1 text-[12px] text-danger" role="alert">
          The security check couldn&apos;t load. Turn off any ad or script blocker for this site and reload the page.
        </p>
      )}
    </div>
  );
}
