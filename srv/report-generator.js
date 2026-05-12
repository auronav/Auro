'use strict';

const _ = require('lodash');
const dayjs = require('dayjs');

/**
 * Report Generator
 * Produces JSON, CSV, and summary text reports for reconciliation results.
 * PDF/Excel generation uses pdfkit and xlsx packages.
 */
class ReportGenerator {
  constructor({ run, glResults, cutOffResults, trialBalance, summary }) {
    this.run           = run;
    this.glResults     = glResults;
    this.cutOffResults = cutOffResults;
    this.trialBalance  = trialBalance;
    this.summary       = summary;
  }

  /** Generate full JSON report payload */
  toJSON() {
    return {
      metadata: {
        reportTitle   : 'SAP S/4HANA Public Cloud — Cut-Off Reconciliation Report',
        generatedAt   : new Date().toISOString(),
        generatedBy   : this.run.createdBy ?? 'System',
        runNumber     : this.run.runNumber,
        companyCode   : this.run.companyCode,
        fiscalYear    : this.run.fiscalYear,
        fiscalPeriod  : this.run.fiscalPeriod,
        cutOffDate    : this.run.cutOffDate,
        overallResult : this.run.overallResult,
        overallScore  : this.summary?.overallScore ?? 0
      },
      executiveSummary: this._buildExecutiveSummary(),
      trialBalance: this.trialBalance ? {
        isBalanced    : this.trialBalance.isBalanced,
        totalDebits   : this.trialBalance.totalDebits,
        totalCredits  : this.trialBalance.totalCredits,
        variance      : this.trialBalance.variance,
        currency      : this.trialBalance.currency
      } : null,
      glValidation: {
        totalAccounts   : this.glResults.length,
        passed          : this.glResults.filter(r => r.result === 'PASS').length,
        failed          : this.glResults.filter(r => r.result === 'FAIL').length,
        warnings        : this.glResults.filter(r => r.result === 'WARNING').length,
        totalVariance   : _.sumBy(this.glResults.filter(r => r.result === 'FAIL'), r => Math.abs(r.variance ?? 0)),
        failedAccounts  : this.glResults.filter(r => r.result === 'FAIL').map(r => ({
          glAccount   : r.glAccount,
          accountName : r.glAccountName,
          closingBal  : r.closingBalance,
          expectedBal : r.expectedBalance,
          variance    : r.variance,
          message     : r.message
        }))
      },
      cutOffValidation: {
        totalItems    : this.cutOffResults.length,
        passed        : this.cutOffResults.filter(r => r.result === 'PASS').length,
        failed        : this.cutOffResults.filter(r => r.result === 'FAIL').length,
        warnings      : this.cutOffResults.filter(r => r.result === 'WARNING').length,
        byCategory    : this._groupCutOffByCategory(),
        criticalItems : this.cutOffResults.filter(r => r.result === 'FAIL').map(r => ({
          checkType  : r.checkType,
          objectType : r.objectType,
          objectKey  : r.objectKey,
          amount     : r.amount,
          currency   : r.currency,
          discrepancy: r.discrepancy,
          action     : r.actionRequired
        }))
      },
      recommendations: this._buildRecommendations()
    };
  }

  /** Generate CSV content for GL results */
  toGLCSV() {
    const headers = [
      'GL Account', 'Account Name', 'Account Type', 'Currency',
      'Opening Balance', 'Period Debits', 'Period Credits', 'Closing Balance',
      'Expected Balance', 'Variance', 'Variance %', 'Result', 'Message'
    ];

    const rows = this.glResults.map(r => [
      r.glAccount, r.glAccountName, r.accountType, r.currency,
      r.openingBalance, r.totalDebits, r.totalCredits, r.closingBalance,
      r.expectedBalance ?? '', r.variance ?? '', r.variancePct ?? '',
      r.result, `"${(r.message ?? '').replace(/"/g, '""')}"`
    ]);

    return [headers, ...rows].map(row => row.join(',')).join('\n');
  }

  /** Generate CSV content for cut-off results */
  toCutOffCSV() {
    const headers = [
      'Check Type', 'Object Type', 'Object Key', 'Description',
      'Company Code', 'Document Number', 'Document Type', 'Posting Date',
      'Amount', 'Currency', 'Status', 'Result', 'Discrepancy', 'Action Required'
    ];

    const rows = this.cutOffResults.map(r => [
      r.checkType, r.objectType, r.objectKey,
      `"${(r.objectDescription ?? '').replace(/"/g, '""')}"`,
      r.companyCode, r.documentNumber ?? '', r.documentType ?? '',
      r.postingDate ?? '', r.amount ?? '', r.currency ?? '',
      r.status, r.result,
      `"${(r.discrepancy ?? '').replace(/"/g, '""')}"`,
      `"${(r.actionRequired ?? '').replace(/"/g, '""')}"`
    ]);

    return [headers, ...rows].map(row => row.join(',')).join('\n');
  }

  /** Build executive summary text */
  _buildExecutiveSummary() {
    const score         = this.summary?.overallScore ?? 0;
    const glFailed      = this.glResults.filter(r => r.result === 'FAIL').length;
    const cutOffFailed  = this.cutOffResults.filter(r => r.result === 'FAIL').length;
    const totalVariance = _.sumBy(this.glResults.filter(r => r.result === 'FAIL'), r => Math.abs(r.variance ?? 0));
    const trialOk       = this.trialBalance?.isBalanced ?? false;
    const currency      = this.trialBalance?.currency ?? 'USD';

    const status = score >= 95 ? '✅ CLEAN' : score >= 80 ? '⚠️ REVIEW REQUIRED' : '❌ FAILED';

    return [
      `Overall Status: ${status} (Score: ${score.toFixed(1)}/100)`,
      ``,
      `Company Code   : ${this.run.companyCode}`,
      `Fiscal Period  : ${this.run.fiscalYear}/${this.run.fiscalPeriod}`,
      `Cut-Off Date   : ${this.run.cutOffDate}`,
      `Run Date       : ${dayjs(this.run.createdAt).format('DD-MMM-YYYY HH:mm')}`,
      ``,
      `GL BALANCE VALIDATION`,
      `  Trial Balance    : ${trialOk ? 'BALANCED ✓' : 'IMBALANCED ✗'}`,
      `  Total GL Accounts: ${this.glResults.length}`,
      `  Failed Accounts  : ${glFailed}`,
      `  Total Variance   : ${currency} ${totalVariance.toLocaleString(undefined, { minimumFractionDigits: 2 })}`,
      ``,
      `CUT-OFF VALIDATION`,
      `  Total Items Checked : ${this.cutOffResults.length}`,
      `  Failed Items        : ${cutOffFailed}`,
      `  Unposted Documents  : ${this.cutOffResults.filter(r => r.checkType === 'PARKED_DOCUMENT').length}`,
      `  Open GR/IR Items    : ${this.cutOffResults.filter(r => r.checkType === 'OPEN_GR_IR').length}`,
    ].join('\n');
  }

  _groupCutOffByCategory() {
    const grouped = _.groupBy(this.cutOffResults, 'checkType');
    return Object.entries(grouped).map(([type, items]) => ({
      checkType : type,
      total     : items.length,
      passed    : items.filter(i => i.result === 'PASS').length,
      failed    : items.filter(i => i.result === 'FAIL').length,
      warnings  : items.filter(i => i.result === 'WARNING').length,
      totalAmount: _.sumBy(items, i => Math.abs(i.amount ?? 0))
    }));
  }

  _buildRecommendations() {
    const recs = [];

    if (!this.trialBalance?.isBalanced) {
      recs.push({ priority: 'CRITICAL', area: 'GL', action: 'Resolve trial balance imbalance before proceeding. Total variance: ' + this.trialBalance?.variance });
    }

    const snapshotMismatch = this.glResults.filter(r => r.message?.includes('SNAPSHOT_MISMATCH'));
    if (snapshotMismatch.length > 0) {
      recs.push({ priority: 'HIGH', area: 'GL', action: `${snapshotMismatch.length} GL accounts have balances that do not match the source system snapshot. Perform line-item reconciliation for each.` });
    }

    const parkedDocs = this.cutOffResults.filter(r => r.checkType === 'PARKED_DOCUMENT' && r.result === 'FAIL');
    if (parkedDocs.length > 0) {
      recs.push({ priority: 'HIGH', area: 'CUT-OFF', action: `${parkedDocs.length} parked documents must be posted or reversed. These represent financial obligations not yet reflected in the GL.` });
    }

    const openGRIR = this.cutOffResults.filter(r => r.checkType === 'OPEN_GR_IR' && r.result === 'FAIL');
    if (openGRIR.length > 0) {
      recs.push({ priority: 'MEDIUM', area: 'CUT-OFF', action: `${openGRIR.length} open GR/IR items require clearing or accrual. Check invoice processing status.` });
    }

    const periodUnlocked = this.cutOffResults.filter(r => r.checkType === 'PERIOD_CLOSE' && r.result === 'FAIL');
    if (periodUnlocked.length > 0) {
      recs.push({ priority: 'CRITICAL', area: 'PERIOD', action: `${periodUnlocked.length} historical periods are still open. Lock immediately via period management to prevent unauthorised backdated entries.` });
    }

    return recs;
  }
}

module.exports = ReportGenerator;
