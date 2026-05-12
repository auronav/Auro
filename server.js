'use strict';

/**
 * Standalone SAP Reconciliation Server
 * Connects directly to SAP S/4HANA Public Cloud via OData APIs.
 * Run: node server.js
 */

const express  = require('express');
const axios    = require('axios');
const path     = require('path');
const fs       = require('fs');
require('dotenv').config();

const app  = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'app', 'webapp')));

// ── SAP Connection Config ────────────────────────────────────────────────────

const SAP_CONFIG = {
  baseUrl  : process.env.S4HANA_BASE_URL,
  user     : process.env.S4HANA_USER,
  pass     : process.env.S4HANA_PASS,
  client   : process.env.SAP_CLIENT   || '100',
  chartOfAccounts: process.env.CHART_OF_ACCOUNTS || 'INT',
  grirAccount   : process.env.GRIR_ACCOUNT       || '0019300000'
};

function sapAuth() {
  return 'Basic ' + Buffer.from(`${SAP_CONFIG.user}:${SAP_CONFIG.pass}`).toString('base64');
}

function isSAPConfigured() {
  return !!(SAP_CONFIG.baseUrl && SAP_CONFIG.user && SAP_CONFIG.pass);
}

// ── SAP OData Caller ─────────────────────────────────────────────────────────

async function sapGet(service, entity, params = {}) {
  if (!isSAPConfigured()) throw new Error('SAP_NOT_CONFIGURED');

  const parts = [];
  if (params.$filter)  parts.push(`$filter=${encodeURIComponent(params.$filter)}`);
  if (params.$select)  parts.push(`$select=${params.$select}`);
  if (params.$expand)  parts.push(`$expand=${params.$expand}`);
  if (params.$orderby) parts.push(`$orderby=${params.$orderby}`);
  if (params.$top)     parts.push(`$top=${params.$top}`);
  if (params.$skip)    parts.push(`$skip=${params.$skip ?? 0}`);
  if (params.$format)  parts.push(`$format=${params.$format}`);

  const url = `${SAP_CONFIG.baseUrl}/sap/opu/odata/sap/${service}/${entity}${parts.length ? '?' + parts.join('&') : ''}`;

  const resp = await axios.get(url, {
    headers: {
      Authorization : sapAuth(),
      Accept        : 'application/json',
      'sap-client'  : SAP_CONFIG.client,
      'x-csrf-token': 'Fetch'
    },
    timeout: 30000
  });

  return resp.data?.d?.results ?? resp.data?.value ?? resp.data;
}

// ── In-memory run store (replaces HANA for standalone mode) ─────────────────

const store = {
  runs      : [],
  glResults : [],
  coResults : [],
  summaries : [],
  snapshots : [],
  configs   : []
};

let runCounter = 0;
function nextRunNumber() { return `RECON-${String(++runCounter).padStart(4,'0')}`; }
function uuid() { return Math.random().toString(36).slice(2) + Date.now().toString(36); }

// ── Reconciliation Logic ─────────────────────────────────────────────────────

async function fetchGLBalances(companyCode, fiscalYear, fiscalPeriod) {
  const data = await sapGet('API_GLACCOUNT_BALANCE_SRV', 'A_GLAccountBalance', {
    $filter : `CompanyCode eq '${companyCode}' and FiscalYear eq '${fiscalYear}' and FiscalPeriod eq '${fiscalPeriod}'`,
    $select : 'GLAccount,CompanyCode,FiscalYear,FiscalPeriod,Currency,GLAcctBalanceDebitAmtInCoCodeCrcy,GLAcctBalanceCreditAmtInCoCodeCrcy,GLAcctBalanceAmtInCoCodeCrcy,OpeningBalanceAmount',
    $top    : 10000
  });
  return (Array.isArray(data) ? data : []).map(b => ({
    glAccount     : b.GLAccount,
    companyCode   : b.CompanyCode,
    fiscalYear    : b.FiscalYear,
    fiscalPeriod  : b.FiscalPeriod,
    currency      : b.Currency,
    openingBalance: parseFloat(b.OpeningBalanceAmount ?? 0),
    periodDebits  : parseFloat(b.GLAcctBalanceDebitAmtInCoCodeCrcy ?? 0),
    periodCredits : parseFloat(b.GLAcctBalanceCreditAmtInCoCodeCrcy ?? 0),
    closingBalance: parseFloat(b.GLAcctBalanceAmtInCoCodeCrcy ?? 0)
  }));
}

async function fetchGLMaster(companyCode) {
  const data = await sapGet('API_GLACCOUNTMASTER_SRV', 'A_GLAccountText', {
    $filter: `Language eq 'EN'`,
    $select: 'GLAccount,GLAccountName,AccountType,IsBalanceSheetAccount',
    $top   : 10000
  });
  const map = {};
  (Array.isArray(data) ? data : []).forEach(a => { map[a.GLAccount] = a; });
  return map;
}

async function fetchParkedDocs(companyCode, fromDate, toDate) {
  try {
    const data = await sapGet('API_JOURNALENTRYITEMBASIC_SRV', 'A_PreliminaryPosting', {
      $filter: `CompanyCode eq '${companyCode}' and DocumentDate ge datetime'${fromDate}T00:00:00' and DocumentDate le datetime'${toDate}T23:59:59'`,
      $select: 'CompanyCode,PreliminaryPostingUUID,AccountingDocumentType,DocumentDate,AmountInCompanyCodeCurrency,CompanyCodeCurrency,PreliminaryPostingStatus',
      $top   : 5000
    });
    return Array.isArray(data) ? data : [];
  } catch { return []; }
}

async function fetchOpenGRIR(companyCode, upToDate) {
  try {
    const data = await sapGet('API_JOURNALENTRYITEMBASIC_SRV', 'A_JournalEntryItem', {
      $filter: `CompanyCode eq '${companyCode}' and GLAccount eq '${SAP_CONFIG.grirAccount}' and PostingDate le datetime'${upToDate}T23:59:59' and IsCleared eq false`,
      $select: 'CompanyCode,AccountingDocument,GLAccount,AmountInCompanyCodeCurrency,CompanyCodeCurrency,PostingDate',
      $top   : 5000
    });
    return Array.isArray(data) ? data : [];
  } catch { return []; }
}

// ── Validation Helpers ────────────────────────────────────────────────────────

function validateGLAccount(bal, masterMap, snapMap, varAmt = 0.01) {
  const opening = bal.openingBalance;
  const debits  = bal.periodDebits;
  const credits = bal.periodCredits;
  const closing = bal.closingBalance;
  const computed = Math.round((opening + debits - credits) * 100000) / 100000;
  const eqVar    = Math.abs(closing - computed);

  const master   = masterMap[bal.glAccount] ?? {};
  const snap     = snapMap[bal.glAccount];

  let result = 'PASS';
  const msgs = [];

  if (eqVar > varAmt) {
    result = 'FAIL';
    msgs.push(`Balance equation mismatch: computed ${computed.toFixed(2)}, system ${closing.toFixed(2)}, variance ${eqVar.toFixed(5)}`);
  }

  let expectedBalance = null, variance = null, variancePct = null;
  if (snap) {
    expectedBalance = parseFloat(snap.balance ?? 0);
    variance        = Math.round((closing - expectedBalance) * 100000) / 100000;
    variancePct     = expectedBalance !== 0 ? Math.round((variance / Math.abs(expectedBalance)) * 10000000) / 100000 : null;
    if (Math.abs(variance) > varAmt) {
      result = 'FAIL';
      msgs.push(`Snapshot mismatch: S/4 ${closing.toFixed(2)} vs source ${expectedBalance.toFixed(2)}, variance ${variance.toFixed(2)}`);
    }
  }

  return {
    glAccount      : bal.glAccount,
    glAccountName  : master.GLAccountName ?? '',
    accountType    : master.AccountType   ?? '',
    companyCode    : bal.companyCode,
    fiscalYear     : bal.fiscalYear,
    fiscalPeriod   : bal.fiscalPeriod,
    currency       : bal.currency,
    openingBalance : opening,
    totalDebits    : debits,
    totalCredits   : credits,
    closingBalance : closing,
    expectedBalance,
    variance       : variance ?? eqVar,
    variancePct,
    debitCreditCheck: eqVar <= varAmt,
    balanceCheck    : eqVar <= varAmt,
    result,
    message        : msgs.join(' | ') || 'All checks passed',
    isReconciled   : false
  };
}

function checkParkedDoc(doc, cutOffDate) {
  const docDate    = new Date(doc.DocumentDate);
  const cutOff     = new Date(cutOffDate);
  const isBeforeCO = docDate <= cutOff;
  return {
    checkType      : 'PARKED_DOCUMENT',
    objectType     : 'JOURNAL_ENTRY',
    objectKey      : doc.PreliminaryPostingUUID ?? '',
    objectDescription: `${doc.AccountingDocumentType ?? ''} - ${doc.DocumentDate}`,
    companyCode    : doc.CompanyCode,
    documentType   : doc.AccountingDocumentType,
    documentDate   : doc.DocumentDate,
    amount         : parseFloat(doc.AmountInCompanyCodeCurrency ?? 0),
    currency       : doc.CompanyCodeCurrency,
    status         : doc.PreliminaryPostingStatus ?? 'PARKED',
    result         : isBeforeCO ? 'FAIL' : 'PASS',
    isBeforeCutOff : isBeforeCO,
    discrepancy    : isBeforeCO ? `Parked document dated ${doc.DocumentDate} not posted before cut-off ${cutOffDate}` : null,
    actionRequired : isBeforeCO ? 'Post or reverse this parked document immediately.' : null
  };
}

function checkGRIR(item, cutOffDate) {
  const postDate   = new Date(item.PostingDate);
  const cutOff     = new Date(cutOffDate);
  const isBeforeCO = postDate <= cutOff;
  const ageInDays  = Math.floor((cutOff - postDate) / 86400000);
  return {
    checkType      : 'OPEN_GR_IR',
    objectType     : 'GR_IR',
    objectKey      : item.AccountingDocument,
    objectDescription: `GR/IR ${item.AccountingDocument} - Age ${ageInDays} days`,
    companyCode    : item.CompanyCode,
    documentNumber : item.AccountingDocument,
    documentType   : 'WE',
    postingDate    : item.PostingDate,
    amount         : parseFloat(item.AmountInCompanyCodeCurrency ?? 0),
    currency       : item.CompanyCodeCurrency,
    status         : 'OPEN',
    result         : isBeforeCO ? 'FAIL' : 'PASS',
    isBeforeCutOff : isBeforeCO,
    discrepancy    : isBeforeCO ? `Open GR/IR item ${item.AccountingDocument} (${ageInDays}d old) not cleared at cut-off` : null,
    actionRequired : isBeforeCO ? 'Post matching invoice (MIRO) or raise accrual.' : null,
    severity       : ageInDays > 30 ? 'CRITICAL' : ageInDays > 7 ? 'HIGH' : 'MEDIUM'
  };
}

// ── Core run execution ────────────────────────────────────────────────────────

async function executeRun(run) {
  const snapMap = {};
  store.snapshots.filter(s => s.run_ID === run.ID)
    .forEach(s => { snapMap[s.glAccount] = s; });

  const config = store.configs.find(c => c.companyCode === run.companyCode && c.isActive) ?? {};
  const varAmt = config.varianceThresholdAmt ?? 0.01;

  let glResults = [], coResults = [];

  // ── GL Validation ──────────────────────────────────────────────────────────
  if (run.runType === 'FULL' || run.runType === 'GL_ONLY') {
    const [balances, masterMap] = await Promise.all([
      fetchGLBalances(run.companyCode, run.fiscalYear, run.fiscalPeriod),
      fetchGLMaster(run.companyCode)
    ]);

    glResults = balances.map(b => ({
      ...validateGLAccount(b, masterMap, snapMap, varAmt),
      ID    : uuid(),
      run_ID: run.ID
    }));
  }

  // ── Cut-Off Validation ────────────────────────────────────────────────────
  if (run.runType === 'FULL' || run.runType === 'CUTOFF_ONLY') {
    const from90 = new Date(new Date(run.cutOffDate) - 90 * 86400000).toISOString().slice(0,10);

    const [parked, grirItems] = await Promise.all([
      fetchParkedDocs(run.companyCode, from90, run.cutOffDate),
      fetchOpenGRIR(run.companyCode, run.cutOffDate)
    ]);

    coResults = [
      ...parked.map(d => ({ ...checkParkedDoc(d, run.cutOffDate), ID: uuid(), run_ID: run.ID })),
      ...grirItems.map(i => ({ ...checkGRIR(i, run.cutOffDate),   ID: uuid(), run_ID: run.ID }))
    ];
  }

  // ── Persist & Summarise ───────────────────────────────────────────────────
  store.glResults.push(...glResults);
  store.coResults.push(...coResults);

  const all      = [...glResults, ...coResults];
  const passed   = all.filter(r => r.result === 'PASS').length;
  const failed   = all.filter(r => r.result === 'FAIL').length;
  const warnings = all.filter(r => r.result === 'WARNING').length;
  const score    = all.length ? Math.round(((passed + warnings * 0.5) / all.length) * 10000) / 100 : 100;
  const tbDebits  = glResults.reduce((s, r) => s + (r.totalDebits  ?? 0), 0);
  const tbCredits = glResults.reduce((s, r) => s + (r.totalCredits ?? 0), 0);
  const tbVar     = Math.abs(tbDebits - tbCredits);

  store.summaries.push({
    ID              : uuid(),
    run_ID          : run.ID,
    totalGLAccounts : glResults.length,
    glAccountsPassed: glResults.filter(r => r.result === 'PASS').length,
    glAccountsFailed: glResults.filter(r => r.result === 'FAIL').length,
    totalCutOffItems: coResults.length,
    cutOffPassed    : coResults.filter(r => r.result === 'PASS').length,
    cutOffFailed    : coResults.filter(r => r.result === 'FAIL').length,
    unpostedDocuments: coResults.filter(r => r.checkType === 'PARKED_DOCUMENT' && r.result === 'FAIL').length,
    trialBalanceMatch: tbVar <= 0.01,
    glBalancesValid : glResults.every(r => r.result !== 'FAIL'),
    cutOffDataValid : coResults.every(r => r.result !== 'FAIL'),
    overallScore    : score
  });

  Object.assign(run, {
    status       : 'COMPLETED',
    completedAt  : new Date().toISOString(),
    totalChecks  : all.length,
    passedChecks : passed,
    failedChecks : failed,
    warningChecks: warnings,
    overallResult: failed > 0 ? 'FAIL' : warnings > 0 ? 'WARNING' : 'PASS'
  });
}

// ── API Routes ────────────────────────────────────────────────────────────────

// Connection test
app.get('/api/sap/test', async (req, res) => {
  if (!isSAPConfigured()) {
    return res.json({ connected: false, message: 'SAP credentials not configured in .env file.' });
  }
  try {
    await sapGet('API_COMPANYCODE_SRV', 'A_CompanyCode', { $top: 1, $select: 'CompanyCode,CompanyCodeName' });
    res.json({ connected: true, message: `Connected to ${SAP_CONFIG.baseUrl}`, client: SAP_CONFIG.client });
  } catch (e) {
    res.json({ connected: false, message: e.message });
  }
});

// Trigger run
app.post('/api/reconciliation/triggerReconciliation', async (req, res) => {
  const { companyCode, fiscalYear, fiscalPeriod, cutOffDate, runType = 'FULL', description } = req.body;
  if (!companyCode || !fiscalYear || !fiscalPeriod || !cutOffDate)
    return res.status(400).json({ error: { message: 'Missing required fields' } });

  const run = {
    ID: uuid(), runNumber: nextRunNumber(), companyCode, fiscalYear, fiscalPeriod,
    cutOffDate, runType, description: description ?? `Reconciliation ${companyCode} ${fiscalYear}/${fiscalPeriod}`,
    status: 'RUNNING', createdAt: new Date().toISOString(), startedAt: new Date().toISOString(),
    totalChecks: 0, passedChecks: 0, failedChecks: 0, warningChecks: 0
  };
  store.runs.push(run);
  res.json({ runId: run.ID, runNumber: run.runNumber, status: 'RUNNING', message: 'Run started.' });

  executeRun(run).catch(e => {
    run.status = 'FAILED';
    run.notes  = e.message;
    console.error('Run failed:', e.message);
  });
});

// Get runs
app.get('/api/reconciliation/Runs', (req, res) => {
  const runs = [...store.runs].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  res.json({ value: runs });
});

app.get('/api/reconciliation/Runs\\(:id\\)', (req, res) => {
  const run = store.runs.find(r => r.ID === req.params.id);
  run ? res.json(run) : res.status(404).json({ error: { message: 'Not found' } });
});

// GL Results
app.get('/api/reconciliation/GLResults', (req, res) => {
  const filter = req.query.$filter ?? '';
  const match  = filter.match(/run_ID eq ([a-z0-9]+)/);
  const runId  = match?.[1];
  const rows   = runId ? store.glResults.filter(r => r.run_ID === runId) : store.glResults;
  res.json({ value: rows.sort((a, b) => (a.result === 'FAIL' ? -1 : 1)) });
});

// Cut-Off Results
app.get('/api/reconciliation/CutOffResults', (req, res) => {
  const filter = req.query.$filter ?? '';
  const match  = filter.match(/run_ID eq ([a-z0-9]+)/);
  const runId  = match?.[1];
  const rows   = runId ? store.coResults.filter(r => r.run_ID === runId) : store.coResults;
  res.json({ value: rows.sort((a, b) => (a.result === 'FAIL' ? -1 : 1)) });
});

// Summaries
app.get('/api/reconciliation/Summaries', (req, res) => {
  res.json({ value: store.summaries });
});

// Dashboard
app.post('/api/reconciliation/getDashboard', (req, res) => {
  const runs = [...store.runs].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  const last = runs[0];
  const lastSummary = last ? store.summaries.find(s => s.run_ID === last.ID) : null;
  const openIssues = store.glResults.filter(r => r.result === 'FAIL').length
                   + store.coResults.filter(r => r.result === 'FAIL').length;
  res.json({
    totalRuns          : runs.length,
    lastRunDate        : last?.createdAt,
    lastRunStatus      : last?.status,
    lastRunScore       : lastSummary?.overallScore ?? 0,
    openIssues,
    criticalIssues     : store.coResults.filter(r => r.result === 'FAIL' && r.severity === 'CRITICAL').length,
    glAccountsValidated: store.glResults.length,
    cutOffItemsChecked : store.coResults.length,
    recentRuns         : runs.slice(0, 10).map(r => {
      const s = store.summaries.find(x => x.run_ID === r.ID);
      return { runId: r.ID, runNumber: r.runNumber, runDate: r.createdAt, status: r.status, score: s?.overallScore ?? 0, issues: r.failedChecks ?? 0 };
    }),
    trendData: []
  });
});

// Trial Balance
app.post('/api/reconciliation/getTrialBalance', async (req, res) => {
  const { companyCode, fiscalYear, fiscalPeriod } = req.body;
  try {
    const [balances, masterMap] = await Promise.all([
      fetchGLBalances(companyCode, fiscalYear, fiscalPeriod),
      fetchGLMaster(companyCode)
    ]);
    const totalDebits  = balances.reduce((s, b) => s + b.periodDebits,  0);
    const totalCredits = balances.reduce((s, b) => s + b.periodCredits, 0);
    const variance     = Math.abs(totalDebits - totalCredits);
    res.json({
      companyCode, fiscalYear, fiscalPeriod,
      currency    : balances[0]?.currency ?? '',
      totalDebits, totalCredits, variance,
      isBalanced  : variance <= 0.01,
      accounts    : balances.map(b => ({
        glAccount     : b.glAccount,
        glAccountName : masterMap[b.glAccount]?.GLAccountName ?? '',
        accountType   : masterMap[b.glAccount]?.AccountType   ?? '',
        openingBalance: b.openingBalance,
        periodDebits  : b.periodDebits,
        periodCredits : b.periodCredits,
        closingBalance: b.closingBalance
      }))
    });
  } catch (e) {
    res.status(500).json({ error: { message: e.message } });
  }
});

// Quick GL validate
app.post('/api/reconciliation/validateGLBalances', async (req, res) => {
  const { companyCode, fiscalYear, fiscalPeriod } = req.body;
  try {
    const [balances, masterMap] = await Promise.all([
      fetchGLBalances(companyCode, fiscalYear, fiscalPeriod),
      fetchGLMaster(companyCode)
    ]);
    const results = balances.map(b => validateGLAccount(b, masterMap, {}, 0.01));
    const tb      = Math.abs(results.reduce((s, r) => s + r.totalDebits, 0) - results.reduce((s, r) => s + r.totalCredits, 0));
    res.json({
      companyCode, fiscalYear, fiscalPeriod,
      totalAccounts  : results.length,
      validAccounts  : results.filter(r => r.result === 'PASS').length,
      invalidAccounts: results.filter(r => r.result !== 'PASS').length,
      totalVariance  : results.reduce((s, r) => s + Math.abs(r.variance ?? 0), 0),
      trialBalanced  : tb <= 0.01,
      issues         : results.filter(r => r.result !== 'PASS').map(r => ({
        glAccount: r.glAccount, accountName: r.glAccountName,
        issueType: r.result, description: r.message, amount: r.variance ?? 0, severity: 'HIGH'
      }))
    });
  } catch (e) { res.status(500).json({ error: { message: e.message } }); }
});

// Quick Cut-Off validate
app.post('/api/reconciliation/validateCutOffData', async (req, res) => {
  const { companyCode, cutOffDate } = req.body;
  try {
    const from90 = new Date(new Date(cutOffDate) - 90 * 86400000).toISOString().slice(0,10);
    const [parked, grirItems] = await Promise.all([
      fetchParkedDocs(companyCode, from90, cutOffDate),
      fetchOpenGRIR(companyCode, cutOffDate)
    ]);
    const coRes   = [
      ...parked.map(d => checkParkedDoc(d, cutOffDate)),
      ...grirItems.map(i => checkGRIR(i, cutOffDate))
    ];
    const fails   = coRes.filter(r => r.result === 'FAIL');
    res.json({
      companyCode, cutOffDate,
      totalIssues      : fails.length,
      criticalIssues   : fails.filter(r => r.severity === 'CRITICAL').length,
      unpostedDocuments: fails.filter(r => r.checkType === 'PARKED_DOCUMENT').length,
      parkedDocuments  : parked.length,
      openGRIR         : fails.filter(r => r.checkType === 'OPEN_GR_IR').length,
      missingAccruals  : 0,
      isClean          : fails.length === 0,
      issues           : fails.map(r => ({ issueType: r.checkType, objectType: r.objectType, objectKey: r.objectKey, description: r.objectDescription, amount: r.amount, currency: r.currency, severity: r.severity ?? 'MEDIUM', action: r.actionRequired }))
    });
  } catch (e) { res.status(500).json({ error: { message: e.message } }); }
});

// Upload snapshot
app.post('/api/reconciliation/uploadSnapshot', (req, res) => {
  const { runId, content, fileName } = req.body;
  const run = store.runs.find(r => r.ID === runId);
  if (!run) return res.status(404).json({ error: { message: 'Run not found' } });

  const text  = Buffer.from(content, 'base64').toString('utf8');
  const lines = text.split('\n').filter(l => l.trim());
  const hdrs  = lines[0].split(',').map(h => h.trim().replace(/"/g,''));

  const records = lines.slice(1).map(line => {
    const cols = line.split(',').map(c => c.trim().replace(/"/g,''));
    const row  = {};
    hdrs.forEach((h, i) => { row[h] = cols[i]; });
    return {
      ID: uuid(), run_ID: runId, snapshotType: 'MIGRATION_EXTRACT',
      glAccount   : row.GLAccount ?? row.gl_account ?? row['GL Account'],
      companyCode : run.companyCode,
      fiscalYear  : run.fiscalYear,
      fiscalPeriod: run.fiscalPeriod,
      currency    : row.Currency ?? row.currency ?? 'USD',
      balance     : parseFloat(row.Balance ?? row.balance ?? row['Closing Balance'] ?? 0),
      debitBalance: parseFloat(row.DebitBalance ?? 0),
      creditBalance: parseFloat(row.CreditBalance ?? 0),
      sourceFileName: fileName
    };
  }).filter(r => r.glAccount);

  store.snapshots = store.snapshots.filter(s => s.run_ID !== runId);
  store.snapshots.push(...records);

  res.json({ success: true, recordsLoaded: records.length, errors: 0, message: `Loaded ${records.length} accounts from ${fileName}` });
});

// Compare snapshot
app.post('/api/reconciliation/compareWithSnapshot', async (req, res) => {
  const { runId } = req.body;
  const run = store.runs.find(r => r.ID === runId);
  if (!run) return res.status(404).json({ error: { message: 'Run not found' } });

  const snaps = store.snapshots.filter(s => s.run_ID === runId);
  if (!snaps.length) return res.status(400).json({ error: { message: 'No snapshot uploaded' } });

  try {
    const balances = await fetchGLBalances(run.companyCode, run.fiscalYear, run.fiscalPeriod);
    const s4Map    = {};
    balances.forEach(b => { s4Map[b.glAccount] = b; });
    const snapMap  = {};
    snaps.forEach(s => { snapMap[s.glAccount] = s; });

    const allKeys = [...new Set([...Object.keys(s4Map), ...Object.keys(snapMap)])];
    const details = allKeys.map(k => {
      const s4Bal   = s4Map[k]?.closingBalance ?? 0;
      const snapBal = parseFloat(snapMap[k]?.balance ?? 0);
      const variance = Math.round((s4Bal - snapBal) * 100000) / 100000;
      return { glAccount: k, glAccountName: s4Map[k]?.glAccountName ?? '', s4Balance: s4Bal, sourceBalance: snapBal, variance, result: Math.abs(variance) <= 0.01 ? 'MATCH' : 'MISMATCH' };
    });

    const mismatched = details.filter(d => d.result === 'MISMATCH');
    res.json({ totalAccounts: allKeys.length, matched: details.length - mismatched.length, mismatched: mismatched.length, totalVariance: mismatched.reduce((s, d) => s + Math.abs(d.variance), 0), currency: balances[0]?.currency ?? '', details });
  } catch (e) { res.status(500).json({ error: { message: e.message } }); }
});

// Export report
app.post('/api/reconciliation/Runs\\(:id\\)/exportReport', (req, res) => {
  const runId = req.params.id;
  const run   = store.runs.find(r => r.ID === runId);
  if (!run) return res.status(404).json({ error: { message: 'Not found' } });

  const glR = store.glResults.filter(r => r.run_ID === runId);
  const coR = store.coResults.filter(r => r.run_ID === runId);
  const sum = store.summaries.find(s => s.run_ID === runId);

  const report = { run, glResults: glR, cutOffResults: coR, summary: sum };
  const json   = JSON.stringify(report, null, 2);
  res.json({
    downloadUrl: `data:application/json;base64,${Buffer.from(json).toString('base64')}`,
    fileName   : `recon_${run.runNumber}.json`,
    fileSize   : json.length
  });
});

// Configs CRUD
app.get('/api/reconciliation/Configs', (req, res) => res.json({ value: store.configs }));
app.post('/api/reconciliation/Configs', (req, res) => {
  const cfg = { ...req.body, ID: uuid(), createdAt: new Date().toISOString() };
  store.configs.push(cfg);
  res.status(201).json(cfg);
});

// Populate run selects (simple GET with $select)
app.get('/api/reconciliation/Runs\\*', (req, res) => {
  res.json({ value: store.runs.map(r => ({ ID: r.ID, runNumber: r.runNumber, companyCode: r.companyCode, status: r.status })) });
});

// ── Serve UI ──────────────────────────────────────────────────────────────────
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'app', 'webapp', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`\n╔══════════════════════════════════════════════════════╗`);
  console.log(`║  SAP BTP Reconciliation Tool                         ║`);
  console.log(`╠══════════════════════════════════════════════════════╣`);
  console.log(`║  URL    : http://localhost:${PORT}                       ║`);
  console.log(`║  SAP    : ${isSAPConfigured() ? '✅ Configured  ' : '⚠️  Not configured'} (check .env)           ║`);
  console.log(`╚══════════════════════════════════════════════════════╝\n`);
  if (!isSAPConfigured()) {
    console.log('⚠️  To connect to SAP, fill in .env file:');
    console.log('   S4HANA_BASE_URL=https://your-tenant.s4hana.ondemand.com');
    console.log('   S4HANA_USER=your_user');
    console.log('   S4HANA_PASS=your_password\n');
  }
});
