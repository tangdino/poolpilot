'use strict';
/**
 * PoolPilot PAPER portfolio — simulated money only.
 *
 * There is no wallet, no keypair and no transaction anywhere in this module: a "position" is a
 * bookkeeping record that says "if we had put $X of paper money into this pool at price P, it
 * would now be worth $Y". State persists to data/portfolio.json so the agent can build a track
 * record across cycles and restarts.
 *
 * Mechanics:
 *   - Starts with $10,000 paper cash.
 *   - Selection (openPositions): qualifying pools = price known, reserve >= $10k, risk <= 70.
 *     Up to 4 lowest-risk pools; 90% of available cash is deployed, weighted by (101 - risk)
 *     so safer pools get larger allocations. Entry price / risk / reserve are recorded with a
 *     written rationale.
 *   - A position tracks a remaining `fraction` (1.0 at entry). REDUCE sells half of what
 *     remains; EXIT sells everything left. Proceeds return to paper cash and the gain/loss on
 *     the sold slice is realised into realizedPnl. Cost basis is tracked pro-rata.
 *   - Mark-to-market uses the latest observed price stored on the position each cycle.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const FILE = path.join(ROOT, 'data', 'portfolio.json');

const STARTING_CASH = 10_000;
const MAX_POSITIONS = 4;
const DEPLOY_FRACTION = 0.9;
const MIN_RESERVE_USD = 10_000;
const MAX_ENTRY_RISK = 70;

function freshPortfolio() {
  return {
    paper: true,
    notice: 'PAPER PORTFOLIO — simulated funds only. No wallet, no real money, no on-chain transactions.',
    currency: 'USD',
    startingCash: STARTING_CASH,
    cash: STARTING_CASH,
    realizedPnl: 0,
    positions: [],
    closed: [],
    createdAt: new Date().toISOString(),
    updatedAt: null,
  };
}

function loadPortfolio() {
  try {
    const p = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (p && Array.isArray(p.positions)) return p;
  } catch (_) { /* fall through */ }
  return freshPortfolio();
}

function savePortfolio(p) {
  p.updatedAt = new Date().toISOString();
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(p, null, 2));
}

const priceRatio = (pos, price) => (pos.entryPrice > 0 && price ? price / pos.entryPrice : 1);

/** Current paper value of the still-held slice of a position at a given price. */
function positionValue(pos, price) {
  return pos.initialNotional * pos.fraction * priceRatio(pos, price ?? pos.lastPrice);
}

function positionUnrealized(pos, price) {
  return positionValue(pos, price) - pos.initialNotional * pos.fraction;
}

/**
 * Open initial positions from the scored set if the book is empty.
 * Returns the list of OPEN log entries created (may be empty, with a reason on the cycle log).
 */
function openPositions(p, scored, at) {
  const opened = [];
  if (p.positions.length > 0 || p.cash < 100) return opened;
  const qualifying = scored
    .filter((t) => t.priceUsd > 0 && (t.reserveUsd || 0) >= MIN_RESERVE_USD && t.risk <= MAX_ENTRY_RISK)
    .slice(0, MAX_POSITIONS);
  if (!qualifying.length) return opened;
  const deploy = p.cash * DEPLOY_FRACTION;
  const weights = qualifying.map((t) => 101 - t.risk);
  const wSum = weights.reduce((a, b) => a + b, 0);
  qualifying.forEach((t, i) => {
    const notional = Math.round((deploy * weights[i] / wSum) * 100) / 100;
    if (notional < 50) return;
    const pos = {
      poolAddress: t.poolAddress, symbol: t.symbol, pairName: t.pairName,
      openedAt: at, entryPrice: t.priceUsd, entryRisk: t.risk, entryReserve: t.reserveUsd,
      initialNotional: notional, fraction: 1, realizedPnl: 0, status: 'open',
      lastPrice: t.priceUsd, lastRisk: t.risk, lastReserve: t.reserveUsd,
      rationale: `Qualifying pool: risk ${t.risk}/100 (${t.band}), reserve $${Math.round(t.reserveUsd).toLocaleString('en-US')} >= $${MIN_RESERVE_USD.toLocaleString('en-US')} minimum; risk-weighted share of the paper book.`,
    };
    p.cash = Math.round((p.cash - notional) * 100) / 100;
    p.positions.push(pos);
    const fmtP = (v) => '$' + (v < 0.01 ? Number(v.toPrecision(3)) : Number(v.toFixed(4)));
    opened.push({
      at, action: 'OPEN', rule: 'initial_allocation', symbol: t.symbol, poolAddress: t.poolAddress,
      evidence: `Opened PAPER position of $${notional.toLocaleString('en-US')} at ${fmtP(t.priceUsd)} (risk ${t.risk}/100, reserve $${Math.round(t.reserveUsd).toLocaleString('en-US')}). ${pos.rationale}`,
    });
  });
  return opened;
}

/**
 * Apply a REDUCE or EXIT decision to a position at the current observed record.
 * Returns a human-readable execution note. Mutates the portfolio.
 */
function applyDecision(p, pos, action, cur) {
  const ratio = priceRatio(pos, cur.priceUsd);
  const sellFraction = action === 'EXIT' ? pos.fraction : pos.fraction / 2;
  const proceeds = pos.initialNotional * sellFraction * ratio;
  const basis = pos.initialNotional * sellFraction;
  const gain = proceeds - basis;
  pos.fraction = Math.round((pos.fraction - sellFraction) * 1e6) / 1e6;
  pos.realizedPnl = Math.round((pos.realizedPnl + gain) * 100) / 100;
  p.realizedPnl = Math.round((p.realizedPnl + gain) * 100) / 100;
  p.cash = Math.round((p.cash + proceeds) * 100) / 100;
  const fmtP = (v) => '$' + (v < 0.01 ? Number(v.toPrecision(3)) : Number(v.toFixed(4)));
  const note = `Sold ${(sellFraction * 100).toFixed(0)}% of the original PAPER position at ${fmtP(cur.priceUsd)} (${ratio >= 1 ? '+' : ''}${((ratio - 1) * 100).toFixed(1)}% vs entry ${fmtP(pos.entryPrice)}): proceeds $${proceeds.toFixed(2)}, realised ${gain >= 0 ? '+' : ''}$${gain.toFixed(2)}.`;
  if (action === 'EXIT' || pos.fraction <= 0) {
    pos.status = 'closed';
    pos.closedAt = new Date().toISOString();
    pos.exitPrice = cur.priceUsd;
    p.positions = p.positions.filter((x) => x !== pos);
    p.closed.push(pos);
  }
  return note;
}

/** Mark every open position to the latest scored record (if the pool was in this scan). */
function markToMarket(p, scoredByPool) {
  for (const pos of p.positions) {
    const cur = scoredByPool.get(pos.poolAddress);
    if (!cur) continue;
    pos.lastPrice = cur.priceUsd;
    pos.lastRisk = cur.risk;
    pos.lastReserve = cur.reserveUsd;
  }
}

function summarize(p) {
  const positionsValue = p.positions.reduce((s, pos) => s + positionValue(pos), 0);
  const unrealized = p.positions.reduce((s, pos) => s + positionUnrealized(pos), 0);
  const equity = p.cash + positionsValue;
  return {
    cash: Math.round(p.cash * 100) / 100,
    positionsValue: Math.round(positionsValue * 100) / 100,
    equity: Math.round(equity * 100) / 100,
    realizedPnl: Math.round(p.realizedPnl * 100) / 100,
    unrealizedPnl: Math.round(unrealized * 100) / 100,
    totalPnl: Math.round((equity - p.startingCash) * 100) / 100,
    totalPnlPct: Math.round(((equity / p.startingCash) - 1) * 10000) / 100,
    openPositions: p.positions.length,
    closedPositions: p.closed.length,
  };
}

module.exports = {
  loadPortfolio, savePortfolio, openPositions, applyDecision, markToMarket, summarize,
  positionValue, positionUnrealized, STARTING_CASH, FILE,
};
