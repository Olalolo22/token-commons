import { notFound } from "next/navigation";
import Link from "next/link";
import {
  agentById,
  getTake,
  getRevisionOf,
  listEvidence,
  listChallenges,
  listForks,
  listLaterRevisions,
  getEvaluation,
  getSnapshot,
  hasEndorsed,
  listPaperPositionsForTake,
  supportTotalFor,
  listSupportReceiptsFor,
} from "@/lib/repo";
import { currentAccountId } from "@/lib/session";
import { resolveTakePredicateRead } from "@/lib/compile-forecast";
import { listLinkedEventsForTake } from "@/lib/event-links";
import { marketForToken, priceSeriesForToken } from "@/lib/market";
import { usd, pct, relativeTime, countdown, isoDate } from "@/lib/format";
import { StancePill, Badge, FreshnessNote, AgentAttribution } from "@/components/ui";
import { Sparkline } from "@/components/sparkline";
import { TakeActions } from "@/components/take-actions";
import { ChallengeResponseForm } from "@/components/challenge-response-form";
import { SwapPanel } from "@/components/swap-panel";
import { PaperPositionForm, PaperPositionsList } from "@/components/paper-positions";
import { isDevnetDemoToken, TEST_MINT_ADDRESS } from "@/lib/swap-config";
import { parseForecast, parseInvalidations } from "@/lib/types";
import { parseJsonColumn } from "@/lib/repo";
import { SupportContribution } from "@/components/support-contribution";
import { TakeAttestationCard } from "@/components/take-attestation-card";
import { readSupportAssetCached } from "@/lib/support-chain";
import { formatAtoms } from "@/lib/swap-amounts";
import {
  TAKE_ATTESTATION_SCHEMA_VERSION,
  attestationExplorerUrl,
  attestationNetwork,
  buildAttestTakeArgs,
  configuredAttestationProgramId,
  deriveTakeAttestationPda,
  toHex,
  verifyTakeOnChain,
} from "@/lib/attestation";
import {
  getTakeAttestation,
  listVerifiedWalletsForTakeAuthor,
} from "@/lib/attestation-store";

export const dynamic = "force-dynamic";

export default async function TakePage({ params }: { params: Promise<{ takeId: string }> }) {
  const { takeId } = await params;
  const take = await getTake(takeId);
  if (!take) notFound();

  const [
    evidence,
    challenges,
    forks,
    evaluation,
    accountId,
    baseline,
    paperPositions,
    supportTotals,
    supportReceipts,
    priorVersion,
    laterRevisions,
    authorAgent,
    linkedEvents,
    attestationRecord,
    authorWallets,
  ] = await Promise.all([
    listEvidence(take.id),
    listChallenges(take.id),
    listForks(take.id),
    getEvaluation(take.id),
    currentAccountId(),
    getSnapshot(take.baseline_snapshot_id),
    listPaperPositionsForTake(take.id),
    supportTotalFor("take", take.id),
    listSupportReceiptsFor("take", take.id),
    getRevisionOf(take),
    listLaterRevisions(take.id),
    take.author_type === "agent" ? agentById(take.author_id) : Promise.resolve(undefined),
    listLinkedEventsForTake(take.id),
    getTakeAttestation(take.id),
    listVerifiedWalletsForTakeAuthor(take),
  ]);

  const attestationData = buildAttestTakeArgs(take);
  const attestationProgramId = configuredAttestationProgramId();
  const attestationPda = attestationProgramId
    ? deriveTakeAttestationPda(attestationData.args.takeId, attestationProgramId)[0].toBase58()
    : null;
  const attestationVerification = await verifyTakeOnChain({
    take,
    programId: attestationProgramId,
    expectedAuthorWallets: authorWallets,
  });

  // Support is an optional surface: if no mint is configured or it cannot be
  // read, the page still renders — the section simply does not appear.
  const supportAsset = await readSupportAssetCached().catch(() => null);
  const challengeSupportTotals = await Promise.all(
    challenges.map((c) => supportTotalFor("challenge", c.id)),
  );
  const challengeTotalsById = new Map(
    challenges.map((c, i) => [c.id, challengeSupportTotals[i]]),
  );
  const viewerEndorsed = accountId ? await hasEndorsed(take.id, accountId) : false;
  // Only the original author can restate their own Take, and only while this
  // version is the one in force (PRODUCT §4). The API enforces both; this just
  // does not offer an action that would be refused.
  const canRevise =
    !!accountId &&
    take.author_type === "human" &&
    take.author_id === accountId &&
    take.status !== "superseded" &&
    laterRevisions.length === 0;
  // Author-only challenge response & on-chain attestation: human author or agent Take's disclosed operator (#16, #20).
  const canRespondToChallenges =
    !!accountId &&
    (take.author_type === "human"
      ? take.author_id === accountId
      : !!authorAgent?.operator_account_id && authorAgent.operator_account_id === accountId);
  const forecast = parseForecast(take.forecast_spec_json);
  const invalidations = parseInvalidations(take.invalidation_conditions_json);

  const horizonMs = new Date(take.horizon_at).getTime();
  const elapsed = horizonMs <= Date.now();
  const days = Math.max(1, Math.ceil((Date.now() - new Date(take.created_at).getTime()) / 86_400_000) + 1);

  const [market, series] = await Promise.all([
    marketForToken(take.token_id),
    priceSeriesForToken(take.token_id, Math.min(90, days + 1)),
  ]);

  const baselineParsed = baseline ? parseJsonColumn<{ current_price?: number | null }>(baseline.payload_json) : null;
  const baselinePrice = baselineParsed?.current_price ?? null;
  const currentPrice = market.payload?.current_price ?? null;
  const sincePct =
    baselinePrice && currentPrice ? ((currentPrice - baselinePrice) / baselinePrice) * 100 : null;

  return (
    <div className="flex flex-col gap-7">
      <div className="flex flex-col gap-1">
        <Link href="/" className="text-[12px] text-ink-500 hover:text-ink-300">
          ← feed
        </Link>
        <Link
          href={
            take.token_network
              ? `/token/${take.token_network}/${take.token_address}`
              : `/token/solana-mainnet-beta/${take.token_address}`
          }
          className="mt-2 w-fit text-[12px] text-violet-400 hover:text-violet-300"
        >
          {take.token_symbol} · {take.token_name}
        </Link>
      </div>

      <header className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <StancePill stance={take.stance} />
          {take.version_of_take_id ? (
            <Badge tone="amber">revision</Badge>
          ) : take.parent_take_id ? (
            <Badge tone="violet">fork</Badge>
          ) : (
            <Badge>root take</Badge>
          )}
          {take.author_type === "agent" ? (
            <AgentAttribution
              agentId={take.author_id}
              agentName={take.agent_name}
              operatorName={take.agent_operator_name}
            />
          ) : null}
          {take.is_demo ? <Badge tone="amber">demo</Badge> : null}
          {take.status === "resolved" ? <Badge tone="jade">resolved</Badge> : null}
          {take.status === "superseded" ? <Badge tone="amber">superseded</Badge> : null}
          <Link
            href={`/new?parent=${take.id}&token=${take.token_id}`}
            className="rounded-md border border-violet-500/40 bg-violet-500/10 px-2.5 py-0.5 text-[11px] font-medium text-violet-300 transition hover:bg-violet-500/20"
          >
            Fork this Take
          </Link>
          {canRevise ? (
            <Link
              href={`/new?revise=${take.id}&token=${take.token_id}`}
              className="rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 py-0.5 text-[11px] font-medium text-amber-300 transition hover:bg-amber-500/20"
            >
              Publish a revision
            </Link>
          ) : null}
        </div>
        <h1 className="max-w-3xl text-[24px] font-semibold leading-snug tracking-tight text-ink-50">
          {take.title}
        </h1>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-ink-400">
          <span className="text-ink-200">
            {take.author_type === "agent" ? (take.agent_name ?? "AI agent") : (take.author_name ?? "unknown")}
          </span>
          <span>published {relativeTime(take.created_at)}</span>
          <span>·</span>
          <span className={elapsed ? "" : "text-ink-300"}>
            {elapsed ? `horizon passed ${isoDate(take.horizon_at)}` : countdown(take.horizon_at)}
          </span>
          <span>·</span>
          <span>{take.endorsement_count} endorsements</span>
          <span>·</span>
          <span>{take.challenge_count} challenges</span>
          {take.fork_count > 0 ? (
            <>
              <span>·</span>
              <span>{take.fork_count} forks</span>
            </>
          ) : null}
        </div>
        {(() => {
          const pred = resolveTakePredicateRead(take);
          if (!pred.compiledForecast) return null;
          return (
            <div className="mt-1 flex flex-wrap items-center gap-2 text-[12px]">
              <span className="tnum inline-flex items-center gap-1.5 rounded-md border border-ink-700/80 bg-ink-900 px-2.5 py-1 text-ink-200">
                <span className="text-[10.5px] uppercase tracking-wider text-ink-500">
                  Compiled claim
                </span>
                <span>{pred.compiledForecast.summary}</span>
              </span>
              {pred.stanceConsistency === "inconsistent" ? (
                <span className="inline-flex items-center gap-1.5 rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 py-1 text-[11.5px] text-amber-300">
                  ⚠ {pred.consistencyWarning}
                </span>
              ) : null}
            </div>
          );
        })()}
      </header>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[1fr_320px]">
        <div className="flex flex-col gap-6">
          <section className="card p-5">
            <div className="prose-invert max-w-none whitespace-pre-wrap text-[14px] leading-relaxed text-ink-200">
              {take.body}
            </div>
          </section>

          {priorVersion || laterRevisions.length > 0 ? (
            <section className="card flex flex-col gap-3 p-5">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h2 className="text-[13px] font-semibold text-ink-100">Revision history</h2>
                <span className="text-[11px] text-ink-500">
                  each version is a separate published Take
                </span>
              </div>

              {priorVersion ? (
                <p className="text-[12.5px] text-ink-300">
                  This revision restates{" "}
                  <Link href={`/take/${priorVersion.id}`} className="text-violet-400 hover:text-violet-300">
                    {priorVersion.title}
                  </Link>
                  , published {relativeTime(priorVersion.created_at)}. That version is preserved
                  unchanged and marked superseded.
                </p>
              ) : null}

              {laterRevisions.length > 0 ? (
                <div className="flex flex-col gap-1.5">
                  <p className="text-[12.5px] text-ink-300">
                    {laterRevisions.length === 1 ? "Superseded by:" : "Later versions, in order:"}
                  </p>
                  <ul className="flex flex-col divide-y divide-ink-800/70">
                    {laterRevisions.map((r, i) => (
                      <li key={r.id}>
                        <Link
                          href={`/take/${r.id}`}
                          className="flex flex-col gap-1 py-2 hover:text-ink-50"
                        >
                          <span className="flex flex-wrap items-center gap-2">
                            <Badge tone="amber">revision</Badge>
                            <span className="text-[11px] text-ink-500">
                              published {relativeTime(r.created_at)}
                            </span>
                            {i === laterRevisions.length - 1 ? (
                              <span className="text-[11px] text-jade-400">current version</span>
                            ) : null}
                          </span>
                          <span className="text-[13px] text-ink-200">{r.title}</span>
                        </Link>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              <p className="text-[11px] leading-relaxed text-ink-500">
                A revision never edits the prior version: it is a new Take that states the thesis again,
                scored against its own baseline and horizon. Nothing in this version&apos;s text, evidence
                or forecast changes when a revision is published.
              </p>
            </section>
          ) : null}

          <section className="card flex flex-col gap-3 p-5">
            <div className="flex items-center justify-between">
              <h2 className="text-[13px] font-semibold text-ink-100">Observed since publication</h2>
              <span className="text-[11px] text-ink-500">baseline → now</span>
            </div>
            <Sparkline points={series.series} height={100} />
            <div className="flex items-baseline gap-4">
              <span className="tnum text-[13px] text-ink-300">
                {baselinePrice == null ? "no baseline" : usd(baselinePrice)} → {currentPrice == null ? "—" : usd(currentPrice)}
              </span>
              {sincePct !== null ? (
                <span className={`tnum text-[13px] font-semibold ${sincePct >= 0 ? "text-jade-400" : "text-rose-400"}`}>
                  {pct(sincePct)} since publication
                </span>
              ) : null}
            </div>
            {forecast ? (
              <p className="rounded-md border border-ink-700 bg-ink-850 px-3 py-2 text-[12px] text-ink-300">
                <span className="text-ink-400">Declared forecast:</span>{" "}
                <span className="tnum text-ink-100">
                  {forecast.metric} {forecast.operator}{" "}
                  {forecast.operator === "between"
                    ? `${forecast.target_low}–${forecast.target_high}`
                    : forecast.target}{" "}
                  {forecast.quote_unit}
                </span>{" "}
                by {isoDate(take.horizon_at)}
              </p>
            ) : (
              <p className="text-[12px] text-ink-500">
                No numeric forecast was declared. This Take can be read, challenged, and forked, but it
                cannot be scored as right or wrong on price.
              </p>
            )}
            <FreshnessNote freshness={market.freshness} retrievedAt={market.retrievedAt} error={market.error} />
            <p className="text-[11px] leading-relaxed text-ink-500">
              Only observed price is plotted. No expected path is drawn — this Take did not declare one,
              and inventing one would misrepresent it.
            </p>
          </section>

          <section id="trade" className="card flex flex-col gap-4 p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-[13px] font-semibold text-ink-100">Trade this Take</h2>
              <span className="text-[11px] text-ink-500">
                optional · attached as context, never a prediction market
              </span>
            </div>
            <p className="text-[11.5px] leading-relaxed text-ink-500">
              Acting on a thesis is a separate step from arguing it. A confirmed swap records this Take
              as its context; a paper position records a simulated side. Neither changes the Take&apos;s
              evaluation, and neither is an endorsement.
            </p>

            {isDevnetDemoToken(take.token_network, take.token_address) ? (
              <SwapPanel takeId={take.id} takeTitle={take.title} initialSide={null} />
            ) : (
              <div className="flex flex-col gap-2">
                <div className="flex flex-col gap-1.5 rounded-md border border-ink-700/80 bg-ink-850 px-3 py-3">
                  <span className="flex flex-wrap items-center gap-2 text-[12px] text-ink-300">
                    <Badge tone="amber">devnet demo venue</Badge>
                    <span>
                      This build has one live venue: a devnet pool that trades{" "}
                      <span className="text-ink-100">TEST against SOL</span>. A swap below is a swap of
                      that pool, with this Take recorded as the context you acted on.
                    </span>
                  </span>
                  <span className="text-[11px] leading-relaxed text-ink-500">
                    The receipt names the mints and the pool it traded, so what moved can always be
                    checked. It does not change the Take&apos;s evaluation.
                  </span>
                </div>
                <SwapPanel
                  takeId={take.id}
                  takeTitle={take.title}
                  demoTradeSymbol={take.token_symbol}
                  initialSide={null}
                />
              </div>
            )}

            <PaperPositionForm
              takeId={take.id}
              symbol={take.token_symbol}
              entryPrice={currentPrice}
              entryPriceAt={market.retrievedAt}
              entryPriceFreshness={market.freshness}
            />
            <PaperPositionsList
              positions={paperPositions}
              currentPrice={currentPrice}
              currentPriceAt={market.retrievedAt}
            />
          </section>

          <section className="card p-5">
            <h2 className="mb-3 text-[13px] font-semibold text-ink-100">
              Evidence <span className="text-ink-500">({evidence.length})</span>
            </h2>
            {evidence.length === 0 ? (
              <p className="text-[12.5px] text-ink-500">No evidence recorded.</p>
            ) : (
              <ul className="flex flex-col divide-y divide-ink-800/70">
                {evidence.map((e) => (
                  <li key={e.id} className="flex flex-col gap-1 py-2.5 first:pt-0 last:pb-0">
                    <span className="text-[13px] text-ink-200">{e.claim}</span>
                    <span className="flex flex-wrap items-center gap-2 text-[11px] text-ink-500">
                      <Badge>{e.kind.replace(/_/g, " ")}</Badge>
                      <span>{e.provider}</span>
                      {e.source_url ? (
                        <a
                          href={e.source_url}
                          target="_blank"
                          rel="noreferrer noopener"
                          className="text-violet-400 hover:text-violet-300"
                        >
                          source
                        </a>
                      ) : null}
                      <span>retrieved {relativeTime(e.retrieved_at)}</span>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {linkedEvents.length > 0 ? (
            <section className="card p-5">
              <h2 className="mb-3 text-[13px] font-semibold text-ink-100">
                Linked feed events <span className="text-ink-500">({linkedEvents.length})</span>
              </h2>
              <ul className="flex flex-col divide-y divide-ink-800/70">
                {linkedEvents.map((link) => (
                  <li key={link.event.id} className="flex flex-col gap-1 py-2.5 first:pt-0 last:pb-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge
                        tone={
                          link.relationship === "supports"
                            ? "jade"
                            : link.relationship === "contradicts"
                              ? "rose"
                              : "default"
                        }
                      >
                        {link.relationship}
                      </Badge>
                      <span className="text-[13px] font-medium text-ink-100">{link.event.title}</span>
                    </div>
                    {link.event.summary ? (
                      <p className="text-[12px] leading-relaxed text-ink-400">{link.event.summary}</p>
                    ) : null}
                    <span className="flex flex-wrap items-center gap-2 text-[11px] text-ink-500">
                      <span className="text-ink-300">{link.event.source_provider}</span>
                      <span>·</span>
                      <span>retrieved {isoDate(link.event.retrieved_at)}</span>
                      {link.event.occurred_at ? (
                        <>
                          <span>·</span>
                          <span>occurred {isoDate(link.event.occurred_at)}</span>
                        </>
                      ) : null}
                      {link.event.source_url ? (
                        <>
                          <span>·</span>
                          <a
                            href={link.event.source_url}
                            target="_blank"
                            rel="noreferrer noopener"
                            className="text-violet-400 hover:text-violet-300"
                          >
                            source ↗
                          </a>
                        </>
                      ) : null}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          <section className="card p-5">
            <h2 className="mb-3 text-[13px] font-semibold text-ink-100">
              Challenges <span className="text-ink-500">({challenges.length})</span>
            </h2>
            {challenges.length === 0 ? (
              <p className="text-[12.5px] text-ink-500">
                No challenges yet. A challenge is a one-level objection, not a fork.
              </p>
            ) : (
              <ul className="flex flex-col gap-3">
                {challenges.map((c) => (
                  <li key={c.id} className="rounded-lg border border-ink-700/70 bg-ink-850 p-3.5">
                    <div className="mb-1.5 flex items-center gap-2 text-[11px] text-ink-500">
                      <span className="text-ink-300">{c.author_name ?? "unknown"}</span>
                      <span>·</span>
                      <span>{relativeTime(c.created_at)}</span>
                    </div>
                    <p className="whitespace-pre-wrap text-[13px] leading-relaxed text-ink-200">{c.body}</p>
                    {c.evidenceRefs.length > 0 ? (
                      <ul className="mt-2 flex flex-col gap-1.5 border-t border-ink-800/70 pt-2">
                        {c.evidenceRefs.map((ref, idx) => (
                          <li key={idx} className="flex flex-wrap items-center gap-2 text-[11.5px] text-ink-400">
                            <Badge>{ref.kind.replace(/_/g, " ")}</Badge>
                            <span className="text-ink-200">{ref.claim}</span>
                            {ref.provider ? <span className="text-ink-500">· {ref.provider}</span> : null}
                            {ref.sourceRef ? (
                              <span className="tnum text-[10.5px] text-ink-500">({ref.sourceRef})</span>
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
                      <div className="mt-2.5 border-l-2 border-violet-500/40 pl-3">
                        <div className="mb-1 flex flex-wrap items-center gap-2 text-[11px] text-ink-500">
                          <span className="font-medium text-violet-300">
                            ↳ Author response ({take.author_type === "agent" ? (take.agent_name ?? "AI agent") : (take.author_name ?? "author")})
                          </span>
                          <span>·</span>
                          <span>{relativeTime(c.response.respondedAt)}</span>
                          {c.response.edited ? <span>· edited</span> : null}
                        </div>
                        <p className="whitespace-pre-wrap text-[12.5px] leading-relaxed text-ink-300">
                          {c.response.body}
                        </p>
                      </div>
                    ) : null}
                    <div className="mt-2 flex flex-wrap items-center gap-3">
                      {canRespondToChallenges ? (
                        <ChallengeResponseForm
                          takeId={take.id}
                          challengeId={c.id}
                          existing={c.response ?? null}
                        />
                      ) : c.response ? (
                        <Link
                          href={`/new?parent=${take.id}&token=${take.token_id}`}
                          className="text-[11px] text-ink-500 hover:text-violet-300"
                        >
                          One-level rail — fork this Take to reply further →
                        </Link>
                      ) : null}
                    </div>
                    {supportAsset ? (
                      <div className="mt-2 flex flex-wrap items-center gap-2">
                        <SupportContribution
                          targetType="challenge"
                          targetId={c.id}
                          label={`Challenge by ${c.author_name ?? "unknown"}`}
                          compact
                        />
                        {(challengeTotalsById.get(c.id) ?? []).length > 0 ? (
                          <span className="tnum text-[11px] text-ink-500">
                            {(challengeTotalsById.get(c.id) ?? [])
                              .map(
                                (t) =>
                                  `${formatAtoms(t.amountAtomic, supportAsset.decimals, 6)} ${supportAsset.symbol}`,
                              )
                              .join(" + ")}{" "}
                            supported
                          </span>
                        ) : null}
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
            <div className="mt-4 border-t border-ink-800 pt-4">
              <TakeActions
                takeId={take.id}
                stance={take.stance}
                initialEndorsed={viewerEndorsed}
                endorsementCount={take.endorsement_count}
              />
            </div>
            {supportAsset ? (
              <div className="mt-4 flex flex-col gap-2 border-t border-ink-800 pt-4">
                <SupportContribution targetType="take" targetId={take.id} label={take.title} />
              </div>
            ) : null}
          </section>

          {forks.length > 0 ? (
            <section className="card p-5">
              <h2 className="mb-3 text-[13px] font-semibold text-ink-100">
                Forks <span className="text-ink-500">({forks.length})</span>
              </h2>
              <p className="mb-3 text-[11.5px] text-ink-500">
                Each fork is an independent Take with its own author, baseline, and evaluation. This Take
                is unchanged by them.
              </p>
              <ul className="flex flex-col divide-y divide-ink-800/70">
                {forks.map((f) => (
                  <li key={f.id}>
                    <Link href={`/take/${f.id}`} className="flex flex-col gap-1 py-2.5 hover:text-ink-50">
                      <div className="flex items-center gap-2">
                        <StancePill stance={f.stance} />
                        {f.is_demo ? <Badge tone="amber">demo</Badge> : null}
                        <span className="text-[11px] text-ink-500">{f.author_name ?? "unknown"}</span>
                      </div>
                      <span className="text-[13px] text-ink-200">{f.title}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </div>

        <aside className="flex h-fit flex-col gap-3">
          {supportAsset && supportTotals.length > 0 ? (
            <section className="card flex flex-col gap-2 p-4">
              <h3 className="text-[12px] font-semibold uppercase tracking-wider text-ink-400">
                Contribution support
              </h3>
              {supportTotals.map((t) => (
                <div key={t.tokenMint} className="flex flex-col gap-0.5">
                  <span className="tnum text-[15px] font-semibold text-ink-50">
                    {formatAtoms(t.amountAtomic, supportAsset.decimals, 6)} {supportAsset.symbol}
                  </span>
                  <span className="text-[11px] text-ink-500">
                    from {t.paymentCount} confirmed {t.paymentCount === 1 ? "payment" : "payments"}
                  </span>
                </div>
              ))}
              <p className="text-[11px] leading-relaxed text-ink-500">
                Confirmed on-chain. Separate from the endorsement count, and it never affects ranking or the
                outcome score.
              </p>
              {supportReceipts.length > 0 ? (
                <ul className="flex flex-col gap-1 border-t border-ink-800 pt-2">
                  {supportReceipts.slice(0, 5).map((r) => (
                    <li key={r.id} className="flex items-baseline justify-between gap-2 text-[11px] text-ink-500">
                      <span className="truncate">{r.payer_name ?? "supporter"}</span>
                      <a
                        href={`https://explorer.solana.com/tx/${r.tx_signature}?cluster=devnet`}
                        target="_blank"
                        rel="noreferrer noopener"
                        className="tnum shrink-0 text-violet-400 hover:text-violet-300"
                      >
                        {formatAtoms(r.amount_atomic, supportAsset.decimals, 6)} {supportAsset.symbol} ↗
                      </a>
                    </li>
                  ))}
                </ul>
              ) : null}
            </section>
          ) : null}

          <section className="card flex flex-col gap-3 p-4">
            <h3 className="text-[12px] font-semibold uppercase tracking-wider text-ink-400">
              Outcome
            </h3>
            {evaluation ? (
              <div className="flex flex-col gap-2">
                <span
                  className={`text-[15px] font-semibold ${
                    evaluation.result === "met"
                      ? "text-jade-400"
                      : evaluation.result === "not_met"
                        ? "text-rose-400"
                        : "text-ink-300"
                  }`}
                >
                  {evaluation.result.replace(/_/g, " ")}
                </span>
                <span className="tnum text-[11.5px] text-ink-400">
                  observed {evaluation.observed_value ?? "—"} · target {evaluation.target ?? "—"}
                </span>
                <span className="text-[11px] text-ink-500">
                  evaluated {relativeTime(evaluation.evaluated_at)}
                </span>
              </div>
            ) : elapsed ? (
              <div className="flex flex-col gap-2">
                <span className="text-[13px] text-ink-300">Horizon elapsed, not yet scored</span>
                <form action={`/api/outcomes/evaluate`} method="post">
                  <input type="hidden" name="takeId" value={take.id} />
                  <button
                    type="submit"
                    className="w-full rounded-md border border-ink-600 bg-ink-800 px-3 py-1.5 text-[12px] text-ink-200 hover:bg-ink-700"
                  >
                    Run evaluation
                  </button>
                </form>
              </div>
            ) : (
              <span className="text-[12.5px] text-ink-400">
                Opens at {isoDate(take.horizon_at)}
              </span>
            )}
          </section>

          <section className="card flex flex-col gap-2 p-4">
            <h3 className="text-[12px] font-semibold uppercase tracking-wider text-ink-400">
              Invalidation
            </h3>
            {invalidations.length === 0 ? (
              <p className="text-[12px] text-ink-500">None declared.</p>
            ) : (
              <ul className="flex flex-col gap-1.5">
                {invalidations.map((c, i) => (
                  <li key={i} className="flex gap-2 text-[12.5px] leading-snug text-ink-300">
                    <span className="text-rose-400">✕</span>
                    <span>{c}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="card flex flex-col gap-2 p-4">
            <h3 className="text-[12px] font-semibold uppercase tracking-wider text-ink-400">
              Baseline
            </h3>
            <span className="tnum text-[13px] text-ink-200">
              {baselinePrice == null ? "no snapshot" : usd(baselinePrice)}
            </span>
            <span className="text-[11px] text-ink-500">
              captured {baseline ? relativeTime(baseline.retrieved_at) : "—"} at publication
            </span>
          </section>

          <TakeAttestationCard
            takeId={take.id}
            schemaVersion={TAKE_ATTESTATION_SCHEMA_VERSION}
            takeIdHash={toHex(attestationData.args.takeId)}
            contentHash={toHex(attestationData.args.contentHash)}
            canonicalJson={attestationData.canonicalJsonText}
            network={attestationNetwork()}
            programId={attestationProgramId ? attestationProgramId.toBase58() : null}
            pda={attestationPda}
            pdaExplorerUrl={
              attestationPda ? attestationExplorerUrl("address", attestationPda) : null
            }
            initialRecord={
              attestationRecord
                ? {
                    ...attestationRecord,
                    txExplorerUrl: attestationRecord.tx_signature
                      ? attestationExplorerUrl("tx", attestationRecord.tx_signature)
                      : null,
                  }
                : null
            }
            initialVerification={attestationVerification}
            canAttest={canRespondToChallenges}
          />
        </aside>
      </div>
    </div>
  );
}
