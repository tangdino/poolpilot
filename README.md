# 🧭 PoolPilot — Liquidity-Risk Co-Pilot for Solana Pools

**Built for the Superteam × CoinGecko "Long Tail" Hackathon — AI Agents track.**

PoolPilot is an autonomous risk co-pilot for the long tail of Solana liquidity pools. It scans
Solana pools on the CoinGecko Onchain API, scores every pool's **risk** (0–100, higher =
riskier) with a **fully transparent factor model**, flies a **paper portfolio** of the safest
qualifying pools, and — on every monitoring cycle — issues an explicit **HOLD / REDUCE / EXIT**
decision for each position, driven by written rules and logged with its evidence. When
liquidity drains, risk jumps or price crashes, PoolPilot is already out: exits and reduces
update the paper book and realise paper P&L automatically.

**Data by CoinGecko API.**

> **Paper trading only.** The portfolio is simulated bookkeeping. There is no wallet, no
> keypair, no real money and **no on-chain transaction of any kind** anywhere in this project.
> "Buying" a pool means recording its price; "selling" means marking the record closed at the
> then-current price. See *Honest limitations* below.

---

## Dashboard

![PoolPilot dashboard — paper portfolio and pool risk table, live Analyst-plan data](screenshots/dashboard.png)

*Live dashboard from an Analyst-plan run: the simulated $10,000 paper book marked to
market, and the risk table for 60 scanned Solana pools, safest first.*

## Quick start

Requirements: Node.js ≥ 20. **Zero npm dependencies** — nothing to install.

```bash
# 1. (optional) configure an API key — the app also runs keyless, see below
cp .env.example .env        # then paste your CoinGecko key into .env

# 2. dashboard (runs one agent cycle on boot)
npm start                   # -> http://localhost:4319

# 3. or just the agent loop in the terminal
npm run agent -- --cycles 3 --interval 300
```

Offline / demo mode (no network, no key): everything runs end-to-end on a bundled synthetic
dataset that is labelled **SAMPLE DATA** everywhere it appears:

```bash
npm run agent:demo          # 2 sample cycles; cycle 2 applies a labelled simulated shock
npm start                   # then use the "sample data" / "simulate shock" buttons in the UI
```

## How it works

```
CoinGecko Onchain API ──> Scanner ──> Risk engine ──┬──> Monitor ──────> Alert log (logs/alerts.jsonl)
 (Solana pools)                                    ├──> Paper portfolio ─> Decision engine
                                                    │        (data/portfolio.json)   │
                                                    │                                ├─> Decision log (logs/decisions.jsonl)
                                                    └──────── Agent loop log ────────> logs/agent.jsonl
```

1. **Scanner** (`src/coingecko.js`) — fetches Solana `new_pools` (pages 1–2) and, when
   reachable, `trending_pools`, from the CoinGecko Onchain API. Responses are normalised into
   flat pool records: pool & token addresses, price, reserve (liquidity), volumes, buy/sell
   counts, unique traders, price changes (m5–h24), FDV, pool creation time. Includes an
   in-memory cache, request pacing (4.5 s between calls keyless) and exponential backoff on
   HTTP 429.
2. **Risk engine** (`src/risk.js`) — every pool gets a 0–100 risk score from six weighted
   factors, each with raw evidence and a written rationale (table below). The dashboard shows
   the full breakdown for every pool. Bands: 0–25 LOW, 26–50 MODERATE, 51–75 HIGH, 76+ EXTREME.
3. **Paper portfolio** (`src/portfolio.js`) — starts with $10,000 of simulated cash. On the
   first cycle it opens positions in up to 4 qualifying pools (reserve ≥ $10,000, risk ≤ 70),
   deploying 90% of cash weighted by safety (weight ∝ 101 − risk), recording entry price,
   entry risk/reserve and a written rationale per position. State persists to
   `data/portfolio.json`. Positions are marked to market each cycle.
4. **Decision engine** (`src/decisions.js`) — every cycle, every open position gets exactly
   one decision by explicit rules (below). REDUCE sells half of what remains; EXIT sells
   everything. Proceeds return to paper cash; gains/losses on sold slices are realised.
   Every decision — including HOLDs and the initial OPENs — is appended to
   `logs/decisions.jsonl` with the before/after evidence and the rule that fired.
5. **Monitor** (`src/monitor.js`) — each scan is diffed against the previous snapshot of all
   scored pools; risk-deterioration events append alerts to `logs/alerts.jsonl`:
   `LIQUIDITY_DROP` (reserve −30%), `RISK_JUMP` (+15 pts), `PRICE_CRASH` (−25%),
   `VOLUME_SPIKE` (+150%), `NEW_ENTRY` (into the safest-8 watchlist). Alerts on held pools
   are flagged `HELD`.
6. **Agent loop** (`src/agent.js`) — runs scan → risk → monitor → decide cycles and writes a
   human-readable entry per cycle (including the paper book's equity and P&L) to
   `logs/agent.jsonl`.
7. **Dashboard** (`src/server.js`, `public/index.html`) — single page: paper portfolio
   (equity/cash/P&L cards, open positions, closed positions), pool risk table with per-factor
   breakdowns, safest-8 watchlist, decision log, alert log, agent cycle log, and buttons to
   re-run a live cycle, a sample cycle, or a simulated liquidity shock. LIVE vs SAMPLE data
   is badged in the header at all times, next to the "Data by CoinGecko API" attribution.

### Risk factors (weights sum to 100; higher sub-score = riskier)

| Factor | Weight | What it measures |
|---|---|---|
| Thin liquidity | 30 | Reserve in USD, inverse log scale ($1k → ~100 risk, $1M+ → ~0) — thin pools are cheap to rug and expensive to exit |
| Price volatility | 20 | Weighted magnitude of m5/h1/h6/h24 price changes — violent moves either way signal an unstable pool |
| Young pool age | 15 | Minutes-old pools carry the highest mortality; a week of survival de-risks materially |
| Volume / liquidity churn | 15 | 24h volume ÷ reserve: frantic churn (wash trading / exit rush) *and* dead pools (no exit) are both risky; a healthy middle scores lowest |
| Sell pressure | 12 | Sells as a share of 24h transactions — one-sided selling is deterioration in progress |
| Fragile trader base | 8 | Unique 24h traders, inverse log scale — a pool held up by a few wallets collapses when one leaves |

### Decision rules (evaluated in this order; first match wins)

| Decision | Rule | Trigger |
|---|---|---|
| EXIT | `risk_extreme` | Current risk score ≥ 80 |
| EXIT | `liquidity_crash` | Reserve fell ≥ 50% since the previous cycle |
| EXIT | `price_collapse_since_entry` | Price fell ≥ 40% vs entry price |
| REDUCE | `risk_rising_since_entry` | Risk score up ≥ 15 pts vs entry |
| REDUCE | `liquidity_draining` | Reserve fell ≥ 30% since the previous cycle |
| REDUCE | `price_drawdown_since_entry` | Price fell ≥ 20% vs entry price |
| REDUCE | `risk_elevated` | Current risk score ≥ 65 |
| HOLD | `within_tolerances` | None of the above |

A REDUCE that would leave a stub position (< 26% of the original) is upgraded to an EXIT —
dust positions are not worth monitoring.

## How the CoinGecko API is used

PoolPilot is built entirely on the **CoinGecko Onchain API** (GeckoTerminal data):

- `GET /api/v3/onchain/networks/solana/new_pools` — the pool universe: newest Solana pools
  with reserve, volume, transaction counts, unique traders, price changes and creation time.
  **Keyless caveat (verified live):** this endpoint works without a key only *without* the
  `include=` parameter; token symbols are then parsed from pool names. The client requests
  `include=base_token,quote_token` only when a key is configured.
- `GET /api/v3/onchain/networks/solana/trending_pools` — best-effort enrichment; key-gated on
  the free tier in most checks (it intermittently answers keyless), so the scanner treats it
  as optional and degrades gracefully either way.
- With an Analyst key (`.env`: `COINGECKO_API_KEY` + `COINGECKO_API_PLAN=pro`) the client
  switches to `https://pro-api.coingecko.com` with the `x-cg-pro-api-key` header and faster
  pacing. The key is read from `.env` only, `.env` is git-ignored, and only `.env.example`
  ships. **A leaked key disqualifies the hackathon entry** — keep it out of the repo.

If every live call fails (offline, rate-limited), the agent falls back to the bundled sample
dataset and says so — in the logs, the API responses and the dashboard badge.

## How Solana is involved

The entire pool universe is **Solana** liquidity pools (Raydium/Orca/pump.fun-style pairs as
indexed by CoinGecko's Onchain API): pool addresses, base/quote token addresses, reserves and
flow are Solana on-chain data served by the API. PoolPilot *reads* that data and reasons over
it. It deliberately does **not** transact: no wallet, no swaps, no signatures — the portfolio
is a simulation layered on top of real Solana market data.

## Honest limitations

- **Paper trading is simulated.** No real funds are ever at risk, no order could actually be
  filled at the recorded prices, and no slippage, fees or failed-exit scenarios are modelled.
  Realised "P&L" is arithmetic on API prices, nothing more.
- **Keyless coverage is partial.** Without an Analyst key, the universe is the newest-pool
  firehose (two pages ≈ 40 pools); per-token and per-pool detail endpoints are key-gated, so
  risk factors use only what the pool list payload carries. Unique-trader *trend* is not in
  the payload — the monitor reconstructs change over time from its own snapshots instead.
- **Cycle-to-cycle deltas need consecutive cycles.** Liquidity-drop and risk-jump rules
  compare against the previous scan; a single cold-start cycle can only HOLD/OPEN.
- **The risk model is a heuristic**, published in full above — it is a triage tool, not a
  guarantee. A LOW-risk pool can still go to zero.
- **The demo shock is synthetic** and always labelled `simulated` in logs, alerts and the UI;
  it exists to prove the decision path end-to-end on demand.

## Repository layout

```
src/coingecko.js   CoinGecko Onchain client (cache, pacing, backoff, keyless/pro modes)
src/risk.js        Transparent risk-scoring engine (6 factors, evidence per factor)
src/portfolio.js   Paper portfolio: selection, allocation, mark-to-market, REDUCE/EXIT execution
src/decisions.js   Rule-based HOLD / REDUCE / EXIT decision engine
src/monitor.js     Snapshot diffing, alert log, decision log, agent log, state
src/agent.js       Agent loop + CLI (--sample, --shock, --cycles, --interval)
src/server.js      Dashboard server (stdlib http, port 4319)
public/index.html  Single-page dashboard
data/              sample-pools.json (bundled demo data) + runtime state (git-ignored)
logs/              alerts.jsonl, decisions.jsonl, agent.jsonl (git-ignored, regenerated)
```
