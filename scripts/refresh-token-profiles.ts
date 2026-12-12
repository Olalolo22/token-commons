/**
 * Refresh cached CoinGecko token profiles (`token_profiles` table) for all
 * registered tokens (#15).
 *
 * Skips profiles cached within the last 24h unless `--force` is passed so warm
 * runs make zero unnecessary outbound CoinGecko calls.
 *
 * Run: npm run refresh:token-profiles [-- --force]
 */
import { config as loadEnv } from "dotenv";
loadEnv();

import { closePool } from "../lib/db";
import { refreshAllTokenProfiles } from "../lib/token-profile";

async function main() {
  const force = process.argv.includes("--force");
  console.log(`→ refreshing token profiles from CoinGecko${force ? " (forced)" : ""}`);

  const results = await refreshAllTokenProfiles({ force });
  let refreshed = 0;
  let cached = 0;
  let skipped = 0;
  let failed = 0;

  for (const r of results) {
    if (r.status === "refreshed") {
      refreshed += 1;
      console.log(
        `  ✓ ${r.symbol}: refreshed (rank ${r.profile?.marketCapRank ?? "unknown"}, genesis ${r.profile?.genesisDate ?? "not published"})`,
      );
    } else if (r.status === "cached") {
      cached += 1;
      console.log(`  · ${r.symbol}: warm cache (${r.profile?.retrievedAt ?? "cached"})`);
    } else if (r.status === "skipped_no_coingecko_id") {
      skipped += 1;
      console.log(`  - ${r.symbol}: skipped (no coingecko_id)`);
    } else {
      failed += 1;
      console.warn(`  ! ${r.symbol}: ${r.error}`);
    }
  }

  console.log(
    `\n✓ token profiles: ${refreshed} refreshed, ${cached} warm-cache, ${skipped} skipped, ${failed} failed`,
  );
  await closePool();
}

main().catch((err) => {
  console.error("refresh:token-profiles failed:", err);
  process.exit(1);
});
