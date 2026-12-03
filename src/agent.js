'use strict';
/**
 * PoolPilot agent loop — a liquidity-risk co-pilot for a PAPER portfolio of Solana pools.
 *
 * One cycle = scan (CoinGecko Onchain API) -> risk-score every pool (transparent factor
 * engine) -> monitor diff (deterioration alerts) -> portfolio decisions (HOLD / REDUCE /
 * EXIT by explicit rules, executed against the paper book) -> persist everything.
 * Every cycle writes a human-readable entry to logs/agent.jsonl; every position decision
 * is written to logs/decisions.jsonl with its evidence; alerts go to logs/alerts.jsonl.
 *
 * CLI:
 *   node src/agent.js                        # one live cycle
 *   node src/agent.js --cycles 3 --interval 300
 *   node src/agent.js --sample --cycles 2 --shock
 *       --sample  force the bundled sample dataset (offline demo)
 *       --shock   from cycle 2 on, apply a SIMULATED liquidity shock to held pools
 *                 (reserve -70%, price -55%, sell count x2.2) so the decision engine is
 *                 forced through its REDUCE/EXIT path. Always labelled "simulated" in
 *                 logs, alerts and the UI. Never mixed into real data silently.
 *
 * PAPER TRADING ONLY: the portfolio is simulated bookkeeping. No wallet, no keys, no
 * transactions — see src/portfolio.js.
 */
const { scanPools, loadSamplePools, config } = require('./coingecko');
const { scoreAll } = require('./risk');
const { diffAndAlert, logDecision, logAgentCycle, loadState } = require('./monitor');
const portfolio = require('./portfolio');
const { evaluatePosition } = require('./decisions');

const latest = { scored: [], mode: 'none', notes: [], fetchedAt: null, cycle: 0, simulated: false, summary: null };

function applySimulatedShock(records, heldPools) {
  const targets = records.filter((r) => heldPools.has(r.poolAddress));
  const chosen = (targets.length ? targets.slice(0, 2) : records.slice(0, 2));
  const shocked = records.map((r) => ({ ...r, volumeUsd: { ...r.volumeUsd }, priceChangePct: { ...r.priceChangePct }, tx: { h24: { ...r.tx.h24 } } }));
  for (const t of chosen) {
    const s = shocked.find((r) => r.poolAddress === t.poolAddress);
    if (!s) continue;
    s.reserveUsd = Math.round((s.reserveUsd || 0) * 0.3);        // -70% liquidity
    s.priceUsd = (s.priceUsd || 0) * 0.45;                        // -55% price
    s.tx.h24.sells = Math.round((s.tx.h24.sells || 0) * 2.2);     // sell rush
    s.tx.h24.buyers = Math.round((s.tx.h24.buyers || 0) * 0.6);
    s.priceChangePct.h1 = -55;
    s.priceChangePct.h6 = -55;
  }
  return { records: shocked, targets: chosen.map((t) => t.symbol) };
}

async function runCycle({ forceSample = false, shock = false } = {}) {
  latest.cycle += 1;
  const cycleNo = latest.cycle;
  const lines = [];
  let records, mode, notes;
  if (forceSample) {
    records = loadSamplePools();
    mode = 'sample';
    notes = ['Sample mode forced (offline/demo run).'];
    lines.push('Data source: bundled SAMPLE dataset (forced) — no live API call made.');
  } else {
    ({ records, mode, notes } = await scanPools({ pages: 2 }));
    lines.push(mode === 'live'
      ? `Data source: CoinGecko Onchain API (live, plan=${config.plan}).`
      : 'Data source: live API unreachable, fell back to bundled SAMPLE dataset.');
  }
  for (const n of notes) lines.push(`Scanner note: ${n}`);

  const book = portfolio.loadPortfolio();
  const heldPools = new Set(book.positions.map((p) => p.poolAddress));

  let simulated = false;
  if (shock) {
    const out = applySimulatedShock(records, heldPools);
    records = out.records;
    simulated = true;
    lines.push(`SIMULATED SHOCK applied to ${out.targets.join(', ') || 'n/a'} (reserve -70%, price -55%, sells x2.2) to exercise the decision path. This is a simulation, not market data.`);
  }

  const fetchedAt = new Date().toISOString();
  const scored = scoreAll(records);
  const scoredByPool = new Map(scored.map((t) => [t.poolAddress, t]));
  lines.push(`Scanned ${records.length} Solana pools; risk-scored all of them. Safest: ${scored.slice(0, 3).map((t) => `${t.symbol} risk ${t.risk}`).join(', ') || 'none'}.`);

  const { alerts, watchlist } = diffAndAlert(scored, { watchlistSize: 8, simulated, heldPools });
  if (alerts.length) {
    for (const a of alerts) lines.push(`ALERT ${a.type} ${a.symbol}${a.held ? ' (HELD)' : ''}: ${a.evidence}`);
  } else {
    lines.push('Monitor: no risk-deterioration events against the previous snapshot.');
  }

  // --- Portfolio: open the book on first cycle, then decide on every position. ---
  const cycleDecisions = [];
  const opened = portfolio.openPositions(book, scored, fetchedAt);
  for (const o of opened) {
    logDecision({ cycle: cycleNo, mode, simulated, ...o });
    cycleDecisions.push(o);
    lines.push(`OPEN ${o.symbol}: ${o.evidence}`);
  }
  if (opened.length) portfolio.savePortfolio(book);

  for (const pos of [...book.positions]) {
    const cur = scoredByPool.get(pos.poolAddress);
    if (!cur) {
      lines.push(`HOLD ${pos.symbol}: pool not present in this scan; keeping last observed values (price $${pos.lastPrice}, risk ${pos.lastRisk}).`);
      continue;
    }
    // evaluate BEFORE markToMarket refreshes pos.last* — those hold last cycle's values.
    const d = evaluatePosition(pos, cur);
    let execution = 'No trade (paper). Position unchanged.';
    if (d.action !== 'HOLD') execution = portfolio.applyDecision(book, pos, d.action, cur);
    const entry = {
      cycle: cycleNo, at: fetchedAt, action: d.action, rule: d.rule,
      symbol: pos.symbol, poolAddress: pos.poolAddress, mode, simulated,
      evidence: d.evidence, execution,
    };
    logDecision(entry);
    cycleDecisions.push(entry);
    lines.push(`${d.action} ${pos.symbol} [${d.rule}]: ${d.evidence} -> ${execution}`);
  }
  portfolio.markToMarket(book, scoredByPool);
  portfolio.savePortfolio(book);
  const summary = portfolio.summarize(book);
  lines.push(`PAPER book: equity $${summary.equity.toLocaleString('en-US')} (cash $${summary.cash.toLocaleString('en-US')}, positions $${summary.positionsValue.toLocaleString('en-US')}), total P&L ${summary.totalPnl >= 0 ? '+' : ''}$${summary.totalPnl} (${summary.totalPnlPct}%), realised ${summary.realizedPnl >= 0 ? '+' : ''}$${summary.realizedPnl}, ${summary.openPositions} open / ${summary.closedPositions} closed.`);

  Object.assign(latest, { scored, mode, notes, fetchedAt, simulated, summary });
  const entry = { cycle: cycleNo, mode, simulated, pools: records.length, alerts: alerts.length, decisions: cycleDecisions.length, equity: summary.equity, lines };
  logAgentCycle(entry);
  return { ...entry, alerts, watchlist, cycleDecisions, summary };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (require.main === module) {
  const args = process.argv.slice(2);
  const get = (name, dflt) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : dflt; };
  const cycles = Number(get('--cycles', '1'));
  const interval = Number(get('--interval', '0'));
  const forceSample = args.includes('--sample');
  const shock = args.includes('--shock');
  (async () => {
    for (let i = 0; i < cycles; i++) {
      const r = await runCycle({ forceSample, shock: shock && i > 0 });
      console.log(`[cycle ${r.cycle}] mode=${r.mode} pools=${r.pools} alerts=${Array.isArray(r.alerts) ? r.alerts.length : r.alerts} decisions=${r.decisions} equity=$${r.equity}`);
      for (const d of r.lines) console.log(`  - ${d}`);
      if (i < cycles - 1 && interval > 0) await sleep(interval * 1000);
    }
  })().catch((e) => { console.error('Agent failed:', e); process.exit(1); });
}

module.exports = { runCycle, latest };
