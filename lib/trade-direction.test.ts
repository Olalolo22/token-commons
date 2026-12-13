import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import {
  direction,
  parseTradeSide,
  tradePrefillCaption,
  type TakeInteractionAction,
  type TradeSide,
} from "./trade-direction";
import type { Stance } from "./types";

/**
 * Stance × action trade direction tests (PRODUCT §5, §11; D-006; D-015; #19).
 *
 * Covers all six cells of the (bullish | bearish | neutral) × (endorse | challenge)
 * matrix, verifies copy rules (Buy / Sell only, no "short" in client UI), and
 * ensures neutral Takes open with no side preselected.
 */

const MATRIX: Array<{ stance: Stance; action: TakeInteractionAction; expected: TradeSide | null }> = [
  { stance: "bullish", action: "endorse", expected: "buy" },
  { stance: "bullish", action: "challenge", expected: "sell" },
  { stance: "bearish", action: "endorse", expected: "sell" },
  { stance: "bearish", action: "challenge", expected: "buy" },
  { stance: "neutral", action: "endorse", expected: null },
  { stance: "neutral", action: "challenge", expected: null },
];

for (const cell of MATRIX) {
  test(`direction(${cell.stance}, ${cell.action}) -> ${String(cell.expected)}`, () => {
    assert.equal(direction(cell.stance, cell.action), cell.expected);
  });
}

test("parseTradeSide accepts only buy or sell and degrades anything else to null", () => {
  assert.equal(parseTradeSide("buy"), "buy");
  assert.equal(parseTradeSide("sell"), "sell");
  assert.equal(parseTradeSide(null), null);
  assert.equal(parseTradeSide(undefined), null);
  assert.equal(parseTradeSide("long"), null);
  assert.equal(parseTradeSide("short"), null);
  assert.equal(parseTradeSide(""), null);
});

test("prefill captions use Buy/Sell spot-only language and never mention 'short'", () => {
  for (const cell of MATRIX) {
    const side = direction(cell.stance, cell.action);
    const caption = tradePrefillCaption(side, cell.action);
    assert.doesNotMatch(caption, /\bshort\b/i);
    if (side === "sell") {
      assert.match(caption, /holding/i, "sell copy must note holding the token");
    }
    if (side === null) {
      assert.match(caption, /no side selected/i);
    }
  }
});

test("no client component source under components/ contains the word 'short'", () => {
  const dir = path.join(process.cwd(), "components");
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".tsx") || f.endsWith(".ts"));
  for (const file of files) {
    const src = fs.readFileSync(path.join(dir, file), "utf8");
    assert.doesNotMatch(
      src,
      /\bshort\b/i,
      `components/${file} must not contain the word "short" (#19)`,
    );
  }
});

test("token page consumes buildTokenFeed, getCachedTokenProfile, and TokenFeedSurface (#21)", () => {
  const pagePath = path.join(process.cwd(), "app", "token", "[network]", "[address]", "page.tsx");
  const src = fs.readFileSync(pagePath, "utf8");
  assert.match(src, /\bbuildTokenFeed\b/, "token page must consume buildTokenFeed (#21)");
  assert.match(src, /\bgetCachedTokenProfile\b/, "token page must read cached token profile (#15)");
  assert.match(src, /\bTokenFeedSurface\b/, "token page must mount TokenFeedSurface (#21)");
  assert.doesNotMatch(src, /\bEventFeed\b/, "token page must not render a separated EventFeed block");
  assert.doesNotMatch(src, /\bshort\b/i, "token page must not contain the word 'short'");
});

test("all interactive trade-prefill surfaces import direction() from lib/trade-direction (#19, #21)", () => {
  for (const rel of ["components/take-actions.tsx", "components/token-feed-surface.tsx"]) {
    const src = fs.readFileSync(path.join(process.cwd(), rel), "utf8");
    assert.match(
      src,
      /from\s+["']@\/lib\/trade-direction["']/,
      `${rel} must import direction() from @/lib/trade-direction`,
    );
    assert.match(src, /\bdirection\s*\(/, `${rel} must call direction() rather than duplicating logic`);
  }
});
