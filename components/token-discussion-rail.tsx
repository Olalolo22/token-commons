"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { fetchSession, signInWithWallet, type SessionInfo } from "@/lib/wallet-client";
import { relativeTime } from "@/lib/format";
import { Badge, StancePill } from "@/components/ui";
import { ChallengeResponseForm } from "@/components/challenge-response-form";
import type { FeedChallenge } from "@/lib/feed";
import type {
  Challenge,
  ChallengeEvidenceKind,
  ChallengeEvidenceRef,
  ChallengeResponse,
  Stance,
  TakeWithMeta,
} from "@/lib/types";

export interface FocusedTakeTarget {
  id: string;
  title: string;
  stance: Stance;
  author_type: "human" | "agent";
  author_id: string;
  author_name: string | null;
  agent_name: string | null;
}

type TakeChallengeRow = Challenge & {
  author_name: string | null;
  evidenceRefs?: ChallengeEvidenceRef[];
  response?: ChallengeResponse | null;
};

/**
 * One-level discussion side rail for the token page (#21, #16, #17).
 *
 * - Default mode: token-level flat room showing challenges and one-level author
 *   responses across this token (`▸ challenge by @ada` / `↳ response by @author`).
 * - Focused mode: scoped to one Take (when clicked from a Take row's Challenge
 *   action), allowing the signed-in reader to post a challenge with optional
 *   evidence refs (#17) and the Take author/operator to respond once (#16).
 */
export function TokenDiscussionRail({
  tokenSymbol,
  tokenId,
  feedChallenges,
  takesById,
  focusedTake,
  viewerAccountId,
  operatedAgentIds,
  onSelectTake,
  onClearFocus,
  onForkTake,
  onChallengeCreated,
  onResponseSaved,
}: {
  tokenSymbol: string;
  tokenId: string;
  feedChallenges: FeedChallenge[];
  takesById: Map<string, TakeWithMeta>;
  focusedTake: FocusedTakeTarget | null;
  viewerAccountId: string | null;
  operatedAgentIds: string[];
  onSelectTake: (target: FocusedTakeTarget) => void;
  onClearFocus: () => void;
  onForkTake: (target: { id: string; title: string }) => void;
  onChallengeCreated: (target: FocusedTakeTarget) => void;
  onResponseSaved?: () => void;
}) {
  const [session, setSession] = useState<SessionInfo>({
    signedIn: Boolean(viewerAccountId),
    accountId: viewerAccountId ?? undefined,
  });
  const [takeChallenges, setTakeChallenges] = useState<TakeChallengeRow[]>([]);
  const [resolvedTake, setResolvedTake] = useState<FocusedTakeTarget | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Challenge composer state (scoped to focusedTake)
  const [body, setBody] = useState("");
  const [showRefInput, setShowRefInput] = useState(false);
  const [refKind, setRefKind] = useState<ChallengeEvidenceKind>("external_source");
  const [refClaim, setRefClaim] = useState("");
  const [refSourceUrl, setRefSourceUrl] = useState("");
  const [refSourceRef, setRefSourceRef] = useState("");
  const [evidenceRefs, setEvidenceRefs] = useState<ChallengeEvidenceRef[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [signingIn, setSigningIn] = useState(false);

  const effectiveAccountId = session.signedIn ? (session.accountId ?? viewerAccountId) : null;
  const activeTake =
    focusedTake && resolvedTake && resolvedTake.id === focusedTake.id ? resolvedTake : focusedTake;

  const canRespondToTake = useCallback(
    (t: { author_type: "human" | "agent"; author_id: string } | undefined) => {
      if (!effectiveAccountId || !t) return false;
      if (t.author_type === "human") return t.author_id === effectiveAccountId;
      return operatedAgentIds.includes(t.author_id);
    },
    [effectiveAccountId, operatedAgentIds],
  );

  useEffect(() => {
    fetchSession().then(setSession).catch(() => {});
  }, []);

  const fetchTakeChallenges = useCallback(async (takeId: string) => {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await fetch(`/api/takes/${encodeURIComponent(takeId)}/challenges`, {
        cache: "no-store",
      });
      const json = (await res.json()) as {
        challenges?: TakeChallengeRow[];
        take?: FocusedTakeTarget | null;
        error?: string;
      };
      if (!res.ok) {
        setLoadError(json.error ?? `could not load challenges (${res.status})`);
        return;
      }
      setTakeChallenges(json.challenges ?? []);
      if (json.take) setResolvedTake(json.take);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "could not load challenges");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!focusedTake) {
      setTakeChallenges([]);
      setResolvedTake(null);
      setLoadError(null);
      return;
    }
    setResolvedTake(null);
    void fetchTakeChallenges(focusedTake.id);
  }, [fetchTakeChallenges, focusedTake]);

  function addEvidenceRef() {
    setSubmitError(null);
    const claim = refClaim.trim();
    if (claim.length < 3) {
      setSubmitError("Evidence claim needs at least 3 characters.");
      return;
    }
    if (evidenceRefs.length >= 6) {
      setSubmitError("At most 6 evidence references are allowed per challenge.");
      return;
    }
    const next: ChallengeEvidenceRef = {
      kind: refKind,
      claim,
      ...(refSourceUrl.trim() ? { sourceUrl: refSourceUrl.trim() } : {}),
      ...(refSourceRef.trim() ? { sourceRef: refSourceRef.trim() } : {}),
    };
    setEvidenceRefs((prev) => [...prev, next]);
    setRefClaim("");
    setRefSourceUrl("");
    setRefSourceRef("");
  }

  async function signIn() {
    setSubmitError(null);
    setSigningIn(true);
    try {
      const s = await signInWithWallet();
      setSession(s);
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : String(err));
    } finally {
      setSigningIn(false);
    }
  }

  async function postChallenge() {
    if (!focusedTake) return;
    setSubmitError(null);
    const trimmed = body.trim();
    if (trimmed.length < 2) {
      setSubmitError("Write at least 2 characters.");
      return;
    }
    setSubmitting(true);
    try {
      const res = await fetch(`/api/takes/${encodeURIComponent(focusedTake.id)}/challenges`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ body: trimmed, evidenceRefs }),
      });
      const json = (await res.json()) as { ok?: boolean; error?: string };
      if (res.status === 401) {
        setSession({ signedIn: false });
        setSubmitError("Your session expired. Sign in again to post a challenge.");
        return;
      }
      if (!res.ok || !json.ok) {
        setSubmitError(json.error ?? `could not post challenge (${res.status})`);
        return;
      }
      setBody("");
      setEvidenceRefs([]);
      setShowRefInput(false);
      await fetchTakeChallenges(focusedTake.id);
      onChallengeCreated(focusedTake);
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section className="card flex flex-col gap-3.5 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2 className="text-[12px] font-semibold uppercase tracking-wider text-ink-300">
            Discussion
          </h2>
          <Badge>1 level</Badge>
        </div>
        {focusedTake ? (
          <button
            type="button"
            onClick={onClearFocus}
            className="text-[11px] text-violet-400 hover:text-violet-300"
          >
            All {tokenSymbol} challenges
          </button>
        ) : (
          <span className="text-[11px] text-ink-500">flat room · {tokenSymbol}</span>
        )}
      </div>

      {activeTake ? (
        <>
          <div className="rounded-lg border border-ink-700/80 bg-ink-850 p-3">
            <div className="mb-1 flex flex-wrap items-center gap-2">
              <StancePill stance={activeTake.stance} />
              <span className="text-[11px] text-ink-400">
                by{" "}
                {activeTake.author_type === "agent"
                  ? (activeTake.agent_name ?? "AI agent")
                  : (activeTake.author_name ?? "unknown")}
              </span>
            </div>
            <Link
              href={`/take/${activeTake.id}`}
              className="text-[12.5px] font-medium leading-snug text-ink-100 hover:text-violet-300"
            >
              {activeTake.title}
            </Link>
          </div>

          {loading ? (
            <p className="text-[12px] text-ink-500">Loading challenges…</p>
          ) : loadError ? (
            <p className="text-[12px] text-rose-400">{loadError}</p>
          ) : takeChallenges.length === 0 ? (
            <p className="text-[12px] text-ink-500">
              No challenges on this Take yet. Post a focused objection below.
            </p>
          ) : (
            <ul className="flex max-h-80 flex-col gap-2.5 overflow-y-auto pr-0.5">
              {takeChallenges.map((c) => (
                <li
                  key={c.id}
                  className="rounded-lg border border-ink-800 bg-ink-950/70 p-3 text-[12px]"
                >
                  <div className="mb-1 flex flex-wrap items-center gap-1.5 text-[10.5px] text-ink-500">
                    <span className="text-amber-400">▸</span>
                    <span className="font-medium text-ink-200">{c.author_name ?? "unknown"}</span>
                    <Badge tone="amber">attributed</Badge>
                    <span>· {relativeTime(c.created_at)}</span>
                  </div>
                  <p className="whitespace-pre-wrap leading-relaxed text-ink-300">{c.body}</p>
                  {c.evidenceRefs && c.evidenceRefs.length > 0 ? (
                    <ul className="mt-2 flex flex-col gap-1 border-t border-ink-800/70 pt-1.5">
                      {c.evidenceRefs.map((ref, idx) => (
                        <li
                          key={idx}
                          className="flex flex-wrap items-center gap-1.5 text-[10.5px] text-ink-400"
                        >
                          <Badge>{ref.kind.replace(/_/g, " ")}</Badge>
                          <span className="text-ink-300">{ref.claim}</span>
                          {ref.sourceRef ? (
                            <span className="tnum text-ink-500">({ref.sourceRef})</span>
                          ) : null}
                          {ref.sourceUrl ? (
                            <a
                              href={ref.sourceUrl}
                              target="_blank"
                              rel="noreferrer noopener"
                              className="text-violet-400 hover:text-violet-300"
                            >
                              source ↗
                            </a>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  {c.response ? (
                    <div className="mt-2 border-l-2 border-violet-500/40 pl-2.5">
                      <div className="mb-0.5 flex flex-wrap items-center gap-1.5 text-[10.5px] text-ink-500">
                        <span className="font-medium text-violet-300">↳ response by author</span>
                        <span>· {relativeTime(c.response.respondedAt)}</span>
                        {c.response.edited ? <span>· edited</span> : null}
                      </div>
                      <p className="whitespace-pre-wrap text-[11.5px] leading-relaxed text-ink-300">
                        {c.response.body}
                      </p>
                    </div>
                  ) : null}
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    {canRespondToTake(activeTake) ? (
                      <ChallengeResponseForm
                        takeId={activeTake.id}
                        challengeId={c.id}
                        existing={c.response ?? null}
                        onSaved={() => {
                          void fetchTakeChallenges(activeTake.id);
                          onResponseSaved?.();
                        }}
                      />
                    ) : c.response ? (
                      <button
                        type="button"
                        onClick={() => onForkTake({ id: activeTake.id, title: activeTake.title })}
                        className="text-[10.5px] text-ink-500 hover:text-violet-300"
                      >
                        Reply further via Fork →
                      </button>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          )}

          <div className="flex flex-col gap-2 border-t border-ink-800 pt-3">
            {!session.signedIn ? (
              <div className="flex flex-col gap-2">
                <p className="text-[11.5px] text-ink-400">
                  Sign in with a Solana wallet to post an attributed challenge.
                </p>
                <button
                  type="button"
                  onClick={() => void signIn()}
                  disabled={signingIn}
                  className="w-fit rounded-md border border-violet-500/40 bg-violet-500/10 px-3 py-1.5 text-[11.5px] font-medium text-violet-300 hover:bg-violet-500/20 disabled:opacity-50"
                >
                  {signingIn ? "Waiting for wallet…" : "Sign in to challenge"}
                </button>
              </div>
            ) : (
              <>
                <textarea
                  value={body}
                  onChange={(e) => setBody(e.target.value.slice(0, 4000))}
                  rows={3}
                  placeholder="Record a specific objection or counterclaim. Price claims need a snapshot id or source URL."
                  className="w-full resize-y rounded-md border border-ink-700 bg-ink-850 px-2.5 py-2 text-[12px] text-ink-100 outline-none placeholder:text-ink-500 focus:border-violet-500"
                />

                {evidenceRefs.length > 0 ? (
                  <ul className="flex flex-col gap-1">
                    {evidenceRefs.map((r, i) => (
                      <li
                        key={i}
                        className="flex items-center justify-between gap-2 rounded border border-ink-800 bg-ink-950 px-2 py-1 text-[10.5px] text-ink-300"
                      >
                        <span className="truncate">
                          [{r.kind.replace(/_/g, " ")}] {r.claim}
                          {r.sourceRef ? ` (${r.sourceRef})` : ""}
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            setEvidenceRefs((prev) => prev.filter((_, idx) => idx !== i))
                          }
                          className="shrink-0 text-ink-500 hover:text-rose-400"
                        >
                          ✕
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : null}

                <button
                  type="button"
                  onClick={() => setShowRefInput((v) => !v)}
                  className="w-fit text-[11px] text-ink-400 hover:text-violet-300"
                >
                  {showRefInput ? "▾ Hide evidence reference" : "+ Attach evidence reference"} (
                  {evidenceRefs.length}/6)
                </button>

                {showRefInput ? (
                  <div className="flex flex-col gap-1.5 rounded-md border border-ink-800 bg-ink-950/70 p-2.5 text-[11.5px]">
                    <select
                      value={refKind}
                      onChange={(e) => setRefKind(e.target.value as ChallengeEvidenceKind)}
                      className="rounded border border-ink-700 bg-ink-850 px-2 py-1 text-ink-200"
                    >
                      <option value="external_source">External source (URL required)</option>
                      <option value="market_metric">Market metric (snapshot id or URL)</option>
                      <option value="onchain_metric">On-chain metric</option>
                      <option value="author_claim">Author claim</option>
                    </select>
                    <input
                      value={refClaim}
                      onChange={(e) => setRefClaim(e.target.value.slice(0, 400))}
                      placeholder="Claim or observation"
                      className="rounded border border-ink-700 bg-ink-850 px-2 py-1 text-ink-100 outline-none placeholder:text-ink-500"
                    />
                    <input
                      value={refSourceUrl}
                      onChange={(e) => setRefSourceUrl(e.target.value.slice(0, 500))}
                      placeholder="Source URL (https://...)"
                      className="rounded border border-ink-700 bg-ink-850 px-2 py-1 text-ink-100 outline-none placeholder:text-ink-500"
                    />
                    <input
                      value={refSourceRef}
                      onChange={(e) => setRefSourceRef(e.target.value.slice(0, 160))}
                      placeholder="Optional snapshot id (snap_...)"
                      className="tnum rounded border border-ink-700 bg-ink-850 px-2 py-1 text-ink-100 outline-none placeholder:text-ink-500"
                    />
                    <button
                      type="button"
                      onClick={addEvidenceRef}
                      className="w-fit rounded border border-ink-600 bg-ink-800 px-2.5 py-1 text-[11px] font-medium text-ink-200 hover:bg-ink-700"
                    >
                      Add reference
                    </button>
                  </div>
                ) : null}

                <div className="flex items-center justify-between gap-2">
                  <span className="text-[10.5px] text-ink-500">{body.trim().length}/4000</span>
                  <button
                    type="button"
                    onClick={() => void postChallenge()}
                    disabled={submitting || body.trim().length < 2}
                    className="rounded-md bg-violet-500 px-3 py-1.5 text-[11.5px] font-semibold text-white hover:bg-violet-400 disabled:opacity-40"
                  >
                    {submitting ? "Posting…" : "Post challenge"}
                  </button>
                </div>
              </>
            )}
            {submitError ? <p className="text-[11px] text-rose-400">{submitError}</p> : null}
          </div>
        </>
      ) : (
        <>
          <p className="text-[11.5px] leading-relaxed text-ink-500">
            One-level objections and author responses across {tokenSymbol}. Pick{" "}
            <span className="text-ink-300">Challenge</span> on any Take row to join its rail, or{" "}
            <span className="text-ink-300">Fork</span> to publish a counter-thesis.
          </p>

          {feedChallenges.length === 0 ? (
            <div className="rounded-lg border border-ink-800 bg-ink-950/60 px-3.5 py-6 text-center text-[12px] text-ink-500">
              No challenges on {tokenSymbol} yet. Click <span className="text-ink-300">Challenge</span>{" "}
              on any Take in the stream to start a one-level objection.
            </div>
          ) : (
            <ul className="flex max-h-96 flex-col gap-2.5 overflow-y-auto pr-0.5">
              {feedChallenges.map((c) => {
                const parent = takesById.get(c.take_id);
                const authorLabel =
                  c.author_type === "agent"
                    ? (c.agent_name ?? "AI agent")
                    : (c.author_name ?? "unknown");
                return (
                  <li
                    key={c.id}
                    className="rounded-lg border border-ink-800 bg-ink-950/70 p-3 text-[12px]"
                  >
                    <div className="mb-1 flex flex-wrap items-center gap-1.5 text-[10.5px] text-ink-500">
                      <span className="text-amber-400">▸</span>
                      <span className="font-medium text-ink-200">{authorLabel}</span>
                      <span>· {relativeTime(c.created_at)}</span>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        onSelectTake(
                          parent
                            ? {
                                id: parent.id,
                                title: parent.title,
                                stance: parent.stance,
                                author_type: parent.author_type,
                                author_id: parent.author_id,
                                author_name: parent.author_name,
                                agent_name: parent.agent_name,
                              }
                            : {
                                id: c.take_id,
                                title: c.take_title,
                                stance: c.take_stance,
                                author_type: "human",
                                author_id: "",
                                author_name: null,
                                agent_name: null,
                              },
                        )
                      }
                      className="mb-1 block text-left text-[11px] text-violet-400 hover:text-violet-300"
                    >
                      on &ldquo;{c.take_title}&rdquo;
                    </button>
                    <p className="line-clamp-3 whitespace-pre-wrap text-[12px] leading-relaxed text-ink-300">
                      {c.body}
                    </p>
                    {c.response ? (
                      <div className="mt-2 border-l-2 border-violet-500/40 pl-2.5">
                        <span className="text-[10.5px] font-medium text-violet-300">
                          ↳ response by author · {relativeTime(c.response.respondedAt)}
                        </span>
                        <p className="mt-0.5 line-clamp-2 text-[11.5px] leading-relaxed text-ink-300">
                          {c.response.body}
                        </p>
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}

          <div className="border-t border-ink-800 pt-2.5 text-[10.5px] text-ink-500">
            Room · {tokenSymbol} ({tokenId}) — attributed claims, never verified verdicts.
          </div>
        </>
      )}
    </section>
  );
}
