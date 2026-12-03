'use strict';
/**
 * PoolPilot risk engine — deliberately transparent, the mirror image of TailScout's quality
 * score: here 0 = safest, 100 = most dangerous. Every pool gets a RISK score built from six
 * weighted factors that are all measurable from the keyless CoinGecko Onchain pool payload.
 * Each factor returns its raw evidence, a 0-100 sub-score (higher = riskier), its weight, its
 * weighted contribution, and a plain-English reason. No black box.
 *
 *   thinLiquidity  30  reserve depth, inverse log scale ($1k -> ~100 risk, $1M+ -> ~0)
 *   volatility     20  magnitude of m5/h1/h6/h24 price changes — violent moves either way
 *   youngAge       15  pool age: minutes-old pools carry the highest mortality/rug risk
 *   churn          15  24h volume / reserve: frantic churn (wash/exit rush) AND dead pools
 *                      (no volume = no exit) are both risky; a healthy middle scores lowest
 *   sellPressure   12  sells share of 24h transactions — one-sided selling is deterioration
 *   traderBase      8  unique 24h traders, inverse log scale — few independent traders = fragile
 */

const clamp01 = (x) => Math.max(0, Math.min(1, x));
const logScore = (value, floor, ceil) => {
  if (value === null || value === undefined || value <= 0) return 0;
  return clamp01((Math.log10(value) - Math.log10(floor)) / (Math.log10(ceil) - Math.log10(floor)));
};
const fmtUsd = (v) => (v === null || v === undefined ? 'n/a' : '$' + Math.round(v).toLocaleString('en-US'));
const fmtPct = (v) => (v === null || v === undefined ? 'n/a' : `${v > 0 ? '+' : ''}${v.toFixed(1)}%`);

function factorThinLiquidity(r) {
  const s = 1 - logScore(r.reserveUsd, 1_000, 1_000_000);
  return { score: s * 100, evidence: `reserve ${fmtUsd(r.reserveUsd)}`, reason: 'Thin reserves mean heavy slippage on exit and cheap rug conditions: removing a small pool costs an insider almost nothing.' };
}

function factorVolatility(r) {
  const pc = r.priceChangePct || {};
  const mag = 0.2 * Math.abs(pc.m5 ?? 0) * 4 + 0.3 * Math.abs(pc.h1 ?? 0) + 0.3 * Math.abs(pc.h6 ?? 0) + 0.2 * Math.abs(pc.h24 ?? 0);
  const s = clamp01(mag / 90);
  return {
    score: s * 100,
    evidence: `price change m5 ${fmtPct(pc.m5)}, h1 ${fmtPct(pc.h1)}, h6 ${fmtPct(pc.h6)}, h24 ${fmtPct(pc.h24)} (weighted move ${mag.toFixed(1)}%)`,
    reason: 'Violent price movement in either direction signals an unstable pool where exits happen into air pockets.',
  };
}

function factorYoungAge(r) {
  if (r.ageHours === null || r.ageHours === undefined) return { score: 60, evidence: 'pool creation time unknown', reason: 'Unknown age earns a cautious high-risk score.' };
  const s = 1 - clamp01(Math.log10(1 + r.ageHours) / Math.log10(1 + 168));
  return { score: s * 100, evidence: `pool age ${r.ageHours}h (created ${r.createdAt || 'unknown'})`, reason: 'Most pool deaths and rugs happen in the first hours; a week of survival materially de-risks a pool.' };
}

function factorChurn(r) {
  if (!r.reserveUsd || r.volumeUsd.h24 === null || r.volumeUsd.h24 === undefined) {
    return { score: 55, evidence: 'reserve or 24h volume missing', reason: 'Missing turnover data earns a cautious mid-high score.' };
  }
  const ratio = r.volumeUsd.h24 / r.reserveUsd;
  // Piecewise on log10(ratio): dead (<0.02) 80 -> healthy (0.3..3) ~15 -> frantic (>20) 95.
  const lr = Math.log10(Math.max(ratio, 1e-4));
  let s;
  if (lr <= -1.7) s = 0.8;                                        // essentially no turnover: cannot exit
  else if (lr <= -0.5) s = 0.8 - (lr + 1.7) / 1.2 * 0.65;          // warming up
  else if (lr <= 0.5) s = 0.15;                                    // healthy two-sided flow
  else if (lr <= 1.3) s = 0.15 + (lr - 0.5) / 0.8 * 0.55;           // hot
  else s = Math.min(0.97, 0.7 + (lr - 1.3) * 0.3);                 // frantic churn / exit rush
  return {
    score: s * 100,
    evidence: `24h volume ${fmtUsd(r.volumeUsd.h24)} vs reserve ${fmtUsd(r.reserveUsd)} (turnover ${ratio.toFixed(2)}x/day)`,
    reason: 'Turnover far above the reserve usually means wash trading or a rush for the exit; near-zero turnover means there is no exit at all.',
  };
}

function factorSellPressure(r) {
  const buys = r.tx.h24.buys, sells = r.tx.h24.sells;
  if (buys === null || buys === undefined || sells === null || sells === undefined || buys + sells === 0) {
    return { score: 50, evidence: 'buy/sell counts unavailable', reason: 'Unknown flow balance earns a neutral-risk score.' };
  }
  const share = sells / (buys + sells);
  const s = clamp01((share - 0.35) / 0.4);
  return {
    score: s * 100,
    evidence: `24h txs: ${buys.toLocaleString('en-US')} buys vs ${sells.toLocaleString('en-US')} sells (sell share ${(share * 100).toFixed(1)}%)`,
    reason: 'When sells dominate transactions, holders are leaving faster than buyers arrive — the pool is deteriorating.',
  };
}

function factorTraderBase(r) {
  const traders = r.tx.h24.uniqueTraders;
  if (traders === null || traders === undefined) return { score: 60, evidence: 'unique trader count unavailable', reason: 'Unknown trader base earns a cautious high-risk score.' };
  const s = 1 - logScore(traders, 5, 5_000);
  const txCount = (r.tx.h24.buys || 0) + (r.tx.h24.sells || 0);
  return {
    score: s * 100,
    evidence: `${traders.toLocaleString('en-US')} unique traders across ${txCount.toLocaleString('en-US')} txs in 24h`,
    reason: 'A pool held up by a handful of wallets can collapse when one leaves; a broad trader base is harder to fake and slower to vanish.',
  };
}

const FACTORS = [
  { key: 'thinLiquidity', label: 'Thin liquidity', weight: 30, fn: factorThinLiquidity },
  { key: 'volatility', label: 'Price volatility', weight: 20, fn: factorVolatility },
  { key: 'youngAge', label: 'Young pool age', weight: 15, fn: factorYoungAge },
  { key: 'churn', label: 'Volume / liquidity churn', weight: 15, fn: factorChurn },
  { key: 'sellPressure', label: 'Sell pressure', weight: 12, fn: factorSellPressure },
  { key: 'traderBase', label: 'Fragile trader base', weight: 8, fn: factorTraderBase },
];

function scoreRisk(r) {
  const factors = FACTORS.map(({ key, label, weight, fn }) => {
    const f = fn(r);
    return { key, label, weight, score: Math.round(f.score), contribution: Math.round((f.score * weight) / 100), evidence: f.evidence, reason: f.reason };
  });
  const risk = factors.reduce((sum, f) => sum + f.contribution, 0);
  const band = risk <= 25 ? 'LOW' : risk <= 50 ? 'MODERATE' : risk <= 75 ? 'HIGH' : 'EXTREME';
  return { ...r, risk, band, factors };
}

/** Lowest risk first — PoolPilot's "safest first" ordering. */
function scoreAll(records) {
  return records.map(scoreRisk).sort((a, b) => a.risk - b.risk);
}

module.exports = { scoreRisk, scoreAll, FACTORS };
