'use strict';

const dayjs = require('dayjs');
const _ = require('lodash');

/**
 * GL Balance Validator
 * Performs all GL-related reconciliation checks:
 *   1. Debit/Credit equality per account
 *   2. Opening + movements = closing balance
 *   3. Trial balance (sum of all debits = sum of all credits)
 *   4. Comparison against source system snapshot
 *   5. Account type validation (BS accounts carry forward, P&L reset)
 */
class GLValidator {
  constructor({ varianceThresholdAmt = 0.01, varianceThresholdPct = 0.001 } = {}) {
    this.varAmt = varianceThresholdAmt;
    this.varPct = varianceThresholdPct;
  }

  /**
   * Full GL validation — returns array of GLBalanceResult records
   */
  async validateAll({ glBalances, masterData, snapshots = [] }) {
    const masterMap = _.keyBy(masterData, 'GLAccount');
    const snapshotMap = _.keyBy(snapshots, 'glAccount');
    const results = [];

    for (const balance of glBalances) {
      const master   = masterMap[balance.glAccount] ?? {};
      const snapshot = snapshotMap[balance.glAccount];
      const result   = this._validateAccount(balance, master, snapshot);
      results.push(result);
    }

    return results;
  }

  _validateAccount(balance, master, snapshot) {
    const opening  = balance.openingBalance ?? 0;
    const debits   = balance.periodDebits   ?? 0;
    const credits  = balance.periodCredits  ?? 0;
    const closing  = balance.closingBalance ?? 0;

    // Opening + net movement = closing (fundamental accounting equation)
    const computedClosing = this._round(opening + debits - credits);
    const balanceVariance = this._round(Math.abs(closing - computedClosing));

    let result  = 'PASS';
    const issues = [];

    // Check 1: Balance equation
    if (balanceVariance > this.varAmt) {
      result = 'FAIL';
      issues.push({
        type: 'BALANCE_EQUATION',
        message: `Balance mismatch: Opening(${opening}) + Debits(${debits}) - Credits(${credits}) = ${computedClosing} but system shows ${closing}. Variance: ${balanceVariance}`
      });
    }

    // Check 2: Debit/Credit sign rules for P&L accounts
    if (master.IsProfitLossAccount === true || master.IsProfitLossAccount === 'true') {
      if (closing !== 0 && Math.abs(closing) > this.varAmt) {
        // P&L accounts should be reset at year-end — warn if non-zero at period 12
        if (balance.fiscalPeriod === '012' || balance.fiscalPeriod === '12') {
          issues.push({
            type: 'PL_YEAREND',
            message: `P&L account has non-zero balance at period 12: ${closing}. Verify year-end closing entry.`
          });
          if (result === 'PASS') result = 'WARNING';
        }
      }
    }

    // Check 3: Snapshot comparison
    let expectedBalance = null;
    let snapshotVariance = null;
    let snapshotVariancePct = null;

    if (snapshot) {
      expectedBalance  = snapshot.balance ?? 0;
      snapshotVariance = this._round(closing - expectedBalance);
      snapshotVariancePct = expectedBalance !== 0
        ? this._round((snapshotVariance / Math.abs(expectedBalance)) * 100)
        : null;

      const absPct = Math.abs(snapshotVariancePct ?? 0);
      const absAmt = Math.abs(snapshotVariance);

      if (absAmt > this.varAmt && (snapshotVariancePct === null || absPct > this.varPct * 100)) {
        result = 'FAIL';
        issues.push({
          type: 'SNAPSHOT_MISMATCH',
          message: `S/4HANA balance (${closing}) differs from source snapshot (${expectedBalance}). Variance: ${snapshotVariance} (${snapshotVariancePct?.toFixed(4) ?? 'N/A'}%)`
        });
      }
    }

    // Check 4: Zero-balance accounts with movements (possible posting errors)
    if (closing === 0 && (Math.abs(debits) > 0 || Math.abs(credits) > 0)) {
      const netMovement = Math.abs(debits - credits);
      if (netMovement > this.varAmt) {
        issues.push({
          type: 'ZERO_BALANCE_WITH_MOVEMENT',
          message: `Account has net zero balance but shows movements (D:${debits}, C:${credits}). May indicate offsetting entries.`
        });
        if (result === 'PASS') result = 'WARNING';
      }
    }

    return {
      glAccount       : balance.glAccount,
      glAccountName   : master.GLAccountName ?? '',
      accountType     : master.AccountType ?? '',
      currency        : balance.currency,
      openingBalance  : opening,
      totalDebits     : debits,
      totalCredits    : credits,
      closingBalance  : closing,
      expectedBalance : expectedBalance,
      variance        : snapshotVariance ?? balanceVariance,
      variancePct     : snapshotVariancePct,
      debitCreditCheck: balanceVariance <= this.varAmt,
      balanceCheck    : balanceVariance <= this.varAmt,
      result          : result,
      message         : issues.map(i => `[${i.type}] ${i.message}`).join(' | ') || 'All checks passed',
      recommendation  : this._buildRecommendation(issues)
    };
  }

  /**
   * Trial balance validation — sum of all debits must equal sum of all credits.
   */
  validateTrialBalance(glBalances) {
    const totalDebits  = this._round(_.sumBy(glBalances, 'periodDebits'));
    const totalCredits = this._round(_.sumBy(glBalances, 'periodCredits'));
    const variance     = this._round(Math.abs(totalDebits - totalCredits));

    const bsAccounts   = glBalances.filter(b => b.isBalanceSheet);
    const plAccounts   = glBalances.filter(b => !b.isBalanceSheet);

    const bsTotal = this._round(_.sumBy(bsAccounts, 'closingBalance'));
    const plTotal = this._round(_.sumBy(plAccounts, 'closingBalance'));

    const isBalanced = variance <= this.varAmt;

    return {
      totalDebits,
      totalCredits,
      variance,
      isBalanced,
      bsNetBalance    : bsTotal,
      plNetBalance    : plTotal,
      totalAccounts   : glBalances.length,
      bsAccounts      : bsAccounts.length,
      plAccounts      : plAccounts.length,
      issues          : isBalanced ? [] : [{
        type   : 'TRIAL_BALANCE_IMBALANCE',
        message: `Trial balance out of balance. Total Debits: ${totalDebits}, Total Credits: ${totalCredits}, Variance: ${variance}`,
        severity: 'CRITICAL'
      }]
    };
  }

  /**
   * Identify accounts with unusual movements that need review.
   */
  identifyAnomalies(glBalances) {
    const anomalies = [];

    // Statistical analysis: flag accounts with movements > 3 std deviations
    const movements = glBalances.map(b => Math.abs(b.periodDebits - b.periodCredits));
    const mean = _.mean(movements);
    const std  = this._stdDev(movements);
    const threshold = mean + (3 * std);

    glBalances.forEach(b => {
      const netMove = Math.abs(b.periodDebits - b.periodCredits);

      if (netMove > threshold && threshold > 0) {
        anomalies.push({
          glAccount   : b.glAccount,
          glAccountName: b.glAccountName,
          netMovement : netMove,
          zscore      : this._round((netMove - mean) / std),
          type        : 'STATISTICAL_ANOMALY',
          message     : `Unusual movement detected: ${netMove.toLocaleString()} (${this._round((netMove - mean) / std)}σ above mean)`
        });
      }

      // Negative balance on asset accounts
      if (['X', 'A'].includes(b.accountType) && b.closingBalance < -this.varAmt) {
        anomalies.push({
          glAccount    : b.glAccount,
          glAccountName: b.glAccountName,
          netMovement  : b.closingBalance,
          type         : 'NEGATIVE_ASSET',
          message      : `Asset/Expense account has negative balance: ${b.closingBalance}`
        });
      }

      // Positive balance on liability accounts
      if (['P', 'L'].includes(b.accountType) && b.closingBalance > this.varAmt) {
        anomalies.push({
          glAccount    : b.glAccount,
          glAccountName: b.glAccountName,
          netMovement  : b.closingBalance,
          type         : 'POSITIVE_LIABILITY',
          message      : `Liability/Revenue account has positive (debit) balance: ${b.closingBalance}`
        });
      }
    });

    return anomalies;
  }

  /** Compute overall reconciliation score (0-100) */
  computeScore(glResults, cutOffResults) {
    const total  = glResults.length + cutOffResults.length;
    if (total === 0) return 100;

    const passed = glResults.filter(r => r.result === 'PASS').length
                 + cutOffResults.filter(r => r.result === 'PASS').length;

    const warnings = glResults.filter(r => r.result === 'WARNING').length
                   + cutOffResults.filter(r => r.result === 'WARNING').length;

    const score = ((passed + warnings * 0.5) / total) * 100;
    return this._round(score);
  }

  _buildRecommendation(issues) {
    if (issues.length === 0) return '';
    return issues.map(i => {
      switch (i.type) {
        case 'BALANCE_EQUATION':    return 'Review journal entries for this account and ensure all documents are fully posted.';
        case 'SNAPSHOT_MISMATCH':  return 'Compare S/4HANA postings with source system data. Check for missing or duplicate migration entries.';
        case 'PL_YEAREND':         return 'Run year-end closing program (FAGLGVTR) to transfer P&L to retained earnings.';
        case 'ZERO_BALANCE_WITH_MOVEMENT': return 'Review offsetting entries — may be valid but requires confirmation.';
        case 'NEGATIVE_ASSET':     return 'Investigate why asset/expense account carries a credit balance. Check for reversed postings.';
        case 'POSITIVE_LIABILITY': return 'Investigate debit balance on liability account. May indicate prepayments or errors.';
        default:                   return 'Manual review required.';
      }
    }).join(' ');
  }

  _round(n) { return Math.round(n * 100000) / 100000; }

  _stdDev(values) {
    const mean = _.mean(values);
    const sq   = values.map(v => Math.pow(v - mean, 2));
    return Math.sqrt(_.mean(sq));
  }
}

module.exports = GLValidator;
