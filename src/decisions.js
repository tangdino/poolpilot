'use strict';
/**
 * PoolPilot decision engine — explicit rules, no learned model, no discretion.
 *
 * Every cycle, every open PAPER position gets exactly one decision: HOLD, REDUCE or EXIT.
 * Rules are evaluated in priority order (most protective first); the first rule that fires
 * wins, and the decision log records the rule name plus the before/after evidence that
 * triggered it. A REDUCE that would leave a stub position (< 26% of the original) is
 * upgraded to an EXIT — dust positions are not worth monitoring.
 *
 *   EXIT   risk_extreme                 current risk score >= 80
 *   EXIT   liquidity_crash              reserve fell >= 50% since the previous observation
 *   EXIT   price_collapse_since_entry   price fell >= 40% vs entry price
 *   REDUCE risk_rising_since_entry      risk score up >= 15 pts vs entry
 *   REDUCE liquidity_draining           reserve fell >= 30% since the previous observation
 *   REDUCE price_drawdown_since_entry   price fell >= 20% vs entry price
 *   REDUCE risk_elevated                current risk score >= 65
 *   HOLD   within_tolerances            none of the above
 */

const RULES = {
  riskExtreme: 80,
  liquidityCrashPct: -50,
  priceCollapsePct: -40,
  riskRisePts: 15,
  liquidityDrainPct: -30,
  priceDrawdownPct: -20,
  riskElevated: 65,
  stubFraction: 0.26,
};

const pctChange = (from, to) => (from === null || from === undefined || !from || to === null || to === undefined ? null : ((to - from) / Math.abs(from)) * 100);
const money = (v) => (v === null || v === undefined ? 'n/a' : '$' + Math.round(v).toLocaleString('en-US'));
const price = (v) => (v === null || v === undefined ? 'n/a' : '$' + (v < 0.01 ? Number(v.toPrecision(3)) : Number(v.toFixed(4))));

/**
 * Decide for one position given its current scored record.
 * pos.lastReserve / pos.lastRisk hold the PREVIOUS cycle's observation (they are only
 * refreshed by markToMarket after decisions run).
 */
function evaluatePosition(pos, cur) {
  const priceVsEntry = pctChange(pos.entryPrice, cur.priceUsd);
  const liqVsLast = pctChange(pos.lastReserve, cur.reserveUsd);
  const riskVsEntry = cur.risk - pos.entryRisk;
  const evidence = [
    `risk ${pos.lastRisk} -> ${cur.risk} (entry ${pos.entryRisk}, ${riskVsEntry >= 0 ? '+' : ''}${riskVsEntry} pts)`,
    `reserve ${money(pos.lastReserve)} -> ${money(cur.reserveUsd)} (${liqVsLast === null ? 'n/a' : liqVsLast.toFixed(1) + '%'} since last cycle)`,
    `price ${price(cur.priceUsd)} (${priceVsEntry === null ? 'n/a' : priceVsEntry.toFixed(1) + '%'} vs entry ${price(pos.entryPrice)})`,
  ].join('; ');

  let action = 'HOLD', rule = 'within_tolerances';
  if (cur.risk >= RULES.riskExtreme) { action = 'EXIT'; rule = 'risk_extreme'; }
  else if (liqVsLast !== null && liqVsLast <= RULES.liquidityCrashPct) { action = 'EXIT'; rule = 'liquidity_crash'; }
  else if (priceVsEntry !== null && priceVsEntry <= RULES.priceCollapsePct) { action = 'EXIT'; rule = 'price_collapse_since_entry'; }
  else if (riskVsEntry >= RULES.riskRisePts) { action = 'REDUCE'; rule = 'risk_rising_since_entry'; }
  else if (liqVsLast !== null && liqVsLast <= RULES.liquidityDrainPct) { action = 'REDUCE'; rule = 'liquidity_draining'; }
  else if (priceVsEntry !== null && priceVsEntry <= RULES.priceDrawdownPct) { action = 'REDUCE'; rule = 'price_drawdown_since_entry'; }
  else if (cur.risk >= RULES.riskElevated) { action = 'REDUCE'; rule = 'risk_elevated'; }

  if (action === 'REDUCE' && pos.fraction <= RULES.stubFraction) {
    action = 'EXIT';
    rule += '+stub_upgrade';
  }
  return { action, rule, evidence };
}

module.exports = { evaluatePosition, RULES };
