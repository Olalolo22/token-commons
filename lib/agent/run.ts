import { fetchSnapshot, MarketDataError, type MarketSnapshotPayload } from "../coingecko";
import { execute, newId, nowIso, query, queryOne } from "../db";
import {
  createTake,
  getSnapshot,
  getTokenById,
  insertSnapshot,
  listEventsForToken,
  parseJsonColumn,
} from "../repo";
import { getCachedTokenProfile } from "../token-profile";
import { AGENT_SYSTEM_PROMPT, buildPrompt } from "./prompt";
import {
  FRESHNESS_POLICY,
  allowedNumbersOf,
  gradeEvidence,
  toBoundedEvents,
  toBoundedProfile,
  toBoundedSnapshot,
  type BoundedSnapshot,
} from "./snapshot";
import { resolveAdapter, type ModelAdapter } from "./model";
import {
  ModelOutputSchema,
  type ModelOutput,
  type VerificationProblem,
  type VerifiedLinkedEvent,
} from "./types";
import { verifyTake } from "./verify";
import type { ForecastSpec } from "../types";

/**
 * One agent run, end to end (ARCHITECTURE §4).
 *
 *   fetch snapshot -> grade evidence -> bounded prompt -> model -> schema
 *   -> numeric verification -> publish | abstain | fail -> audit row
 *
 * Every exit path writes an `agent_runs` row. A run that leaves no trace is
 * indistinguishable from a run that never happened, which is exactly what an
 * untrustworthy agent would want.
 */

export interface AgentRow {
  id: string;
  name: string;
  operator_account_id: string | null;
  description: string;
  model_label: string;
  mandate_json: unknown;
  is_demo: boolean;
  created_at: string;
}

export type RunStatus = "published" | "abstained" | "failed";

export interface RunResult {
  runId: string;
  status: RunStatus;
  agentId: string;
  tokenId: string;
  tokenSymbol: string;
  snapshotId: string | null;
  takeId: string | null;
  reason: string | null;
  adapter: string;
  isLanguageModel: boolean;
  evidenceGrade: string | null;
  verifiedFacts: { field: string; claim: string; value: number }[];
  problems: VerificationProblem[];
  attempts: number;
}

export const RUN_POLICY_VERSION = "tc-agent-run-1";

export async function getAgent(id: string): Promise<AgentRow | undefined> {
  return queryOne<AgentRow>("SELECT * FROM agents WHERE id = $1", [id]);
}

export async function listAgents(): Promise<AgentRow[]> {
  return query<AgentRow>("SELECT * FROM agents ORDER BY created_at ASC");
}

export interface AgentRunRow {
  id: string;
  agent_id: string;
  token_id: string;
  input_snapshot_id: string | null;
  output_take_id: string | null;
  status: RunStatus;
  abstain_reason: string | null;
  failure_reason: string | null;
  prompt_meta_json: unknown;
  created_at: string;
  token_symbol: string | null;
}

export async function listAgentRuns(agentId: string, limit = 50): Promise<AgentRunRow[]> {
  return query<AgentRunRow>(
    `SELECT r.*, t.symbol AS token_symbol
     FROM agent_runs r
     LEFT JOIN tokens t ON t.id = r.token_id
     WHERE r.agent_id = $1
     ORDER BY r.created_at DESC
     LIMIT $2`,
    [agentId, limit],
  );
}

export interface AgentTakeRow {
  id: string;
  title: string;
  stance: string;
  created_at: string;
  horizon_at: string;
  token_symbol: string;
  baseline_snapshot_id: string | null;
}

export async function listAgentTakes(agentId: string): Promise<AgentTakeRow[]> {
  return query<AgentTakeRow>(
    `SELECT t.id, t.title, t.stance, t.created_at, t.horizon_at, tok.symbol AS token_symbol, t.baseline_snapshot_id
     FROM takes t JOIN tokens tok ON tok.id = t.token_id
     WHERE t.author_type = 'agent' AND t.author_id = $1
     ORDER BY t.created_at DESC`,
    [agentId],
  );
}

/**
 * Obtain the snapshot for this run.
 *
 * Default is a fresh CoinGecko read. `snapshotId` replays a stored one, which is
 * how a published Take can be re-derived from the exact bytes that produced it.
 */
async function obtainSnapshot(args: {
  tokenId: string;
  coingeckoId: string;
  forceSnapshotId?: string | null;
}): Promise<{ bounded: BoundedSnapshot; error: string | null }> {
  const token = await getTokenById(args.tokenId);
  if (!token) throw new Error("token not found");

  const base = {
    tokenId: token.id,
    symbol: token.symbol,
    name: token.name,
    network: token.network,
    address: token.address,
  };

  if (args.forceSnapshotId) {
    const stored = await getSnapshot(args.forceSnapshotId);
    if (!stored) throw new Error(`snapshot ${args.forceSnapshotId} not found`);
    if (stored.token_id !== args.tokenId) throw new Error("snapshot belongs to a different token");
    return {
      bounded: toBoundedSnapshot({
        ...base,
        snapshotId: stored.id,
        provider: stored.provider,
        endpoint: stored.source_endpoint,
        observedAt: stored.observed_at,
        retrievedAt: stored.retrieved_at,
        payload: parseJsonColumn<MarketSnapshotPayload>(stored.payload_json),
      }),
      error: null,
    };
  }

  const endpoint = `/coins/markets?ids=${args.coingeckoId}`;
  try {
    const payload = await fetchSnapshot(args.coingeckoId);
    const snapshotId = await insertSnapshot({
      tokenId: token.id,
      provider: "CoinGecko",
      payload,
      observedAt: payload.last_updated,
      endpoint,
    });
    return {
      bounded: toBoundedSnapshot({
        ...base,
        snapshotId,
        provider: "CoinGecko",
        endpoint,
        observedAt: payload.last_updated,
        retrievedAt: nowIso(),
        payload,
      }),
      error: null,
    };
  } catch (err) {
    // Do not substitute a stored read and call it fresh: the run has no evidence.
    return {
      bounded: toBoundedSnapshot({
        ...base,
        snapshotId: "unavailable",
        provider: "CoinGecko",
        endpoint,
        observedAt: null,
        retrievedAt: nowIso(),
        payload: null,
      }),
      error:
        err instanceof MarketDataError
          ? err.message
          : err instanceof Error
            ? err.message
            : String(err),
    };
  }
}

function extractJson(text: string): unknown {
  const trimmed = text.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(trimmed);
  const candidate = fenced ? fenced[1] : trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end === -1 || end < start) throw new Error("no JSON object in model output");
  return JSON.parse(candidate.slice(start, end + 1));
}

/** The top-level keys the schema marks `.optional()`, computed once. */
const OPTIONAL_TOP_LEVEL = new Set(
  Object.entries(ModelOutputSchema.shape)
    .filter(([, field]) => field.isOptional())
    .map(([key]) => key),
);

/**
 * Reconcile a real model's output with the schema before validating it.
 *
 * A model can be *right* and still be rejected on a formatting technicality: it
 * may send `abstain_reason: ""` alongside a publish, or forecast a zero move
 * because it has no directional view. Failing the whole run for that turns
 * "the product working" into "a failed run". This normaliser fixes the class,
 * not one key:
 *
 *  - any **optional** top-level field whose value is an empty/whitespace string
 *    is treated as absent (so a present-but-empty optional never trips `min(1)`);
 *  - a publish whose `forecast.expected_move_pct` is zero or negative is a model
 *    declining to state a direction, so it becomes an honest abstention.
 *
 * Everything else — a publish with a bad evidence field, a missing take, a
 * non-numeric claim — is left untouched and still fails the schema/verifier.
 */
export function normalizeModelOutput(parsed: unknown): unknown {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return parsed;
  let out: Record<string, unknown> = { ...(parsed as Record<string, unknown>) };

  // 1. An optional field that is empty/whitespace string or explicit null is
  //    "not stated", not a present-but-invalid value.
  for (const key of OPTIONAL_TOP_LEVEL) {
    const v = out[key];
    if (v === null || (typeof v === "string" && v.trim() === "")) delete out[key];
  }

  // 1b. confidence is optional metadata, not a claim: an out-of-range value is
  //     dropped rather than failing an otherwise-honest Take.
  if (out.confidence !== undefined && out.confidence !== null) {
    const c = typeof out.confidence === "number" ? out.confidence : Number(out.confidence);
    if (!Number.isFinite(c) || c < 0 || c > 1) delete out.confidence;
    else out.confidence = c;
  }

  // 2. A reason-less abstention is still an abstention.
  if (out.decision === "abstain" && out.abstain_reason === undefined) {
    out = { ...out, abstain_reason: "model abstained without stating a reason" };
  }

  // 3. Structural fields inside a publish: a horizon that is missing, zero,
  //    negative, or non-integer is a formatting slip, not a market claim, so
  //    clean it to the agent's default rather than failing the run.
  const take = out.take as Record<string, unknown> | undefined;
  if (take && typeof take === "object" && !Array.isArray(take)) {
    const t: Record<string, unknown> = { ...take };

    const h = t.horizon_days;
    const hNum = typeof h === "number" ? h : Number(h);
    if (!Number.isFinite(hNum) || hNum <= 0) {
      t.horizon_days = 14; // the agent's stated typical horizon
    } else if (!Number.isInteger(hNum)) {
      t.horizon_days = Math.max(1, Math.min(90, Math.round(hNum)));
    }

    // Empty invalidation entries are not conditions; drop them, and if none
    // remain the model declined to say what would prove it wrong, so abstain.
    if (Array.isArray(t.invalidation_conditions)) {
      t.invalidation_conditions = (t.invalidation_conditions as unknown[]).filter(
        (c) => typeof c === "string" && c.trim().length > 0,
      );
    }

    // An empty evidence note is prose-less, not a fabrication; name the field.
    if (Array.isArray(t.evidence)) {
      t.evidence = (t.evidence as unknown[]).map((e) => {
        if (e && typeof e === "object" && !Array.isArray(e)) {
          const ev = e as Record<string, unknown>;
          if (typeof ev.note === "string" && ev.note.trim() === "" && typeof ev.field === "string") {
            return { ...ev, note: `the ${ev.field} field` };
          }
        }
        return e;
      });
    }

    out = { ...out, take: t };
  }

  // 4. A publish that cannot state a direction is a decision to abstain. This
  //    covers a zero/negative forecast and a publish with no invalidation
  //    conditions left after cleaning — fabricating either would be dishonest.
  if (out.decision === "publish") {
    const t = out.take as
      | { forecast?: { expected_move_pct?: unknown } | null; invalidation_conditions?: unknown[] }
      | undefined;
    const pct = t?.forecast?.expected_move_pct;
    if (typeof pct === "number" && (!Number.isFinite(pct) || pct <= 0)) {
      return { decision: "abstain", abstain_reason: "model forecast a zero expected move" };
    }
    if (Array.isArray(t?.invalidation_conditions) && t.invalidation_conditions.length === 0) {
      return {
        decision: "abstain",
        abstain_reason: "model published without invalidation conditions",
      };
    }
  }

  return out;
}

/** Backwards-compatible alias. */
export const normalizeAbstainReason = normalizeModelOutput;

export interface RunRequest {
  agentId: string;
  tokenId: string;
  /** Replay a stored snapshot instead of fetching a new one. */
  snapshotId?: string | null;
  /** Injection point for tests; defaults to the configured adapter. */
  adapter?: ModelAdapter;
}

export async function runAgent(req: RunRequest): Promise<RunResult> {
  const agent = await getAgent(req.agentId);
  if (!agent) throw new Error("agent not found");

  const token = await getTokenById(req.tokenId);
  if (!token) throw new Error("token not found");
  if (!token.coingecko_id) {
    throw new Error("token has no CoinGecko id, so no snapshot can be sourced");
  }

  const adapter = req.adapter ?? resolveAdapter();
  const runId = newId("run");
  const startedAt = Date.now();
  const attemptsLog: { attempt: number; outcome: string; problems: VerificationProblem[] }[] = [];
  let promptUsed = "";

  const base: Omit<RunResult, "status" | "reason"> = {
    runId,
    agentId: agent.id,
    tokenId: token.id,
    tokenSymbol: token.symbol,
    snapshotId: null,
    takeId: null,
    adapter: adapter.label,
    isLanguageModel: adapter.isLanguageModel,
    evidenceGrade: null,
    verifiedFacts: [],
    problems: [],
    attempts: 0,
  };

  const finish = async (
    r: Pick<RunResult, "status" | "reason"> & Partial<RunResult>,
  ): Promise<RunResult> => {
    const result: RunResult = { ...base, ...r };
    await execute(
      `INSERT INTO agent_runs
         (id, agent_id, token_id, input_snapshot_id, output_take_id, status,
          abstain_reason, failure_reason, prompt_meta_json, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10)`,
      [
        runId,
        agent.id,
        token.id,
        result.snapshotId,
        result.takeId,
        result.status,
        result.status === "abstained" ? result.reason : null,
        result.status === "failed" ? result.reason : null,
        JSON.stringify({
          policy: RUN_POLICY_VERSION,
          adapter: adapter.label,
          is_language_model: adapter.isLanguageModel,
          model_label: agent.model_label,
          mandate: agent.mandate_json ?? null,
          evidence_grade: result.evidenceGrade,
          profile_present: contextMeta.profilePresent,
          event_count: contextMeta.eventCount,
          linked_event_ids: contextMeta.linkedEventIds,
          verified_facts: result.verifiedFacts,
          attempts: attemptsLog,
          prompt_chars: promptUsed.length,
          latency_ms: Date.now() - startedAt,
          hash_algorithm: "none",
          note: "The prompt is rebuilt from the stored snapshot, cached profile, and sourced events at audit time; only its size is kept here.",
        }),
        nowIso(),
      ],
    );
    logRun(result);
    return result;
  };

  const contextMeta = {
    profilePresent: false,
    eventCount: 0,
    linkedEventIds: [] as string[],
  };

  try {
    // --- 1. snapshot + cached profile + sourced events -------------------
    const [obtained, cachedProfile, tokenEvents] = await Promise.all([
      obtainSnapshot({
        tokenId: token.id,
        coingeckoId: token.coingecko_id,
        forceSnapshotId: req.snapshotId ?? null,
      }),
      getCachedTokenProfile(token).catch(() => null),
      listEventsForToken(token.id, 6).catch(() => []),
    ]);
    const boundedProfile = toBoundedProfile(cachedProfile);
    const boundedEvents = toBoundedEvents(tokenEvents);
    const snapshot: BoundedSnapshot = {
      ...obtained.bounded,
      ...(boundedProfile ? { profile: boundedProfile } : {}),
      ...(boundedEvents.length > 0 ? { events: boundedEvents } : {}),
    };
    contextMeta.profilePresent = Boolean(boundedProfile);
    contextMeta.eventCount = boundedEvents.length;
    if (snapshot.snapshotId !== "unavailable") base.snapshotId = snapshot.snapshotId;

    // --- 2. evidence gate ------------------------------------------------
    const grade = gradeEvidence(snapshot, FRESHNESS_POLICY);
    base.evidenceGrade = grade.verdict;
    if (grade.verdict !== "ok") {
      return await finish({
        status: "abstained",
        reason: obtained.error
          ? `market data unavailable (${obtained.error}); a Take is not written without a snapshot`
          : (grade.reason ?? `evidence ${grade.verdict}`),
      });
    }

    // --- 3. bounded prompt -> model -> schema -> verification -------------
    const allowedNumbers = allowedNumbersOf(snapshot);
    promptUsed = buildPrompt(snapshot, 14);

    let verifiedEvidence: ReturnType<typeof verifyTake>["evidence"] | null = null;
    let verifiedLinkedEvents: VerifiedLinkedEvent[] = [];
    let published: ModelOutput["take"] | null = null;

    const MAX_ATTEMPTS = 2;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      base.attempts = attempt;
      const prompt = promptUsed;

      let raw: string;
      try {
        const res = await adapter.generate({ system: AGENT_SYSTEM_PROMPT, prompt, allowedNumbers });
        raw = res.text;
      } catch (err) {
        attemptsLog.push({ attempt, outcome: "model_error", problems: [] });
        return await finish({
          status: "failed",
          reason: `model call failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }

      let parsed: unknown;
      try {
        parsed = extractJson(raw);
      } catch (err) {
        attemptsLog.push({ attempt, outcome: "invalid_json", problems: [] });
        if (attempt === MAX_ATTEMPTS) {
          return await finish({
            status: "failed",
            reason: `model output was not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
        promptUsed += "\n\nYour previous reply was not valid JSON. Reply with the JSON object only.";
        continue;
      }

      const schema = ModelOutputSchema.safeParse(normalizeModelOutput(parsed));
      if (!schema.success) {
        const problems: VerificationProblem[] = schema.error.issues.map((i) => ({
          code: "missing_field",
          detail: `${i.path.join(".")}: ${i.message}`,
        }));
        attemptsLog.push({ attempt, outcome: "schema_invalid", problems });
        base.problems = problems;
        if (attempt === MAX_ATTEMPTS) {
          return await finish({ status: "failed", reason: `output failed the Take schema: ${problems[0]?.detail}` });
        }
        promptUsed += `\n\nYour previous reply failed schema validation:\n- ${problems
          .map((p) => p.detail)
          .join("\n- ")}\nAnswer again with valid JSON.`;
        continue;
      }

      const out = schema.data;
      if (out.decision === "abstain") {
        attemptsLog.push({ attempt, outcome: "abstained_by_model", problems: [] });
        return await finish({ status: "abstained", reason: out.abstain_reason ?? "model abstained" });
      }

      const extraAllowed = [out.take?.horizon_days ?? 0];
      const result = verifyTake(out, { snapshot, extraAllowed });
      if (result.ok) {
        verifiedEvidence = result.evidence;
        verifiedLinkedEvents = result.linkedEvents;
        published = out.take ?? null;
        attemptsLog.push({ attempt, outcome: "verified", problems: [] });
        break;
      }

      attemptsLog.push({ attempt, outcome: "verification_failed", problems: result.problems });
      base.problems = result.problems;
      if (attempt === MAX_ATTEMPTS) {
        return await finish({
          status: "failed",
          reason: `output contained claims that do not trace to snapshot ${snapshot.snapshotId}: ${result.problems[0]?.detail}`,
        });
      }
      promptUsed += `\n\nYour previous reply was rejected by the evidence verifier:\n- ${result.problems
        .map((p) => p.detail)
        .join("\n- ")}\nRewrite using only the listed field values. Do not compute new numbers.`;
    }

    if (!published || !verifiedEvidence) {
      return await finish({ status: "failed", reason: "no verifiable output after retries" });
    }

    // --- 4. publish ------------------------------------------------------
    const price = snapshot.numbers.current_price!;
    const forecast: ForecastSpec | null = published.forecast
      ? {
          metric: published.forecast.metric,
          operator: published.forecast.operator,
          target:
            published.forecast.operator === ">="
              ? roundPrice(price * (1 + published.forecast.expected_move_pct / 100))
              : roundPrice(price * (1 - published.forecast.expected_move_pct / 100)),
          quote_unit: published.forecast.quote_unit,
        }
      : null;

    contextMeta.linkedEventIds = verifiedLinkedEvents.map((e) => e.eventId);

    const takeId = await createTake({
      tokenId: token.id,
      authorType: "agent",
      authorId: agent.id,
      title: published.title,
      body: published.thesis,
      stance: published.stance,
      horizonAt: new Date(Date.now() + published.horizon_days * 86_400_000).toISOString(),
      invalidationConditions: published.invalidation_conditions,
      forecast,
      baselineSnapshotId: snapshot.snapshotId,
      evidence: [
        ...verifiedEvidence.map((e) => ({
          kind: "market_metric" as const,
          claim: e.claim,
          provider: snapshot.provider,
          source_ref: `snapshot:${snapshot.snapshotId}#${e.field}`,
          source_url: null,
          observed_at: snapshot.observedAt,
          retrieved_at: snapshot.retrievedAt,
          payload_json: JSON.stringify({
            snapshot_id: snapshot.snapshotId,
            field: e.field,
            value: e.value,
            endpoint: snapshot.endpoint,
            note: e.note,
          }),
        })),
        ...verifiedLinkedEvents.map((ev) => ({
          kind: "external_source" as const,
          claim: `${ev.title} (${ev.relationship})`,
          provider: ev.sourceProvider,
          source_ref: ev.sourceRef ?? `event:${ev.eventId}`,
          source_url: ev.sourceUrl,
          observed_at: ev.occurredAt,
          retrieved_at: ev.retrievedAt,
          payload_json: JSON.stringify({
            event_id: ev.eventId,
            relationship: ev.relationship,
          }),
        })),
      ],
      eventLinks: verifiedLinkedEvents.map((ev) => ({
        eventId: ev.eventId,
        relationship: ev.relationship,
      })),
      isDemo: agent.is_demo,
    });

    return await finish({
      status: "published",
      reason: null,
      takeId,
      verifiedFacts: verifiedEvidence.map((e) => ({ field: e.field, claim: e.claim, value: e.value })),
    });
  } catch (err) {
    return await finish({
      status: "failed",
      reason: `run crashed: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
}

/** Round a derived forecast target to a precision the quote unit implies. */
function roundPrice(v: number): number {
  if (v >= 1000) return Math.round(v / 10) * 10;
  if (v >= 1) return Math.round(v * 100) / 100;
  return Number(v.toPrecision(5));
}

function logRun(r: RunResult) {
  // Structured log (ARCHITECTURE §9): one line, no secrets, no prose.
  console.log(
    JSON.stringify({
      event: "agent_run",
      run_id: r.runId,
      agent_id: r.agentId,
      token_id: r.tokenId,
      status: r.status,
      snapshot_id: r.snapshotId,
      take_id: r.takeId,
      adapter: r.adapter,
      attempts: r.attempts,
      reason: r.reason,
    }),
  );
}
