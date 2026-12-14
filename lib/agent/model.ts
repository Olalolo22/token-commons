import type { ModelRequest, ModelResponse } from "./types";

/**
 * Model access is an injected adapter, not a hard dependency.
 *
 * Why: the agent's value is the binding between output and snapshot, and that
 * binding must be testable without a network call or a paid key. The verifier
 * does not care who produced the text — so the same checks apply to a stub, a
 * local model, or a hosted API.
 *
 * `deterministic-stub` is a *rule engine*, not a language model. It reads the
 * snapshot, applies a fixed set of thresholds to the fields, and emits the same
 * JSON shape a model would. It is labelled as such everywhere it is recorded, so
 * no reader can mistake its output for a model's.
 */
export interface ModelAdapter {
  label: string;
  /** True only when a real model produces the text. Recorded on every run. */
  isLanguageModel: boolean;
  generate(req: ModelRequest): Promise<ModelResponse>;
}

function pickNumber(prompt: string, field: string): number | null {
  const line = new RegExp(`^- ${field}: (.+)$`, "m").exec(prompt);
  if (!line) return null;
  const parsed = Number(line[1].replace(/[$,%\s]/g, ""));
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Deterministic policy over the snapshot fields.
 *
 * The thresholds are a documented stance, not a secret: a directional claim
 * needs agreement between the 24h and 7d windows, and a move worth describing.
 * When the windows disagree, there is no directional read and the stub abstains
 * — the same conclusion a careful human would reach from these fields alone.
 */
/** Four significant places: enough to identify the number, short enough to read. */
function round4(v: number): number {
  return Number(v.toPrecision(4));
}

function pickFirstEvent(prompt: string): { id: string; provider: string; title: string } | null {
  const m = /^- event_id:\s*([^\s|]+)\s*\|\s*type:[^|]+\|\s*provider:\s*([^|]+?)\s*\|\s*at:[^|]+\|\s*title:\s*(.+)$/m.exec(
    prompt,
  );
  if (!m) return null;
  const fullTitle = m[3].trim();
  const title = fullTitle.split(" — ")[0]?.trim() || fullTitle;
  return { id: m[1].trim(), provider: m[2].trim(), title };
}

export const deterministicStub: ModelAdapter = {
  label: "deterministic-stub",
  isLanguageModel: false,
  async generate(req: ModelRequest): Promise<ModelResponse> {
    const started = Date.now();
    const price = pickNumber(req.prompt, "current_price");
    const change24 = pickNumber(req.prompt, "price_change_percentage_24h");
    const change7d = pickNumber(req.prompt, "price_change_percentage_7d_in_currency");
    const volume = pickNumber(req.prompt, "total_volume");
    const high = pickNumber(req.prompt, "high_24h");
    const low = pickNumber(req.prompt, "low_24h");

    const abstain = (reason: string) =>
      JSON.stringify({ decision: "abstain", abstain_reason: reason });

    if (price === null || change24 === null || change7d === null) {
      return {
        text: abstain("the snapshot lacks a price or one of the trend windows, so no directional view is supported"),
        adapter: deterministicStub.label,
        latencyMs: Date.now() - started,
      };
    }

    if (Math.sign(change24) !== Math.sign(change7d) || change24 === 0 || change7d === 0) {
      const sourcedEvent = pickFirstEvent(req.prompt);
      if (!sourcedEvent) {
        return {
          text: abstain(
            "the 24h and 7d windows disagree on direction and no sourced token events are present, so no grounded Take is supported",
          ),
          adapter: deterministicStub.label,
          latencyMs: Date.now() - started,
        };
      }

      const evidence: { field: string; note: string }[] = [
        {
          field: "price_change_percentage_24h",
          note: "the daily window diverges from the weekly trend",
        },
        {
          field: "price_change_percentage_7d_in_currency",
          note: "the weekly window prevents a clean momentum call",
        },
      ];
      if (volume !== null) {
        evidence.push({
          field: "total_volume",
          note: "active turnover provides liquid price discovery while signals conflict",
        });
      }

      const text = JSON.stringify({
        decision: "publish",
        confidence: 0.5,
        take: {
          title: "Mixed price windows: holding neutral while watching sourced developments",
          stance: "neutral",
          horizon_days: 14,
          thesis: [
            `At price ${round4(price)}, the 24h change (${change24 >= 0 ? "+" : ""}${change24.toFixed(2)}%) and 7d change (${change7d >= 0 ? "+" : ""}${change7d.toFixed(2)}%) disagree on direction, so the market snapshot alone does not justify a directional price target.`,
            `A sourced record from ${sourcedEvent.provider} ("${sourcedEvent.title}") is present in the token feed and warrants monitoring over the horizon without forcing a speculative target.`,
          ].join(" "),
          invalidation_conditions: [
            "The 24h and 7d windows align in the same direction on a fresh snapshot",
            "A subsequent sourced event materially alters the token's risk profile",
          ],
          forecast: null,
          evidence,
          linked_events: [{ event_id: sourcedEvent.id, relationship: "context" }],
        },
      });
      return { text, adapter: deterministicStub.label, latencyMs: Date.now() - started };
    }

    const bullish = change24 > 0;
    const stance = bullish ? "bullish" : "bearish";
    const strength = Math.min(60, Math.max(3, Math.abs(change7d)));
    const horizonDays = 14;

    const evidence: { field: string; note: string }[] = [
      {
        field: "price_change_percentage_24h",
        note: "the short window sets the immediate direction",
      },
      {
        field: "price_change_percentage_7d_in_currency",
        note: "the weekly window either confirms or contradicts the daily move",
      },
    ];
    if (volume !== null) {
      evidence.push({ field: "total_volume", note: "turnover shows the move is being traded, not just marked" });
    }
    if (high !== null && low !== null) {
      evidence.push({ field: "high_24h", note: "the day's upper bound" });
      evidence.push({ field: "low_24h", note: "the day's lower bound" });
    }

    const windowPhrase = `The 24h change is ${change24.toFixed(2)}% and the 7d change is ${change7d.toFixed(
      2,
    )}%, so both windows point ${bullish ? "up" : "down"}.`;
    const thesis = [
      `This is a description of the retrieved snapshot for price ${round4(price)}, not a causal story.`,
      windowPhrase,
      "The claim is that the direction persists over the stated horizon because the two windows agree; the snapshot contains no information about why the move happened.",
      "If the two windows diverge on the next read, the basis for this Take is gone.",
    ].join(" ");

    const text = JSON.stringify({
      decision: "publish",
      confidence: 0.55,
      take: {
        title: `${stance === "bullish" ? "Both windows up" : "Both windows down"}: direction holds on the retrieved snapshot`,
        stance,
        horizon_days: horizonDays,
        thesis,
        invalidation_conditions: [
          "The 24h and 7d change no longer agree on direction",
          "A fresh snapshot moves price back through the opposite side of the recorded 24h range",
        ],
        forecast: {
          metric: "price_usd",
          operator: bullish ? ">=" : "<=",
          expected_move_pct: Math.round(strength * 100) / 100,
          quote_unit: "USD",
        },
        evidence,
      },
    });

    return { text, adapter: deterministicStub.label, latencyMs: Date.now() - started };
  },
};

/**
 * Normalise a configured base URL to the exact chat-completions endpoint.
 *
 * Operators set `AGENT_MODEL_BASE_URL` in every shape they have seen elsewhere:
 * `https://host/v1`, `https://host/v1/`, `https://host/v1/chat/completions`, or
 * a bare `https://host`. Appending `/chat/completions` blindly double-appends on
 * the third shape and 404s. Strip trailing slashes once, then append
 * `/chat/completions` only if it is not already the path.
 */
export function resolveChatCompletionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  return /\/chat\/completions$/.test(trimmed)
    ? trimmed
    : `${trimmed}/chat/completions`;
}

/**
 * OpenAI-compatible chat endpoint.
 *
 * Note: this adapter is exercised by unit tests against a stubbed `fetch`; it
 * has also been run against a live OpenAI-compatible endpoint (see the seed run
 * in the PR). Its contract is: return the raw model text, or throw. Parsing and
 * verification happen in run.ts, unchanged.
 */
/**
 * Default model request timeout. Reasoning models emit `reasoning_content`
 * before `content`, so a 30s floor aborts them mid-thought. 120s default,
 * overridable with AGENT_MODEL_TIMEOUT_MS.
 */
const DEFAULT_MODEL_TIMEOUT_MS = 120_000;

export function openAiCompatibleAdapter(opts: {
  baseUrl: string;
  apiKey: string;
  model: string;
  /** Abort a stalled endpoint so the run fails closed instead of hanging. */
  timeoutMs?: number;
}): ModelAdapter {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_MODEL_TIMEOUT_MS;
  const url = resolveChatCompletionsUrl(opts.baseUrl);
  return {
    label: `openai-compatible:${opts.model}`,
    isLanguageModel: true,
    async generate(req: ModelRequest): Promise<ModelResponse> {
      const started = Date.now();
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${opts.apiKey}` },
        // A hung endpoint must reject, not hang: run.ts writes an agent_runs row
        // on every thrown path, and a fetch that never settles never gets there.
        signal: AbortSignal.timeout(timeoutMs),
        body: JSON.stringify({
          model: opts.model,
          temperature: 0,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: req.system },
            { role: "user", content: req.prompt },
          ],
        }),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw new Error(`model endpoint ${res.status}: ${body.slice(0, 200)}`);
      }
      const json = (await res.json()) as {
        choices?: { message?: { content?: string } }[];
      };
      const text = json.choices?.[0]?.message?.content;
      if (!text) throw new Error("model endpoint returned no content");
      return { text, adapter: `openai-compatible:${opts.model}`, latencyMs: Date.now() - started };
    },
  };
}

/**
 * Pick the adapter. A configured endpoint wins; otherwise the stub runs and the
 * run record says so, so nobody has to guess which one produced a Take.
 */
export function resolveAdapter(): ModelAdapter {
  const key = process.env.AGENT_MODEL_API_KEY;
  const baseUrl = process.env.AGENT_MODEL_BASE_URL;
  const model = process.env.AGENT_MODEL_ID;
  if (key && baseUrl && model) {
    const parsedTimeout = Number(process.env.AGENT_MODEL_TIMEOUT_MS);
    const timeoutMs =
      Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : undefined;
    return openAiCompatibleAdapter({ baseUrl, apiKey: key, model, timeoutMs });
  }
  return deterministicStub;
}
