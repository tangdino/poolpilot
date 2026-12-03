'use strict';
/**
 * CoinGecko API client for PoolPilot.
 *
 * Modes (from .env):
 *   - COINGECKO_API_KEY set + COINGECKO_API_PLAN=pro  -> https://pro-api.coingecko.com, header x-cg-pro-api-key
 *   - COINGECKO_API_KEY set + COINGECKO_API_PLAN=demo -> https://api.coingecko.com,      header x-cg-demo-api-key
 *   - no key                                          -> https://api.coingecko.com,      no header (free, rate-limited)
 *
 * Keyless reality (verified live 2026-12-03): /onchain/networks/solana/new_pools works without
 * a key — but ONLY without the `include=` parameter (adding include=base_token,quote_token makes
 * it return 401). Without `included`, token symbol/name are parsed from the pool name
 * ("SYMBOL / QUOTE") and token addresses from relationship ids. /onchain/networks/solana/
 * trending_pools returns 401 without a key regardless. The scanner therefore requests `include`
 * only when a key is configured, treats trending_pools as best-effort, and derives its
 * "trending" view from the scored new-pool set.
 *
 * The client implements: in-memory response cache (TTL), request pacing (min interval between
 * calls), and exponential backoff on HTTP 429. If every live call fails, callers fall back to the
 * bundled sample dataset (clearly labelled as sample data end-to-end).
 */
const fs = require('fs');
const path = require('path');

function loadEnvFile() {
  const envPath = path.join(__dirname, '..', '.env');
  const out = {};
  try {
    for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
      if (m && !line.trim().startsWith('#')) out[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  } catch (_) { /* no .env file: keyless mode */ }
  return out;
}

const fileEnv = loadEnvFile();
const API_KEY = process.env.COINGECKO_API_KEY || fileEnv.COINGECKO_API_KEY || '';
const API_PLAN = (process.env.COINGECKO_API_PLAN || fileEnv.COINGECKO_API_PLAN || (API_KEY ? 'pro' : '')).toLowerCase();

const BASE = API_PLAN === 'pro' ? 'https://pro-api.coingecko.com' : 'https://api.coingecko.com';
const HEADERS = {};
if (API_KEY && API_PLAN === 'pro') HEADERS['x-cg-pro-api-key'] = API_KEY;
if (API_KEY && API_PLAN === 'demo') HEADERS['x-cg-demo-api-key'] = API_KEY;

// Free tier is ~5-15 calls/min; pace conservatively when keyless, faster with a key.
const MIN_INTERVAL_MS = API_KEY ? 400 : 4500;
const CACHE_TTL_MS = 60_000;

const cache = new Map(); // url -> { at, body }
let lastCallAt = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function apiGet(pathname, { ttl = CACHE_TTL_MS } = {}) {
  const url = `${BASE}/api/v3${pathname}`;
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < ttl) return { body: hit.body, fromCache: true };

  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const wait = Math.max(0, MIN_INTERVAL_MS - (Date.now() - lastCallAt));
    if (wait) await sleep(wait);
    lastCallAt = Date.now();
    try {
      const res = await fetch(url, { headers: { accept: 'application/json', ...HEADERS } });
      if (res.status === 429) {
        const retryAfter = Number(res.headers.get('retry-after') || 0);
        const backoff = retryAfter ? retryAfter * 1000 : 5000 * 2 ** attempt;
        lastErr = new Error(`HTTP 429 rate limited; backing off ${backoff}ms`);
        await sleep(backoff);
        continue;
      }
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        const msg = body && body.status && body.status.error_message ? body.status.error_message : `HTTP ${res.status}`;
        const err = new Error(msg);
        err.status = res.status;
        throw err;
      }
      cache.set(url, { at: Date.now(), body });
      return { body, fromCache: false };
    } catch (e) {
      lastErr = e;
      if (e.status && e.status !== 429) throw e; // 401/403 etc: no point retrying
      await sleep(1500 * 2 ** attempt);
    }
  }
  throw lastErr || new Error('CoinGecko request failed');
}

/** Normalize one JSON:API pool object (+ included token map) into a flat PoolPilot record. */
function normalizePool(pool, tokenById, source) {
  const a = pool.attributes || {};
  const num = (v) => (v === null || v === undefined ? null : Number(v));
  const baseRel = pool.relationships && pool.relationships.base_token && pool.relationships.base_token.data;
  const quoteRel = pool.relationships && pool.relationships.quote_token && pool.relationships.quote_token.data;
  const baseTok = baseRel ? tokenById.get(baseRel.id) : null;
  const quoteTok = quoteRel ? tokenById.get(quoteRel.id) : null;
  const tx24 = (a.transactions && a.transactions.h24) || {};
  const createdAt = a.pool_created_at || null;
  const ageHours = createdAt ? Math.max(0, (Date.now() - Date.parse(createdAt)) / 3.6e6) : null;
  const pc = a.price_change_percentage || {};
  const vol = a.volume_usd || {};
  return {
    poolAddress: a.address,
    baseTokenAddress: baseTok ? baseTok.attributes.address : (baseRel ? baseRel.id.replace(/^solana_/, '') : null),
    symbol: baseTok ? baseTok.attributes.symbol : (a.name || '?').split(' / ')[0],
    name: baseTok ? baseTok.attributes.name : (a.name || '').split(' / ')[0],
    pairName: a.name || null,
    quoteSymbol: quoteTok ? quoteTok.attributes.symbol : (a.name || '').split(' / ')[1] || null,
    priceUsd: num(a.base_token_price_usd),
    reserveUsd: num(a.reserve_in_usd),
    fdvUsd: num(a.fdv_usd),
    marketCapUsd: num(a.market_cap_usd),
    volumeUsd: { m5: num(vol.m5), h1: num(vol.h1), h6: num(vol.h6), h24: num(vol.h24) },
    tx: {
      h24: {
        buys: tx24.buys ?? null, sells: tx24.sells ?? null,
        buyers: tx24.buyers ?? null, sellers: tx24.sellers ?? null,
        uniqueTraders: tx24.unique_traders ?? null,
      },
    },
    priceChangePct: { m5: num(pc.m5), h1: num(pc.h1), h6: num(pc.h6), h24: num(pc.h24) },
    createdAt,
    ageHours: ageHours === null ? null : Math.round(ageHours * 10) / 10,
    source,
  };
}

function poolsFromResponse(body, source) {
  const tokenById = new Map();
  for (const inc of body.included || []) {
    if (inc.type === 'token') tokenById.set(inc.id, inc);
  }
  return (body.data || []).map((p) => normalizePool(p, tokenById, source));
}

function loadSamplePools() {
  const p = path.join(__dirname, '..', 'data', 'sample-pools.json');
  const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
  return parsed.pools.map((r) => ({ ...r, source: 'sample' }));
}

/**
 * Scan Solana pools. Returns { records, mode: 'live'|'sample', notes: [] }.
 * Live path: new_pools pages 1-2 (keyless OK) + trending_pools page 1 (best effort, needs a key).
 * Any total failure -> bundled sample data, clearly flagged.
 */
async function scanPools({ pages = 2 } = {}) {
  const notes = [];
  const byPool = new Map();
  let liveOk = false;
  const includeParam = API_KEY ? '&include=base_token,quote_token' : ''; // include= requires a key (verified)
  try {
    for (let page = 1; page <= pages; page++) {
      const { body } = await apiGet(`/onchain/networks/solana/new_pools?page=${page}${includeParam}`);
      for (const r of poolsFromResponse(body, 'live')) byPool.set(r.poolAddress, r);
      liveOk = true;
    }
  } catch (e) {
    notes.push(`new_pools fetch failed: ${e.message}`);
  }
  if (liveOk) {
    try {
      const { body } = await apiGet(`/onchain/networks/solana/trending_pools?page=1${includeParam}`);
      for (const r of poolsFromResponse(body, 'live')) if (!byPool.has(r.poolAddress)) byPool.set(r.poolAddress, r);
      notes.push('trending_pools merged in.');
    } catch (e) {
      notes.push(`trending_pools unavailable (${e.message}); trending view derived from scored new pools.`);
    }
  }
  if (!liveOk || byPool.size === 0) {
    notes.push('Live CoinGecko API unreachable — running on bundled SAMPLE data (labelled as such).');
    return { records: loadSamplePools(), mode: 'sample', notes };
  }
  return { records: [...byPool.values()], mode: 'live', notes };
}

module.exports = { scanPools, loadSamplePools, config: { hasKey: Boolean(API_KEY), plan: API_PLAN || 'keyless', base: BASE } };
