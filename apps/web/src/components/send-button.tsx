"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { formPost, sendForm } from "@/lib/form-send";

/**
 * The submit control shared by the site's forms. A Google Form prefill target is sent from
 * the page (`sendForm`), so visitors stay on hclubs; if that fails, the prefilled form opens
 * as a fallback. Any other target (a mailto link) stays a plain link.
 *
 * Spam bots: a click that no person made (a script's `click()`, `isTrusted` false) or a filled
 * honeypot field shows "Sent" without sending, and a send never leaves sooner than
 * MIN_FILL_MS after the form appeared (nobody fills it in faster; a bot that does just waits).
 */
const MIN_FILL_MS = 3000;

export function SendButton({
  target,
  label = "Send",
  emailLabel = "Email this",
  track,
  sent,
  onSent,
}: {
  target: string;
  label?: string;
  emailLabel?: string;
  track: string;
  /** What to show once sent; the form keeps the visitor's answers until they move on. */
  sent?: ReactNode;
  onSent?: () => void;
}) {
  const [state, setState] = useState<"idle" | "sending" | "sent" | "failed">("idle");
  const shownAt = useRef(0);
  useEffect(() => {
    shownAt.current = Date.now();
  }, []);
  const trap = useRef<HTMLInputElement>(null);
  if (!formPost(target))
    return (
      <a href={target} data-track={track} className="hc-btn-primary">
        {emailLabel}
      </a>
    );
  if (state === "sent")
    return (
      <div role="status" className="space-y-1 text-sm">
        <p className="font-medium text-stone-900 dark:text-stone-100">Sent. Thank you!</p>
        <p className="text-stone-600 dark:text-stone-400">
          {sent ?? "New details usually show within a day. A person checks anything that changes what a page says."}
        </p>
      </div>
    );
  return (
    <div className="space-y-2">
      {/* Honeypot: off-screen and out of the tab order, so only a form-filling bot types here. */}
      <input
        ref={trap}
        type="text"
        name="hc-extra"
        tabIndex={-1}
        autoComplete="off"
        aria-hidden="true"
        className="absolute -left-[9999px] h-px w-px opacity-0"
      />
      <button
        type="button"
        data-track={track}
        disabled={state === "sending"}
        onClick={async (e) => {
          setState("sending");
          if (!e.isTrusted || trap.current?.value) {
            setState("sent");
            return;
          }
          const wait = shownAt.current + MIN_FILL_MS - Date.now();
          if (wait > 0) await new Promise((r) => setTimeout(r, wait));
          const ok = await sendForm(target);
          setState(ok ? "sent" : "failed");
          if (ok) onSent?.();
        }}
        className="hc-btn-primary disabled:opacity-60"
      >
        {state === "sending" ? "Sending…" : label}
      </button>
      {state === "failed" ? (
        <p role="alert" className="text-sm text-stone-600 dark:text-stone-400">
          That didn&apos;t go through.{" "}
          <a href={target} target="_blank" rel="noopener noreferrer" className="hc-link">
            Send it with the form instead
          </a>{" "}
          (your answers are filled in).
        </p>
      ) : null}
    </div>
  );
}
