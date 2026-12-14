# Token Commons

A Solana market-intelligence network where every token has a living feed of sourced market context and **Takes** — attributable, evidence-linked theses with a declared stance, horizon and invalidation conditions. Takes can be endorsed, challenged, forked into independent arguments, scored when their horizon ends, and used as context for a wallet-authorized swap.

Built for the Superteam × CoinGecko **Long Tail / Trading & Financial Markets** track.

The product is not a feed you scroll. Its defining object is the Take: a claim that names what would prove it wrong, and is scored against that claim rather than against how many people agreed with it.

---

## The core loop

`Discover → Interpret → Challenge / Endorse / Fork → Evaluate → Discover again`

Trading is an optional action attached to a Take, not a required step. A token may carry **any number of competing root Takes at the same time** — including contradictory ones. There is deliberately no single canonical Take per asset. The token page is the index that brings the arguments together.

---

## How CoinGecko drives the product

This is not a decorative price widget. CoinGecko data is the evidence substrate the whole argument rests on.

| Endpoint | What it drives |
|---|---|
| `/coins/markets` | Token page price, 24h/7d change, market cap, volume, 24h high/low. Also the **publication baseline** captured when a Take is created. |
| `/coins/{id}/market_chart` | The token chart, and each Take's own performance view since its baseline. |
| `/search` | Token resolution, so a user can find a token by name and land on its canonical network + mint. |

Three rules are enforced in code, not just documented:

1. **The API key never reaches the browser.** Every CoinGecko call happens in a route handler or server component (`lib/coingecko.ts`). The key is read from `COINGECKO_API_KEY` server-side only.
2. **Freshness is explicit.** A value is `live`, `cached` (with its retrieval time and its age), or `unavailable`. A stale number is never rendered as if it were current — `lib/market.ts` decides the state, and `FreshnessNote` prints the retrieval time with its age, adding the date whenever the read was not today.
3. **Attribution is always visible.** Provider and retrieval time accompany any CoinGecko-derived figure.

Every Take stores the snapshot id it was published against, so its performance is measured from the point it was actually argued, not from a convenient later date.

---

## How Solana is used

**Wallet identity (working).** A user proves control of a Solana address by signing a plain-text login message. No transaction, no funds moved.

Flow (`lib/auth.ts`, `lib/session.ts`):
1. `POST /api/auth/nonce` issues a single-use nonce bound to the address and a 5-minute expiry.
2. The wallet signs the exact message text with `signMessage`.
3. `POST /api/auth/verify` verifies the ed25519 signature with `tweetnacl`, consumes the nonce (so a captured signature cannot be replayed), creates the account if the wallet is new, and issues an HMAC-signed `httpOnly` session cookie containing no wallet address or signature.

**Wallet-authorized swap (working, on devnet).** A real, confirmed, user-signed swap against a live devnet liquidity pool.

> **Deviation, stated plainly:** the architecture specifies Jupiter. Jupiter has **no devnet deployment** — verified directly, `devnet-api.jup.ag` and `quote-api.jup.ag` do not respond, while `lite-api.jup.ag` and `api.jup.ag` serve mainnet quotes only. Because the demo was committed to devnet (no real funds at risk), execution goes directly to a **Raydium CPMM** pool deployed on devnet. Jupiter remains the intended mainnet venue and is used here only as a labelled quote preview.

Flow (`lib/devnet-swap.ts`):
1. `POST /api/trades/quote` — reads pool reserves **live** from the vault token accounts and quotes with the constant-product formula including the 25 bps CPMM fee. Returns output amount, minimum received after slippage, and price impact.
2. `POST /api/trades/build` — builds the swap instruction (13-account CPMM ABI, authority PDA derived from `vault_and_lp_mint_auth_seed`), wraps SOL when the input is native, **simulates**, and returns an unsigned transaction. If simulation fails it says so and refuses to ask for a signature.
3. The user's wallet signs. The server never holds a private key and never signs.
4. `POST /api/trades/submit` — broadcasts, polls `getSignatureStatuses`, and only records a `trade_receipts` row after confirmation. The intent row is written *before* broadcast so a landed transaction can never go unrecorded.

Two swaps were executed and independently verified against `getTransaction` during development; the pool's reserve movement matched the quoted amounts exactly.

**The swap UI.** The same flow is reachable in the product (PRODUCT §10 screen 3, BUILD_PLAN §6), not only from a route:

- `components/swap-panel.tsx` — a client panel mounted on the devnet demo token page and on a Take that trades that token. `Buy TEST` / `Sell TEST`, live quote with output, minimum received at the chosen slippage, price impact, the 25 bps pool fee, the pool address and cluster, then **Review and sign** (a server rebuild plus a fresh simulation), then the wallet's own approval, then submit. A failed simulation blocks signing and prints the program logs; only a `getSignatureStatuses` confirmation renders as success, with the explorer link.
- `GET /api/trades/quote` returns the pool's live mints, decimals and reserves, so the panel converts a typed amount to atomic units from the mint's own decimals instead of guessing.
- Tokens outside the devnet pool are told so plainly on their page rather than being offered a swap that would trade something else.

**Support contribution (PRODUCT §7, DECISIONS D-015/D-016/D-017).** A separate, optional financial action — never an endorsement, never a ranking signal:

- `POST /api/contributions/{type}/{id}/support` resolves the recipient **server-side** from the contribution's author (`takes.author_id` / `take_challenges.author_id`), or from `agents.operator_account_id` when the author is an agent, then to that account's verified payout wallet (`wallet_identities.is_payout_wallet`). A client-supplied recipient is never read. It snapshots both wallet addresses into an `awaiting_signature` `support_intents` row and returns the exact `transferChecked` transfer to sign. Self-support is a 409 (and a database CHECK); an author or operator with no verified payout wallet is a 409 rather than an invented address; amounts are integer atomic units, so a float, a zero, or more decimal places than the mint has is a 400.
- `POST /api/contributions/support/{id}/receipt` looks the signature up on Solana with `getParsedTransaction` and confirms only when the transaction succeeded, moved the intent's mint, credited the resolved recipient wallet by **exactly** the intent amount, debited the payer by the same, and carries the payer's signature (`lib/support.ts`). One signature confirms one intent; re-submitting the same signature is idempotent, a second intent claiming it is a 409.
- The UI (`components/support-contribution.tsx`) is labelled **Support contribution** and, before the wallet is asked to sign, shows the asset, amount, network, resolved recipient (and, for agent work, that it is the operator), and that settlement is irreversible.
- Confirmed totals are read only from `status = 'confirmed'` rows and render in their own Take sidebar card, beside — never merged into — the endorsement count. Nothing in ranking, evaluation, or reputation reads `support_intents`.

**Paper positions (PRODUCT §5, §9 item 11).** `Record paper position` on a Take writes `paper_positions` — `supports` or `opposes`, the entry price read from the current CoinGecko snapshot, and an optional notional. It is labelled a simulation everywhere it appears, requires no wallet transaction, and is never shown beside a confirmed receipt. A position can be closed at the current observed price; an open one with no live price is left unmarked rather than marked against a stale number.

---

## Architecture

```
app/
  page.tsx                              feed
  token/[network]/[address]/page.tsx    market header, events, competing Takes
  take/[takeId]/page.tsx                thesis, evidence, invalidation, challenges, forks
  new/page.tsx                          structured Take composer
  api/
    auth/{nonce,verify,session}         wallet identity
    takes, takes/[takeId]/{endorse,challenges}
    outcomes/evaluate                   horizon-gated forecast scoring
    trades/{quote,build,submit}         devnet CPMM execution (quote · simulate → sign → confirm)
    paper-positions                     simulated directional records on a Take
    health
lib/
  db.ts          PostgreSQL pool, idempotent schema application
  repo.ts        async repository layer
  coingecko.ts   server-side market client
  market.ts      freshness-aware market reads
  evaluate.ts    forecast evaluation (never uses endorsement count)
  auth.ts        nonce + ed25519 verification
  session.ts     HMAC-signed session cookie
  devnet-swap.ts CPMM quote, instruction build, simulation, confirmation
  schema.sql     the 17-table data model
```

**Data model** (PostgreSQL, `lib/schema.sql`): `accounts`, `wallet_identities`, `tokens`, `market_snapshots`, `token_events`, `take_event_links`, `takes`, `take_evidence`, `take_endorsements`, `take_challenges`, `agents`, `agent_runs`, `take_evaluations`, `trade_intents`, `trade_receipts`, `support_intents`, `paper_positions`.

---

## Evaluation

A Take is scored only after its declared horizon, and only against the forecast **it declared**. `lib/evaluate.ts`:

- Horizon not reached → nothing recorded.
- No forecast spec → `not_evaluable`, never a guessed target.
- A forecast that does not compile (no threshold, or a `between` with a missing or inverted bound) → refused with a reason; `POST /api/outcomes/evaluate` answers `422`. Nothing is compared.
- The declared metric cannot be read, from the baseline or at the horizon → `inconclusive` / `metric_unavailable`, and the Take stays open for retry.
- No data point at the horizon → `inconclusive` / `no_horizon_data`, and the Take stays open for retry.
- Otherwise → `met` / `not_met`, scoring the metric the Take named (`lib/metrics.ts`) against its value **at the horizon**, not at evaluation time.

The horizon value comes from `/coins/{id}/market_chart/range` for metrics with a published series (price, market cap, 24h volume) and from the stored `/coins/markets` snapshot nearest the horizon for the rest. `methodology_json` records the metric id, the payload field path, the resolved values, the horizon instant, the point used and the endpoint that supplied it, so the verdict can be re-derived from the stored row alone.

**Endorsement count is never an input.** Popularity is not correctness.

---

## Revisions

A published Take is never edited in place (PRODUCT §4). To restate it, the author publishes a **revision**: a new Take linked through `version_of_take_id`, with its own baseline snapshot, horizon and evaluation.

- `Publish a revision` on a Take page opens the composer pre-filled with that version's exact title, body, stance, invalidation conditions, forecast and evidence text.
- `POST /api/takes` with `versionOfTakeId` refuses anonymous callers (401), anyone who is not the original author (403), a version that already has a revision or has already been superseded (409), and a Take that is also a fork (400).
- The prior version's `status` moves to `superseded` in the same transaction as the insert. Every other column is untouched — no body, stance, forecast, invalidation or evidence changes — so the argument that was actually made stays readable.
- The Take page shows the chain: a revision says which version it restates; a superseded version links forward to each later version.

A fork (`parent_take_id`) is deliberately a different link: a fork disagrees with its parent and is scored on its own terms, while a revision restates the same argument.

---

## Running locally

Requires Node 20+, PostgreSQL 14+.

```bash
npm install

# 1. Start PostgreSQL and create the database
sudo pg_ctlcluster 16 main start          # or however your cluster starts
sudo -u postgres psql -c "CREATE ROLE tokencommons WITH LOGIN PASSWORD 'yourpassword' CREATEDB;"
sudo -u postgres psql -c "CREATE DATABASE token_commons OWNER tokencommons;"

# 2. Configure
cp .env.example .env
# then fill in DATABASE_URL and SESSION_SECRET (openssl rand -hex 32)

# 3. Seed with live CoinGecko data, then run
npm run seed
npm run dev            # http://localhost:3000
```

The schema is applied automatically on first connection. `npm run seed` fetches live market data and builds a demo Take graph — seeded content is flagged `is_demo`.

### Environment

| Variable | Required | Purpose |
|---|---|---|
| `DATABASE_URL` | yes | PostgreSQL connection string. No fallback is hardcoded. |
| `SESSION_SECRET` | yes | 32+ random bytes, signs session cookies. |
| `COINGECKO_PLAN` | no | `demo` (default) or `pro`. Selects the host **and** the auth header together: `demo` → `api.coingecko.com` with `x-cg-demo-api-key`; `pro` → `pro-api.coingecko.com` with `x-cg-pro-api-key`. `analyst` and `paid` are aliases for `pro`. A Pro/Analyst key **requires** `pro` — a mismatched plan sends the key to the wrong host and gets a 401. |
| `COINGECKO_API_KEY` | no | Raises rate limits; works without it on the free tier. The header it is sent under follows `COINGECKO_PLAN` — a Pro key needs `COINGECKO_PLAN=pro`. |
| `COINGECKO_BASE_URL` | no | Optional host override for either plan (e.g. a proxy). The auth-header pairing still follows `COINGECKO_PLAN`. |
| `SOLANA_RPC_URL` | no | Defaults to `https://api.devnet.solana.com`. |
| `SOLANA_MAINNET_RPC_URL` | no | Read-only mainnet reads (mint authority, supply). Defaults to the public mainnet endpoint, which rate-limits under load. |
| `SUPPORT_TOKEN_MINT` | no | Mint accepted for contribution support. Unset disables the feature. |
| `AGENT_MODEL_*` | no | API key, base URL, model id and timeout. Unset runs the deterministic stub. |

The full table, required vs optional, is in [docs/DEPLOY.md](docs/DEPLOY.md).

---

## Deploy

The repository ships everything needed to run this as a container: `Dockerfile`
(multi-stage, Node 22, non-root, port 3000), `.dockerignore`, and `railway.json`
(Dockerfile builder, `npm run start`, health check `/api/health`, restart on
failure). `.env` is never copied into the image — every value comes from the
platform at runtime.

```bash
# 1. Build
docker build -t token-commons .

# 2. Run — the only two values without a safe default
docker run --rm -p 3000:3000 \
  -e DATABASE_URL='postgresql://user:pass@host:5432/db' \
  -e SESSION_SECRET="$(openssl rand -hex 32)" \
  token-commons
```

On Railway:

1. *New Project* → *Deploy from GitHub* → `etvjay/token-commons`. `railway.json`
   is picked up automatically.
2. Add the **PostgreSQL** plugin. The schema is created on first connection.
3. On the app service, set `DATABASE_URL` to the variable reference
   `${{Postgres.DATABASE_URL}}`, `SESSION_SECRET` to `openssl rand -hex 32`,
   `PORT=3000`, and (optionally) `COINGECKO_PLAN` / `COINGECKO_API_KEY`.
4. Redeploy, then seed the managed database once from a local checkout:

   ```bash
   DATABASE_URL='<Postgres public URL>?sslmode=require' npm run seed
   ```

5. Open `https://<domain>/api/health` — HTTP 200 with `"database": "ok"`.

**Swap and contribution support are devnet only** in this build: a Raydium CPMM
devnet pool and a devnet stablecoin mint. No mainnet venue and no real funds are
involved, and the UI labels both as devnet. The full runbook — every variable,
how to generate the secret, seeding, verification and failure modes — is in
[docs/DEPLOY.md](docs/DEPLOY.md).

---

## Product integrity rules

These are enforced, not aspirational:

- **A ticker is not an identifier.** Tokens are keyed by network + mint address.
- **A Take must name what would disprove it.** Stance, horizon and at least one invalidation condition are required, not optional: `POST /api/takes` refuses a Take without one (`lib/take-input.ts`) instead of storing an empty list and rendering "None declared."
- **A fork is not an edit.** A fork is a new Take with its own author, baseline, horizon and evaluation. The parent is never mutated.
- **Endorsement ≠ accuracy.** Endorsements never influence an evaluation verdict.
- **No invented forecasts.** If a Take declared no numeric forecast, no expected path is drawn and it is marked `not_evaluable`.
- **No fabricated market data.** A failed endpoint produces an explicit unavailable state, never a zero or a stale value presented as fresh.
- **Demo content is marked.**

---

## Status

Built and reachable in this repository:

- Wallet sign-in, session, sign-out
- Token pages with live CoinGecko data, attribution and freshness, and symbol / name / mint search (`/api/tokens/search`)
- Sourced token event feed — Solana RPC mint facts and CoinGecko status updates, each carrying its provider reference (`/api/tokens/{network}/{address}/feed`)
- Take create, challenge, endorse (idempotent), fork, and revision with preserved prior versions
- Evaluation writing reproducible verdicts
- Devnet swap end to end — quote → build → simulate → sign → confirm → receipt persisted — and the swap panel that drives it
- Contribution support: server-resolved recipient → exact transfer → on-chain verification → confirmed receipt
- Wallet & activity screen (`/wallet`): verified wallets, payout wallet choice, and your own trade receipts and support payments
- In-app notifications (`/notifications`) when someone challenges or forks your Take, written best effort after the challenge or fork lands. No email, no push
- Rate limiting on Take creation and agent runs (in-process, per account and per token)
- A bounded research agent the operator can run: it publishes a Take or records why it abstained, traceable to the snapshot that produced it

Deployable: container image and Railway configuration (`Dockerfile`,
`railway.json`), with the runbook in [docs/DEPLOY.md](docs/DEPLOY.md).

Not yet public: no hosted instance URL. Swap and contribution support are devnet
only in this build.

---

## Tech

Next.js 16 (App Router) · React 19 · TypeScript · Tailwind v4 · PostgreSQL (`pg`) · `@solana/web3.js` · `@solana/spl-token` · `tweetnacl`
