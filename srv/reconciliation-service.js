'use strict';

const cds         = require('@sap/cds');
const dayjs       = require('dayjs');
const _           = require('lodash');
const S4HanaClient    = require('./s4hana-client');
const GLValidator     = require('./gl-validator');
const CutOffValidator = require('./cutoff-validator');
const ReportGenerator = require('./report-generator');

module.exports = class ReconciliationService extends cds.ApplicationService {

  async init() {
    const {
      Runs, Items, GLResults, CutOffResults, Summaries,
      Snapshots, Configs
    } = this.entities;

    // ─── Bound Actions ──────────────────────────────────────────────────────

    this.on('startRun', Runs, async (req) => {
      const { ID } = req.params[0];
      const run = await SELECT.one.from(Runs).where({ ID });
      if (!run) return req.error(404, `Run ${ID} not found`);
      if (run.status !== 'DRAFT') return req.error(400, `Run is already ${run.status}`);

      await UPDATE(Runs, ID).with({ status: 'RUNNING', startedAt: new Date() });
      this._executeRun(ID, req).catch(err => {
        cds.log('reconciliation').error('Run failed:', err);
        UPDATE(Runs, ID).with({ status: 'FAILED', notes: err.message });
      });

      return { runId: ID, runNumber: run.runNumber, status: 'RUNNING', message: 'Reconciliation started.' };
    });

    this.on('cancelRun', Runs, async (req) => {
      const { ID } = req.params[0];
      await UPDATE(Runs, ID).with({ status: 'CANCELLED', completedAt: new Date() });
      return { runId: ID, status: 'CANCELLED', message: 'Run cancelled.' };
    });

    this.on('exportReport', Runs, async (req) => {
      const { ID } = req.params[0];
      const { format = 'json' } = req.data;
      return this._exportReport(ID, format, req);
    });

    this.on('markReconciled', GLResults, async (req) => {
      const { ID } = req.params[0];
      const { remarks } = req.data;
      await UPDATE(GLResults, ID).with({
        isReconciled  : true,
        reconciledBy  : req.user?.id ?? 'SYSTEM',
        reconciledAt  : new Date(),
        remarks
      });
      return { success: true, message: 'Account marked as reconciled.' };
    });

    // ─── Unbound Actions ────────────────────────────────────────────────────

    this.on('triggerReconciliation', async (req) => {
      const {
        companyCode, fiscalYear, fiscalPeriod, cutOffDate,
        runType = 'FULL', configId, description
      } = req.data;

      const runNumber = await this._nextRunNumber();

      const run = await INSERT.into(Runs).entries({
        runNumber,
        description   : description ?? `Reconciliation ${companyCode} ${fiscalYear}/${fiscalPeriod}`,
        companyCode,
        fiscalYear,
        fiscalPeriod,
        cutOffDate,
        runType,
        status        : 'RUNNING',
        triggeredBy   : req.user?.id ?? 'API',
        startedAt     : new Date()
      });

      const runId = run.req?.data?.ID ?? run[0]?.ID
                 ?? (await SELECT.one.from(Runs).where({ runNumber }))?.ID;

      this._executeRun(runId, req, { configId }).catch(err => {
        cds.log('reconciliation').error('Run failed:', err);
        UPDATE(Runs, runId).with({ status: 'FAILED', notes: err.message });
      });

      return { runId, runNumber, status: 'RUNNING', message: 'Reconciliation triggered.' };
    });

    this.on('validateGLBalances', async (req) => {
      const { companyCode, fiscalYear, fiscalPeriod } = req.data;
      const client = new S4HanaClient(req);
      await client.init();

      const [rawBalances, masterData] = await Promise.all([
        client.getTrialBalance({ companyCode, fiscalYear, fiscalPeriod }),
        client.getGLAccountMaster({ companyCode })
      ]);

      const validator = new GLValidator();
      const glResults = await validator.validateAll({ glBalances: rawBalances, masterData });
      const tb        = validator.validateTrialBalance(rawBalances);

      const issues = glResults
        .filter(r => r.result !== 'PASS')
        .map(r => ({
          glAccount   : r.glAccount,
          accountName : r.glAccountName,
          issueType   : r.result,
          description : r.message,
          amount      : r.variance ?? 0,
          severity    : r.result === 'FAIL' ? 'HIGH' : 'MEDIUM'
        }));

      return {
        companyCode,
        fiscalYear,
        fiscalPeriod,
        totalAccounts   : glResults.length,
        validAccounts   : glResults.filter(r => r.result === 'PASS').length,
        invalidAccounts : glResults.filter(r => r.result !== 'PASS').length,
        totalVariance   : _.sumBy(glResults.filter(r => r.result === 'FAIL'), r => Math.abs(r.variance ?? 0)),
        trialBalanced   : tb.isBalanced,
        issues
      };
    });

    this.on('validateCutOffData', async (req) => {
      const { companyCode, cutOffDate } = req.data;
      const client = new S4HanaClient(req);
      await client.init();

      const fromDate = dayjs(cutOffDate).subtract(90, 'day').format('YYYY-MM-DD');

      const [parkedDocs, openAP, openAR, openGRIR, assetTxns, periodStatus] = await Promise.all([
        client.getParkedDocuments({ companyCode, fromDate, toDate: cutOffDate }).catch(() => []),
        client.getOpenAPInvoices({ companyCode, upToDate: cutOffDate }).catch(() => []),
        client.getOpenARInvoices({ companyCode, upToDate: cutOffDate }).catch(() => []),
        client.getOpenGRIRItems({ companyCode, upToDate: cutOffDate }).catch(() => []),
        client.getAssetTransactions({ companyCode, fromDate, toDate: cutOffDate }).catch(() => []),
        client.getFiscalPeriodStatus({ companyCode, fiscalYear: cutOffDate.substring(0, 4), fiscalPeriod: '' }).catch(() => [])
      ]);

      const validator = new CutOffValidator({ cutOffDate });
      const results   = await validator.validateAll({
        parkedDocuments  : parkedDocs,
        openAPInvoices   : openAP,
        openARInvoices   : openAR,
        openGRIR         : openGRIR,
        assetTransactions: assetTxns,
        journalEntries   : [],
        periodStatus
      });

      const fails    = results.filter(r => r.result === 'FAIL');
      const critical = fails.filter(r => r.severity === 'CRITICAL' || r.checkType === 'PERIOD_CLOSE');

      return {
        companyCode,
        cutOffDate,
        totalIssues       : fails.length,
        criticalIssues    : critical.length,
        unpostedDocuments : results.filter(r => r.checkType === 'PARKED_DOCUMENT' && r.result === 'FAIL').length,
        parkedDocuments   : parkedDocs.length,
        openGRIR          : results.filter(r => r.checkType === 'OPEN_GR_IR' && r.result === 'FAIL').length,
        missingAccruals   : results.filter(r => r.checkType === 'ACCRUAL_MISSING').length,
        isClean           : fails.length === 0,
        issues            : fails.map(r => ({
          issueType  : r.checkType,
          objectType : r.objectType,
          objectKey  : r.objectKey,
          description: r.objectDescription,
          amount     : r.amount,
          currency   : r.currency,
          severity   : r.severity ?? 'MEDIUM',
          action     : r.actionRequired
        }))
      };
    });

    this.on('uploadSnapshot', async (req) => {
      const { runId, content, fileName, fileType } = req.data;
      const records = await this._parseSnapshotFile(content, fileType, fileName);

      const run = await SELECT.one.from(Runs).where({ ID: runId });
      if (!run) return req.error(404, 'Run not found');

      const entries = records.map(r => ({
        run_ID      : runId,
        snapshotType: 'MIGRATION_EXTRACT',
        glAccount   : r.glAccount,
        companyCode : run.companyCode,
        fiscalYear  : run.fiscalYear,
        fiscalPeriod: run.fiscalPeriod,
        currency    : r.currency ?? 'USD',
        balance     : parseFloat(r.balance ?? 0),
        debitBalance: parseFloat(r.debitBalance ?? 0),
        creditBalance: parseFloat(r.creditBalance ?? 0),
        uploadedAt  : new Date(),
        sourceFileName: fileName
      }));

      await DELETE.from(Snapshots).where({ run_ID: runId });
      await INSERT.into(Snapshots).entries(entries);

      return {
        success      : true,
        recordsLoaded: entries.length,
        errors       : records.length - entries.length,
        message      : `Loaded ${entries.length} GL account balances from ${fileName}`
      };
    });

    this.on('compareWithSnapshot', async (req) => {
      const { runId } = req.data;
      const run = await SELECT.one.from(Runs).where({ ID: runId });
      if (!run) return req.error(404, 'Run not found');

      const snapshots = await SELECT.from(Snapshots).where({ run_ID: runId });
      if (!snapshots.length) return req.error(400, 'No snapshot uploaded for this run');

      const client = new S4HanaClient(req);
      await client.init();

      const s4Balances = await client.getTrialBalance({
        companyCode : run.companyCode,
        fiscalYear  : run.fiscalYear,
        fiscalPeriod: run.fiscalPeriod
      });

      const s4Map  = _.keyBy(s4Balances, 'glAccount');
      const snapMap = _.keyBy(snapshots, 'glAccount');
      const allAccts = _.union(Object.keys(s4Map), Object.keys(snapMap));

      const details = allAccts.map(acct => {
        const s4    = s4Map[acct];
        const snap  = snapMap[acct];
        const s4Bal = s4?.closingBalance ?? 0;
        const snapBal = parseFloat(snap?.balance ?? 0);
        const variance = _.round(s4Bal - snapBal, 5);
        return {
          glAccount    : acct,
          glAccountName: s4?.glAccountName ?? snap?.glAccount ?? '',
          s4Balance    : s4Bal,
          sourceBalance: snapBal,
          variance,
          result       : Math.abs(variance) <= 0.01 ? 'MATCH' : 'MISMATCH'
        };
      });

      const mismatched  = details.filter(d => d.result === 'MISMATCH');
      const totalVar    = _.sumBy(mismatched, d => Math.abs(d.variance));
      const currency    = s4Balances[0]?.currency ?? snapshots[0]?.currency ?? '';

      return {
        totalAccounts: allAccts.length,
        matched      : details.filter(d => d.result === 'MATCH').length,
        mismatched   : mismatched.length,
        totalVariance: totalVar,
        currency,
        details
      };
    });

    this.on('getDashboard', async (req) => {
      const { companyCode } = req.data;
      const filter = companyCode ? { companyCode } : {};

      const runs = await SELECT.from(Runs)
        .where(filter)
        .orderBy('createdAt desc')
        .limit(10);

      const lastRun   = runs[0];
      const summary   = lastRun ? await SELECT.one.from(Summaries).where({ run_ID: lastRun.ID }) : null;
      const openItems = await SELECT.from(Items).where({ result: 'FAIL' });

      return {
        totalRuns           : runs.length,
        lastRunDate         : lastRun?.createdAt,
        lastRunStatus       : lastRun?.status,
        lastRunScore        : summary?.overallScore ?? 0,
        openIssues          : openItems.length,
        criticalIssues      : openItems.filter(i => i.severity === 'CRITICAL').length,
        glAccountsValidated : runs.reduce((s, r) => s + (r.totalChecks ?? 0), 0),
        cutOffItemsChecked  : 0,
        recentRuns          : runs.map(r => ({
          runId     : r.ID,
          runNumber : r.runNumber,
          runDate   : r.createdAt,
          status    : r.status,
          score     : 0,
          issues    : r.failedChecks ?? 0
        })),
        trendData: []
      };
    });

    this.on('getTrialBalance', async (req) => {
      const { companyCode, fiscalYear, fiscalPeriod } = req.data;
      const client = new S4HanaClient(req);
      await client.init();

      const accounts = await client.getTrialBalance({ companyCode, fiscalYear, fiscalPeriod });

      const totalDebits  = _.round(_.sumBy(accounts, 'periodDebits'), 5);
      const totalCredits = _.round(_.sumBy(accounts, 'periodCredits'), 5);
      const variance     = _.round(Math.abs(totalDebits - totalCredits), 5);
      const currency     = accounts[0]?.currency ?? '';

      return {
        companyCode,
        fiscalYear,
        fiscalPeriod,
        currency,
        totalDebits,
        totalCredits,
        isBalanced : variance <= 0.01,
        variance,
        accounts   : accounts.map(a => ({
          glAccount     : a.glAccount,
          glAccountName : a.glAccountName,
          accountType   : a.accountType,
          openingBalance: a.openingBalance,
          periodDebits  : a.periodDebits,
          periodCredits : a.periodCredits,
          closingBalance: a.closingBalance
        }))
      };
    });

    await super.init();
  }

  // ─── Core Run Execution ───────────────────────────────────────────────────

  async _executeRun(runId, req, { configId } = {}) {
    const { Runs, Items, GLResults, CutOffResults, Summaries, Snapshots, Configs } = this.entities;

    const run = await SELECT.one.from(Runs).where({ ID: runId });
    if (!run) throw new Error(`Run ${runId} not found`);

    const config = configId
      ? await SELECT.one.from(Configs).where({ ID: configId })
      : await SELECT.one.from(Configs).where({ companyCode: run.companyCode, isActive: true });

    const client = new S4HanaClient(req);
    await client.init();

    let totalChecks = 0, passedChecks = 0, failedChecks = 0, warningChecks = 0;

    // ── Step 1: GL Balance Validation ──────────────────────────────────────

    const glBalanceResults = [];
    const cutOffResultRows = [];

    if (run.runType === 'FULL' || run.runType === 'GL_ONLY') {
      const [rawBalances, masterData, snapshots] = await Promise.all([
        client.getTrialBalance({
          companyCode : run.companyCode,
          fiscalYear  : run.fiscalYear,
          fiscalPeriod: run.fiscalPeriod
        }),
        client.getGLAccountMaster({ companyCode: run.companyCode }),
        SELECT.from(Snapshots).where({ run_ID: runId })
      ]);

      const glValidator = new GLValidator({
        varianceThresholdAmt: config?.varianceThresholdAmt ?? 0.01,
        varianceThresholdPct: config?.varianceThresholdPct ?? 0.001
      });

      const glResults = await glValidator.validateAll({
        glBalances: rawBalances,
        masterData,
        snapshots : snapshots.map(s => ({ glAccount: s.glAccount, balance: s.balance }))
      });

      const trialBalance = glValidator.validateTrialBalance(rawBalances);

      for (const r of glResults) {
        glBalanceResults.push({ ...r, run_ID: runId, fiscalYear: run.fiscalYear, fiscalPeriod: run.fiscalPeriod, companyCode: run.companyCode });
        totalChecks++;
        if (r.result === 'PASS')    passedChecks++;
        else if (r.result === 'FAIL') failedChecks++;
        else if (r.result === 'WARNING') warningChecks++;
      }

      // Trial balance summary item
      totalChecks++;
      if (trialBalance.isBalanced) passedChecks++;
      else failedChecks++;
    }

    // ── Step 2: Cut-Off Validation ─────────────────────────────────────────

    if (run.runType === 'FULL' || run.runType === 'CUTOFF_ONLY') {
      const fromDate = dayjs(run.cutOffDate).subtract(90, 'day').format('YYYY-MM-DD');

      const [parkedDocs, openAP, openAR, openGRIR, assetTxns] = await Promise.all([
        client.getParkedDocuments({ companyCode: run.companyCode, fromDate, toDate: run.cutOffDate }).catch(() => []),
        client.getOpenAPInvoices({ companyCode: run.companyCode, upToDate: run.cutOffDate }).catch(() => []),
        client.getOpenARInvoices({ companyCode: run.companyCode, upToDate: run.cutOffDate }).catch(() => []),
        client.getOpenGRIRItems({ companyCode: run.companyCode, upToDate: run.cutOffDate }).catch(() => []),
        client.getAssetTransactions({ companyCode: run.companyCode, fromDate, toDate: run.cutOffDate }).catch(() => [])
      ]);

      const cutOffValidator = new CutOffValidator({ cutOffDate: run.cutOffDate });
      const coResults = await cutOffValidator.validateAll({
        parkedDocuments : parkedDocs,
        openAPInvoices  : openAP,
        openARInvoices  : openAR,
        openGRIR        : openGRIR,
        assetTransactions: assetTxns
      });

      for (const r of coResults) {
        cutOffResultRows.push({ ...r, run_ID: runId });
        totalChecks++;
        if (r.result === 'PASS')    passedChecks++;
        else if (r.result === 'FAIL') failedChecks++;
        else if (r.result === 'WARNING') warningChecks++;
      }
    }

    // ── Step 3: Persist Results ────────────────────────────────────────────

    if (glBalanceResults.length) await INSERT.into(GLResults).entries(glBalanceResults);
    if (cutOffResultRows.length) await INSERT.into(CutOffResults).entries(cutOffResultRows);

    const overallResult = failedChecks > 0 ? 'FAIL' : warningChecks > 0 ? 'WARNING' : 'PASS';
    const glValidator   = new GLValidator();
    const score         = glValidator.computeScore(glBalanceResults, cutOffResultRows);

    await INSERT.into(Summaries).entries({
      run_ID          : runId,
      totalGLAccounts : glBalanceResults.length,
      glAccountsPassed: glBalanceResults.filter(r => r.result === 'PASS').length,
      glAccountsFailed: glBalanceResults.filter(r => r.result === 'FAIL').length,
      totalCutOffItems: cutOffResultRows.length,
      cutOffPassed    : cutOffResultRows.filter(r => r.result === 'PASS').length,
      cutOffFailed    : cutOffResultRows.filter(r => r.result === 'FAIL').length,
      unpostedDocuments: cutOffResultRows.filter(r => r.checkType === 'PARKED_DOCUMENT' && r.result === 'FAIL').length,
      glBalancesValid : glBalanceResults.every(r => r.result !== 'FAIL'),
      cutOffDataValid : cutOffResultRows.every(r => r.result !== 'FAIL'),
      overallScore    : score
    });

    await UPDATE(Runs, runId).with({
      status       : 'COMPLETED',
      completedAt  : new Date(),
      totalChecks,
      passedChecks,
      failedChecks,
      warningChecks,
      overallResult
    });
  }

  // ─── Export ───────────────────────────────────────────────────────────────

  async _exportReport(runId, format, req) {
    const { Runs, GLResults, CutOffResults, Summaries } = this.entities;

    const [run, glResults, cutOffResults, summary] = await Promise.all([
      SELECT.one.from(Runs).where({ ID: runId }),
      SELECT.from(GLResults).where({ run_ID: runId }),
      SELECT.from(CutOffResults).where({ run_ID: runId }),
      SELECT.one.from(Summaries).where({ run_ID: runId })
    ]);

    const generator = new ReportGenerator({ run, glResults, cutOffResults, summary });

    if (format === 'csv') {
      const glCSV     = generator.toGLCSV();
      const cutOffCSV = generator.toCutOffCSV();
      return {
        downloadUrl: `data:text/csv;base64,${Buffer.from(glCSV).toString('base64')}`,
        fileName   : `recon_gl_${run.runNumber}.csv`,
        fileSize   : glCSV.length
      };
    }

    const json = generator.toJSON();
    const jsonStr = JSON.stringify(json, null, 2);
    return {
      downloadUrl: `data:application/json;base64,${Buffer.from(jsonStr).toString('base64')}`,
      fileName   : `recon_${run.runNumber}.json`,
      fileSize   : jsonStr.length
    };
  }

  // ─── Snapshot Parsing ────────────────────────────────────────────────────

  async _parseSnapshotFile(base64Content, fileType, fileName) {
    const buffer = Buffer.from(base64Content, 'base64');
    const text   = buffer.toString('utf8');

    if (fileType === 'csv' || fileName.endsWith('.csv')) {
      const lines   = text.split('\n').filter(l => l.trim());
      const headers = lines[0].split(',').map(h => h.trim().replace(/"/g,''));

      return lines.slice(1).map(line => {
        const cols = line.split(',').map(c => c.trim().replace(/"/g,''));
        const row  = {};
        headers.forEach((h, i) => { row[h] = cols[i]; });
        return {
          glAccount   : row.GLAccount ?? row.gl_account ?? row['GL Account'],
          balance     : row.Balance   ?? row.balance    ?? row['Closing Balance'],
          debitBalance: row.DebitBalance ?? row.debit_balance,
          creditBalance:row.CreditBalance ?? row.credit_balance,
          currency    : row.Currency  ?? row.currency
        };
      }).filter(r => r.glAccount);
    }

    throw new Error('Unsupported file type. Please upload a CSV file.');
  }

  async _nextRunNumber() {
    const { Runs } = this.entities;
    const last = await SELECT.one.from(Runs).columns('runNumber').orderBy('createdAt desc');
    if (!last?.runNumber) return 'RECON-0001';
    const num = parseInt(last.runNumber.split('-')[1] ?? '0', 10);
    return `RECON-${String(num + 1).padStart(4, '0')}`;
  }
};
