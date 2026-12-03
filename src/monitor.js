'use strict';
/**
 * PoolPilot monitor: risk-deterioration detection between consecutive scans.
 *
 * The watchlist is the 8 lowest-risk pools from the latest scan. Each new scan is diffed
 * against the stored snapshot of ALL scored pools (so deterioration in a held pool is caught
 * even if it falls out of the safest-8), and deterioration events are appended to
 * logs/alerts.jsonl:
 *   LIQUIDITY_DROP  reserve fell >= 30% since the previous scan
 *   RISK_JUMP       risk score rose >= 15 points
 *   PRICE_CRASH     price fell >= 25%
 *   VOLUME_SPIKE    24h volume rose >= 150% (exit-rush / wash signature)
 *   NEW_ENTRY       pool entered the safest-8 watchlist for the first time
 * Every alert carries before/after evidence and a `held` flag when the pool is in the
 * paper portfolio, plus `simulated` when it came from a demo shock rather than market data.
 *
 * This module also owns the JSONL logs: alerts, decisions (logs/decisions.jsonl) and the
 * agent cycle log (logs/agent.jsonl), and the snapshot state file (data/state.json).
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const STATE_FILE = path.join(ROOT, 'data', 'state.json');
const ALERTS_FILE = path.join(ROOT, 'logs', 'alerts.jsonl');
const DECISIONS_FILE = path.join(ROOT, 'logs', 'decisions.jsonl');
const AGENT_LOG_FILE = path.join(ROOT, 'logs', 'agent.jsonl');

const THRESHOLDS = { liquidityDropPct: -30, riskJumpPts: 15, priceCrashPct: -25, volumeSpikePct: 150 };

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); }
  catch (_) { return { snapshot: {}, watchlist: [], lastScan: null }; }
}

function saveState(state) {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

function appendJsonl(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(obj) + '\n');
}

function readJsonl(file, limit = 100) {
  try {
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
    return lines.slice(-limit).map((l) => JSON.parse(l)).reverse();
  } catch (_) { return []; }
}

const pctChange = (from, to) => (from === null || from === undefined || !from || to === null || to === undefined ? null : ((to - from) / Math.abs(from)) * 100);
const money = (v) => (v === null || v === undefined ? 'n/a' : '$' + Math.round(v).toLocaleString('en-US'));

/**
 * Diff the new scored set against the stored snapshot.
 * heldPools: Set of poolAddresses currently held in the paper portfolio.
 * Returns { alerts, watchlist } and persists state + alerts.
 */
function diffAndAlert(scored, { watchlistSize = 8, simulated = false, heldPools = new Set() } = {}) {
  const state = loadState();
  const prev = state.snapshot || {};
  const prevWatch = new Set((state.watchlist || []).map((w) => w.poolAddress));
  const watchlist = scored.slice(0, watchlistSize); // scored is safest-first
  const now = new Date().toISOString();
  const alerts = [];

  for (const t of scored) {
    const p = prev[t.poolAddress];
    const held = heldPools.has(t.poolAddress);
    if (!p) {
      if (watchlist.includes(t) && Object.keys(prev).length > 0 && !prevWatch.has(t.poolAddress)) {
        alerts.push({
          at: now, type: 'NEW_ENTRY', severity: 'info', symbol: t.symbol, poolAddress: t.poolAddress, held, simulated,
          evidence: `Entered the safest-8 watchlist at #${watchlist.indexOf(t) + 1} with risk ${t.risk}/100 (reserve ${money(t.reserveUsd)}, 24h volume ${money(t.volumeUsd.h24)}).`,
        });
      }
      continue;
    }
    const liqPct = pctChange(p.reserveUsd, t.reserveUsd);
    if (liqPct !== null && liqPct <= THRESHOLDS.liquidityDropPct) {
      alerts.push({
        at: now, type: 'LIQUIDITY_DROP', severity: 'high', symbol: t.symbol, poolAddress: t.poolAddress, held, simulated,
        evidence: `Reserve fell ${liqPct.toFixed(1)}% (${money(p.reserveUsd)} -> ${money(t.reserveUsd)}) since ${p.at}. Liquidity leaving is the classic pre-rug / abandonment signal.`,
      });
    }
    if (typeof p.risk === 'number' && t.risk - p.risk >= THRESHOLDS.riskJumpPts) {
      alerts.push({
        at: now, type: 'RISK_JUMP', severity: 'high', symbol: t.symbol, poolAddress: t.poolAddress, held, simulated,
        evidence: `Risk score jumped ${p.risk} -> ${t.risk} (+${t.risk - p.risk} pts) since ${p.at}.`,
      });
    }
    const pricePct = pctChange(p.priceUsd, t.priceUsd);
    if (pricePct !== null && pricePct <= THRESHOLDS.priceCrashPct) {
      alerts.push({
        at: now, type: 'PRICE_CRASH', severity: 'high', symbol: t.symbol, poolAddress: t.poolAddress, held, simulated,
        evidence: `Price fell ${pricePct.toFixed(1)}% ($${p.priceUsd} -> $${t.priceUsd}) since ${p.at}.`,
      });
    }
    const volPct = pctChange(p.volumeH24, t.volumeUsd.h24);
    if (volPct !== null && volPct >= THRESHOLDS.volumeSpikePct) {
      alerts.push({
        at: now, type: 'VOLUME_SPIKE', severity: 'medium', symbol: t.symbol, poolAddress: t.poolAddress, held, simulated,
        evidence: `24h volume spiked ${volPct.toFixed(1)}% (${money(p.volumeH24)} -> ${money(t.volumeUsd.h24)}) since ${p.at}.`,
      });
    }
  }

  const snapshot = {};
  for (const t of scored) {
    snapshot[t.poolAddress] = { at: now, priceUsd: t.priceUsd, reserveUsd: t.reserveUsd, volumeH24: t.volumeUsd.h24, risk: t.risk };
  }
  state.snapshot = snapshot;
  state.watchlist = watchlist.map((t) => ({ poolAddress: t.poolAddress, symbol: t.symbol, risk: t.risk, band: t.band }));
  state.lastScan = now;
  saveState(state);

  for (const a of alerts) appendJsonl(ALERTS_FILE, a);
  return { alerts, watchlist: state.watchlist };
}

function logDecision(entry) { appendJsonl(DECISIONS_FILE, entry); }
function logAgentCycle(entry) { appendJsonl(AGENT_LOG_FILE, { at: new Date().toISOString(), ...entry }); }

module.exports = {
  diffAndAlert, logDecision, logAgentCycle, loadState, readJsonl,
  ALERTS_FILE, DECISIONS_FILE, AGENT_LOG_FILE, THRESHOLDS,
};
