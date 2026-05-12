using sap.reconciliation as recon from '../db/schema';

service ReconciliationService @(path: '/api/reconciliation') {

  // ─── Entities ──────────────────────────────────────────────────────────────

  entity Runs as projection on recon.ReconciliationRun {
    *,
    items       : redirected to Items,
    glResults   : redirected to GLResults,
    cutOffResults: redirected to CutOffResults,
    summaryReport: redirected to Summaries
  } actions {
    action startRun()          returns RunResponse;
    action cancelRun()         returns RunResponse;
    action exportReport(format: String) returns ExportResponse;
    action reprocessFailed()   returns RunResponse;
  };

  entity Items         as projection on recon.ReconciliationItem;
  entity GLResults     as projection on recon.GLBalanceResult actions {
    action markReconciled(remarks: String) returns GLReconcileResponse;
  };
  entity CutOffResults as projection on recon.CutOffResult;
  entity Summaries     as projection on recon.RunSummary;
  entity Configs       as projection on recon.ReconciliationConfig {
    *,
    glAccountRanges : redirected to GLRanges,
    excludedAccounts: redirected to ExcludedAccounts
  };
  entity GLRanges         as projection on recon.GLAccountRange;
  entity ExcludedAccounts as projection on recon.ExcludedAccount;
  entity Snapshots        as projection on recon.SourceSnapshot;

  // ─── Actions ───────────────────────────────────────────────────────────────

  /** Trigger a new reconciliation run directly */
  action triggerReconciliation(
    companyCode  : String(4),
    fiscalYear   : String(4),
    fiscalPeriod : String(3),
    cutOffDate   : Date,
    runType      : String,
    configId     : UUID,
    description  : String
  ) returns RunResponse;

  /** Validate GL balances for a company code / period */
  action validateGLBalances(
    companyCode  : String(4),
    fiscalYear   : String(4),
    fiscalPeriod : String(3)
  ) returns GLValidationResponse;

  /** Validate cut-off data completeness */
  action validateCutOffData(
    companyCode : String(4),
    cutOffDate  : Date
  ) returns CutOffValidationResponse;

  /** Upload source system balance snapshot (CSV/Excel) */
  action uploadSnapshot(
    runId       : UUID,
    content     : LargeString, // base64 encoded file
    fileName    : String,
    fileType    : String       // 'csv' | 'xlsx'
  ) returns UploadResponse;

  /** Compare S/4HANA balances vs uploaded snapshot */
  action compareWithSnapshot(runId: UUID) returns CompareResponse;

  /** Get dashboard KPIs */
  function getDashboard(companyCode: String(4)) returns DashboardData;

  /** Get trial balance */
  function getTrialBalance(
    companyCode  : String(4),
    fiscalYear   : String(4),
    fiscalPeriod : String(3)
  ) returns TrialBalanceData;

  // ─── Return Types ──────────────────────────────────────────────────────────

  type RunResponse {
    runId   : UUID;
    runNumber: String(20);
    status  : String;
    message : String;
  }

  type GLReconcileResponse {
    success : Boolean;
    message : String;
  }

  type ExportResponse {
    downloadUrl : String;
    fileName    : String;
    fileSize    : Integer;
  }

  type UploadResponse {
    success       : Boolean;
    recordsLoaded : Integer;
    errors        : Integer;
    message       : String;
  }

  type CompareResponse {
    totalAccounts    : Integer;
    matched          : Integer;
    mismatched       : Integer;
    totalVariance    : Decimal(25,5);
    currency         : String(5);
    details          : array of CompareDetail;
  }

  type CompareDetail {
    glAccount       : String(10);
    glAccountName   : String(255);
    s4Balance       : Decimal(25,5);
    sourceBalance   : Decimal(25,5);
    variance        : Decimal(25,5);
    result          : String;
  }

  type GLValidationResponse {
    companyCode     : String(4);
    fiscalYear      : String(4);
    fiscalPeriod    : String(3);
    totalAccounts   : Integer;
    validAccounts   : Integer;
    invalidAccounts : Integer;
    totalVariance   : Decimal(25,5);
    trialBalanced   : Boolean;
    issues          : array of GLIssue;
  }

  type GLIssue {
    glAccount   : String(10);
    accountName : String(255);
    issueType   : String(100);
    description : String(500);
    amount      : Decimal(25,5);
    severity    : String(20);
  }

  type CutOffValidationResponse {
    companyCode       : String(4);
    cutOffDate        : Date;
    totalIssues       : Integer;
    criticalIssues    : Integer;
    unpostedDocuments : Integer;
    parkedDocuments   : Integer;
    openGRIR          : Integer;
    missingAccruals   : Integer;
    isClean           : Boolean;
    issues            : array of CutOffIssue;
  }

  type CutOffIssue {
    issueType   : String(100);
    objectType  : String(50);
    objectKey   : String(50);
    description : String(500);
    amount      : Decimal(25,5);
    currency    : String(5);
    severity    : String(20);
    action      : String(500);
  }

  type DashboardData {
    totalRuns           : Integer;
    lastRunDate         : Timestamp;
    lastRunStatus       : String;
    lastRunScore        : Decimal(5,2);
    openIssues          : Integer;
    criticalIssues      : Integer;
    glAccountsValidated : Integer;
    cutOffItemsChecked  : Integer;
    recentRuns          : array of RunSummaryItem;
    trendData           : array of TrendItem;
  }

  type RunSummaryItem {
    runId      : UUID;
    runNumber  : String(20);
    runDate    : Timestamp;
    status     : String;
    score      : Decimal(5,2);
    issues     : Integer;
  }

  type TrendItem {
    period   : String(10);
    score    : Decimal(5,2);
    issues   : Integer;
  }

  type TrialBalanceData {
    companyCode   : String(4);
    fiscalYear    : String(4);
    fiscalPeriod  : String(3);
    currency      : String(5);
    totalDebits   : Decimal(25,5);
    totalCredits  : Decimal(25,5);
    isBalanced    : Boolean;
    variance      : Decimal(25,5);
    accounts      : array of TrialBalanceAccount;
  }

  type TrialBalanceAccount {
    glAccount       : String(10);
    glAccountName   : String(255);
    accountType     : String(2);
    openingBalance  : Decimal(25,5);
    periodDebits    : Decimal(25,5);
    periodCredits   : Decimal(25,5);
    closingBalance  : Decimal(25,5);
  }
}

// ─── Annotations ──────────────────────────────────────────────────────────────

annotate ReconciliationService.Runs with @(
  UI.HeaderInfo: {
    TypeName      : 'Reconciliation Run',
    TypeNamePlural: 'Reconciliation Runs',
    Title         : { Value: runNumber },
    Description   : { Value: description }
  },
  UI.SelectionFields: [ companyCode, fiscalYear, fiscalPeriod, status, runType ],
  UI.LineItem: [
    { Value: runNumber,    Label: 'Run #' },
    { Value: companyCode,  Label: 'Company Code' },
    { Value: fiscalYear,   Label: 'Fiscal Year' },
    { Value: fiscalPeriod, Label: 'Period' },
    { Value: cutOffDate,   Label: 'Cut-Off Date' },
    { Value: runType,      Label: 'Run Type' },
    { Value: status,       Label: 'Status' },
    { Value: overallResult,Label: 'Result' },
    { Value: passedChecks, Label: 'Passed' },
    { Value: failedChecks, Label: 'Failed' },
    { Value: createdAt,    Label: 'Created' }
  ]
);

annotate ReconciliationService.GLResults with @(
  UI.LineItem: [
    { Value: glAccount,       Label: 'GL Account' },
    { Value: glAccountName,   Label: 'Account Name' },
    { Value: openingBalance,  Label: 'Opening Balance' },
    { Value: totalDebits,     Label: 'Total Debits' },
    { Value: totalCredits,    Label: 'Total Credits' },
    { Value: closingBalance,  Label: 'Closing Balance' },
    { Value: expectedBalance, Label: 'Expected Balance' },
    { Value: variance,        Label: 'Variance' },
    { Value: result,          Label: 'Result' },
    { Value: isReconciled,    Label: 'Reconciled' }
  ]
);
