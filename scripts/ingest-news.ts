/**
 * Ingest real RSS headlines and route token-specific articles into `token_events` (#26).
 *
 * The LLM (when configured via `AGENT_MODEL_*`) or deterministic rules fallback
 * ONLY routes headlines — it never writes headlines or summaries. Every match
 * must carry a verbatim `why` substring of the publisher headline.
 *
 * Run: npm run ingest:news
 */
import { config as loadEnv } from "dotenv";
loadEnv();

import { closePool } from "../lib/db";
import { listTokens } from "../lib/repo";
import { ingestNewsForTokens } from "../lib/news";

async function main() {
  const tokens = await listTokens();
  if (tokens.length === 0) {
    console.log("no tokens registered — run `npm run seed` first");
    await closePool();
    return;
  }

  const report = await ingestNewsForTokens(tokens);
  console.log(`classifier: ${report.matchedBy}`);
  for (const f of report.feeds) {
    console.log(
      `${f.provider.padEnd(15)} status=${f.status} fetched=${f.itemsFetched} matched=${f.itemsMatched} rejected=${f.rejectedMatches}` +
        (f.error ? `  error=${f.error}` : ""),
    );
  }
  console.log(
    `\n✓ ${report.inserted} news event(s) written, ${report.skippedDuplicates} duplicate(s) skipped, ${report.rejectedMatches} invalid match(es) rejected`,
  );

  const anyOk = report.feeds.some((f) => f.status === "ok");
  await closePool();
  if (!anyOk && report.feeds.length > 0) {
    console.error("every RSS feed failed");
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("news ingest failed:", err);
  process.exit(1);
});
