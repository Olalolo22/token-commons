/**
 * Populate `token_events` from integrated sources.
 *
 * Two sources are queried, and only what they return is written:
 *   - Solana RPC: mint authority and supply, read from the parsed mint account.
 *   - CoinGecko: status updates the provider publishes for the coin.
 *
 * No event is synthesized to make a token look active. A source that fails is
 * reported as a failure, and the run exits non-zero only when every source for
 * every token failed.
 *
 * Run: npm run ingest:events
 */
import { config as loadEnv } from "dotenv";
loadEnv();

import { closePool } from "../lib/db";
import { listTokens } from "../lib/repo";
import { ingestEventsForToken } from "../lib/events";
import { ingestNewsForTokens } from "../lib/news";

async function main() {
  const tokens = await listTokens();
  if (tokens.length === 0) {
    console.log("no tokens registered — run `npm run seed` first");
    await closePool();
    return;
  }

  let totalInserted = 0;
  let totalSkipped = 0;
  let anySucceeded = false;
  const failures: string[] = [];

  for (const token of tokens) {
    const report = await ingestEventsForToken(token);
    totalInserted += report.inserted;
    totalSkipped += report.skippedDuplicates;
    if (report.sources.length > 0) anySucceeded = true;
    console.log(
      `${report.token.padEnd(6)} inserted=${report.inserted} duplicates=${report.skippedDuplicates}` +
        (report.errors.length ? `  errors: ${report.errors.join(" | ")}` : ""),
    );
    if (report.sources.length === 0) {
      failures.push(`${report.token}: ${report.errors.join(" | ")}`);
    }
  }

  const newsReport = await ingestNewsForTokens(tokens);
  totalInserted += newsReport.inserted;
  totalSkipped += newsReport.skippedDuplicates;
  if (newsReport.feeds.some((f) => f.status === "ok")) anySucceeded = true;
  console.log(
    `\nnews (${newsReport.matchedBy}): inserted=${newsReport.inserted} duplicates=${newsReport.skippedDuplicates} rejected=${newsReport.rejectedMatches}`,
  );
  for (const f of newsReport.feeds) {
    if (f.status === "error") {
      console.log(`  source-health: ${f.provider} unavailable (${f.error ?? "unknown error"})`);
    }
  }

  console.log(`\n✓ ${totalInserted} event(s) written, ${totalSkipped} duplicate(s) skipped`);
  await closePool();

  if (!anySucceeded && failures.length > 0) {
    console.error("every source failed:\n" + failures.join("\n"));
    process.exit(1);
  }
}

main().catch((e) => {
  console.error("event ingest failed:", e);
  process.exit(1);
});
