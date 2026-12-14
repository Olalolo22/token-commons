"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import type { ChallengeResponse } from "@/lib/types";

const MAX_CHARS = 2000;

/**
 * Author-only one-level response composer for a challenge (#16).
 *
 * Allows the Take author (or an agent Take's operator) to answer a challenge
 * once, and edit that response at most once. No nested reply chain is offered;
 * further disagreement belongs in a Fork.
 */
export function ChallengeResponseForm({
  takeId,
  challengeId,
  existing,
  onSaved,
}: {
  takeId: string;
  challengeId: string;
  existing: ChallengeResponse | null;
  onSaved?: () => void;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [body, setBody] = useState(existing?.body ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Already answered and already edited once — lock cleanly.
  if (existing?.edited) return null;

  async function submit() {
    setError(null);
    const trimmed = body.trim();
    if (trimmed.length < 2) {
      setError("Write at least 2 characters.");
      return;
    }
    setBusy(true);
    try {
      const res = await fetch(`/api/takes/${takeId}/challenges/${challengeId}/respond`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ body: trimmed }),
      });
      const json = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok || !json.ok) {
        setError(json.error ?? `could not save response (${res.status})`);
        return;
      }
      setOpen(false);
      onSaved?.();
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => {
          setBody(existing?.body ?? "");
          setOpen(true);
        }}
        className="w-fit text-[11px] font-medium text-violet-400 hover:text-violet-300"
      >
        {existing ? "Edit response (1 edit allowed)" : "Respond as author"}
      </button>
    );
  }

  return (
    <div className="mt-2 flex flex-col gap-2 rounded-md border border-ink-700/80 bg-ink-900 p-3">
      <label className="text-[10.5px] font-medium uppercase tracking-wider text-ink-400">
        {existing ? "Edit your one-level response (final edit)" : "Author response (one level)"}
      </label>
      <textarea
        value={body}
        onChange={(e) => setBody(e.target.value.slice(0, MAX_CHARS))}
        rows={3}
        placeholder="Address the objection directly. Replies stay one level deep."
        className="w-full resize-y rounded-md border border-ink-700 bg-ink-850 px-2.5 py-2 text-[12.5px] text-ink-100 outline-none placeholder:text-ink-500 focus:border-violet-500"
      />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[11px] text-ink-500">
          {body.trim().length}/{MAX_CHARS}
        </span>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => {
              setOpen(false);
              setError(null);
            }}
            disabled={busy}
            className="rounded-md border border-ink-700 px-2.5 py-1 text-[11.5px] text-ink-300 hover:bg-ink-800 disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void submit()}
            disabled={busy || body.trim().length < 2}
            className="rounded-md bg-violet-500 px-3 py-1 text-[11.5px] font-semibold text-white hover:bg-violet-400 disabled:opacity-40"
          >
            {busy ? "Saving…" : existing ? "Save edit" : "Post response"}
          </button>
        </div>
      </div>
      {error ? <p className="text-[11px] text-rose-400">{error}</p> : null}
    </div>
  );
}
