# PoolPilot — 3-minute demo script

Goal: show an *autonomous risk agent* doing the job of a liquidity-risk co-pilot — scoring the
risk of Solana pools transparently, flying a paper portfolio, and cutting positions by written
rules the moment liquidity deteriorates — all on CoinGecko data.

## Before recording
- `cd poolpilot && cp .env.example .env` (paste the Analyst key for the live run; the demo
  also works keyless — new_pools is keyless, trending_pools is best-effort).
- Clear old runtime output for a clean story: `rm -f logs/*.jsonl data/state.json data/portfolio.json`.

## Script (≈3 min)

**0:00–0:25 — The problem (voiceover over the empty dashboard)**
"Every day, thousands of new Solana pools open. Some are fine — some lose 70% of their
liquidity in an hour and take everyone still inside with them. Humans can't watch them all.
PoolPilot can: it's a risk co-pilot that scores every pool, holds a paper book of the safest
ones, and exits by rule when a pool starts to die."

**0:25–0:55 — The agent opens its paper book**
- Terminal: `npm run agent -- --cycles 1`
- Show the cycle lines: live CoinGecko scan (plan/keyless noted), 40 pools risk-scored, then
  four `OPEN` lines — $10,000 of *paper* money deployed across the lowest-risk qualifying
  pools, weighted by safety, each with its rationale.
- Point out: "Paper only — no wallet, no transactions. The bookkeeping is the product."

**0:55–1:40 — The dashboard: transparent risk**
- `npm start`, open http://localhost:4319 — "Data by CoinGecko API" in the header, the
  PAPER TRADING badge next to it.
- Portfolio panel: equity, cash, realised/unrealised P&L, the four positions with entry vs
  current risk.
- Risk table: click the riskiest pool — walk the six factor bars (thin liquidity 30,
  volatility 20, age 15, churn 15, sell pressure 12, trader base 8), each with its evidence
  line. "Every point of risk is traceable to a CoinGecko metric. No black box."

**1:40–2:35 — The shock: the co-pilot earns its keep**
- Click **"⚠ Simulate liquidity shock"** (clearly labelled simulated: it re-prices two held
  pools with −70% reserve, −55% price, ×2.2 sells against the stored snapshot).
- Alert log lights up: LIQUIDITY_DROP, RISK_JUMP, PRICE_CRASH — all flagged HELD.
- Decision log: `EXIT … [liquidity_crash]` for both shocked pools, with the before/after
  evidence and the execution line — proceeds back to paper cash, loss realised, position
  closed. The untouched pools get HOLD.
- Portfolio panel: equity steps down honestly — the loss is *shown*, not hidden; the point is
  the book got out at −55% instead of riding to zero.
- "In live operation the same rules fire from real consecutive scans — the demo shock just
  compresses an hour of deterioration into one click."

**2:35–3:00 — Wrap**
- Show `logs/decisions.jsonl` — every OPEN/HOLD/REDUCE/EXIT with rule + evidence: the agent's
  auditable decision diary.
- Show the safest-8 watchlist and the factor table in the README.
- Close: "PoolPilot — it watches the liquidity so you don't have to. Data by CoinGecko API."

## Fallback if live API is unavailable during recording
Run `npm run agent:demo` instead (bundled SAMPLE data, badged as such everywhere): cycle 1
opens the paper book on the sample universe, cycle 2 applies the labelled shock and produces
the same EXIT decisions and portfolio update — the full story, offline.
