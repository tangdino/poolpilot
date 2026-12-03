'use strict';
/**
 * PoolPilot dashboard server (Node stdlib http only — zero dependencies).
 *
 *   npm start            -> http://localhost:4319
 *
 * On boot it runs one agent cycle so the dashboard has data immediately, then serves:
 *   GET  /                  single-page dashboard
 *   GET  /api/status        mode (live/sample), plan, last fetch time, cycle count
 *   GET  /api/pools         latest risk-scored pools with factor breakdowns
 *   GET  /api/portfolio     PAPER portfolio: summary, open positions, closed positions
 *   GET  /api/decisions     HOLD/REDUCE/EXIT/OPEN decision log entries
 *   GET  /api/alerts        risk-deterioration alert log entries
 *   GET  /api/agentlog      agent cycle log entries
 *   POST /api/scan          run a cycle now  (query: sample=1, shock=1)
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { runCycle, latest } = require('./agent');
const { readJsonl, ALERTS_FILE, DECISIONS_FILE, AGENT_LOG_FILE, loadState } = require('./monitor');
const portfolio = require('./portfolio');
const { config } = require('./coingecko');

const PORT = Number(process.env.PORT || 4319);
const INDEX = path.join(__dirname, '..', 'public', 'index.html');
let scanning = false;

function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'content-type': type });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

async function doScan(opts) {
  if (scanning) return { busy: true };
  scanning = true;
  try { return await runCycle(opts); }
  finally { scanning = false; }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname === '/') return send(res, 200, fs.readFileSync(INDEX), 'text/html; charset=utf-8');
    if (url.pathname === '/api/status') {
      const state = loadState();
      return send(res, 200, {
        mode: latest.mode, simulated: Boolean(latest.simulated), plan: config.plan, hasKey: config.hasKey,
        fetchedAt: latest.fetchedAt, cycle: latest.cycle, pools: latest.scored.length,
        watchlist: state.watchlist || [], lastScan: state.lastScan, scanning, paper: true,
      });
    }
    if (url.pathname === '/api/pools') return send(res, 200, { mode: latest.mode, fetchedAt: latest.fetchedAt, pools: latest.scored });
    if (url.pathname === '/api/portfolio') {
      const book = portfolio.loadPortfolio();
      return send(res, 200, {
        paper: true,
        notice: book.notice,
        summary: portfolio.summarize(book),
        positions: book.positions.map((pos) => ({
          ...pos,
          value: Math.round(portfolio.positionValue(pos) * 100) / 100,
          unrealizedPnl: Math.round(portfolio.positionUnrealized(pos) * 100) / 100,
        })),
        closed: book.closed,
      });
    }
    if (url.pathname === '/api/decisions') return send(res, 200, readJsonl(DECISIONS_FILE, 100));
    if (url.pathname === '/api/alerts') return send(res, 200, readJsonl(ALERTS_FILE, 100));
    if (url.pathname === '/api/agentlog') return send(res, 200, readJsonl(AGENT_LOG_FILE, 50));
    if (url.pathname === '/api/scan' && req.method === 'POST') {
      const result = await doScan({ forceSample: url.searchParams.get('sample') === '1', shock: url.searchParams.get('shock') === '1' });
      return send(res, 200, result || { busy: true });
    }
    return send(res, 404, { error: 'not found' });
  } catch (e) {
    return send(res, 500, { error: String(e && e.message || e) });
  }
});

server.listen(PORT, async () => {
  console.log(`PoolPilot dashboard: http://localhost:${PORT}  (Data by CoinGecko API — PAPER trading, simulated funds only)`);
  try {
    const r = await doScan({});
    console.log(`Initial cycle: mode=${r.mode} pools=${r.pools} alerts=${Array.isArray(r.alerts) ? r.alerts.length : r.alerts} decisions=${r.decisions} equity=$${r.equity}`);
  } catch (e) {
    console.error('Initial scan failed:', e.message);
  }
});
