namespace sap.reconciliation;

using { cuid, managed, temporal } from '@sap/cds/common';

// ─── Master Data ────────────────────────────────────────────────────────────

entity ReconciliationRun : cuid, managed {
  runNumber       : String(20) not null;
  description     : String(255);
  companyCode     : String(4) not null;
  fiscalYear      : String(4) not null;
  fiscalPeriod    : String(3) not null;
  cutOffDate      : Date not null;
  runType         : RunType not null;
  status          : RunStatus default 'DRAFT';
  triggeredBy     : String(100);
  startedAt       : Timestamp;
  completedAt     : Timestamp;
  totalChecks     : Integer default 0;
  passedChecks    : Integer default 0;
  failedChecks    : Integer default 0;
  warningChecks   : Integer default 0;
  overallResult   : CheckResult;
  reportUrl       : String(500);
  notes           : LargeString;
  items           : Composition of many ReconciliationItem on items.run = $self;
  glResults       : Composition of many GLBalanceResult on glResults.run = $self;
  cutOffResults   : Composition of many CutOffResult on cutOffResults.run = $self;
  summaryReport   : Composition of one RunSummary on summaryReport.run = $self;
}

entity ReconciliationItem : cuid, managed {
  run             : Association to ReconciliationRun;
  checkCategory   : CheckCategory not null;
  checkCode       : String(50) not null;
  checkName       : String(200) not null;
  checkDescription: String(500);
  glAccount       : String(10);
  costCenter      : String(10);
  profitCenter    : String(10);
  documentNumber  : String(20);
  result          : CheckResult default 'PENDING';
  severity        : Severity default 'MEDIUM';
  expectedValue   : Decimal(25, 5);
  actualValue     : Decimal(25, 5);
  variance        : Decimal(25, 5);
  variancePct     : Decimal(10, 5);
  currency        : String(5);
  message         : String(1000);
  recommendation  : String(1000);
  sourceData      : LargeString; // JSON snapshot
  remediationUrl  : String(500);
}

entity GLBalanceResult : cuid, managed {
  run               : Association to ReconciliationRun;
  glAccount         : String(10) not null;
  glAccountName     : String(255);
  accountType       : String(2);
  companyCode       : String(4);
  fiscalYear        : String(4);
  fiscalPeriod      : String(3);
  currency          : String(5);
  openingBalance    : Decimal(25, 5) default 0;
  totalDebits       : Decimal(25, 5) default 0;
  totalCredits      : Decimal(25, 5) default 0;
  closingBalance    : Decimal(25, 5) default 0;
  expectedBalance   : Decimal(25, 5); // from source/legacy
  variance          : Decimal(25, 5);
  variancePct       : Decimal(10, 5);
  debitCreditCheck  : Boolean; // debits = credits for P&L
  balanceCheck      : Boolean;
  result            : CheckResult default 'PENDING';
  documentCount     : Integer default 0;
  lastPostedDoc     : String(20);
  lastPostedDate    : Date;
  isReconciled      : Boolean default false;
  reconciledBy      : String(100);
  reconciledAt      : Timestamp;
  remarks           : String(1000);
}

entity CutOffResult : cuid, managed {
  run               : Association to ReconciliationRun;
  checkType         : CutOffCheckType not null;
  objectType        : String(50); // AR, AP, ASSET, INVENTORY, PAYROLL
  objectKey         : String(50);
  objectDescription : String(255);
  companyCode       : String(4);
  documentNumber    : String(20);
  documentType      : String(2);
  postingDate       : Date;
  documentDate      : Date;
  fiscalYear        : String(4);
  fiscalPeriod      : String(3);
  amount            : Decimal(25, 5);
  currency          : String(5);
  status            : String(20); // POSTED, PARKED, HELD, BLOCKED
  result            : CheckResult default 'PENDING';
  isBeforeCutOff    : Boolean;
  shouldBePosted    : Boolean;
  actuallyPosted    : Boolean;
  discrepancy       : String(500);
  actionRequired    : String(500);
}

entity RunSummary : cuid {
  run               : Association to ReconciliationRun;
  totalGLAccounts   : Integer default 0;
  glAccountsPassed  : Integer default 0;
  glAccountsFailed  : Integer default 0;
  totalVariance     : Decimal(25, 5) default 0;
  totalCutOffItems  : Integer default 0;
  cutOffPassed      : Integer default 0;
  cutOffFailed      : Integer default 0;
  unpostedDocuments : Integer default 0;
  parkedDocuments   : Integer default 0;
  missingAccruals   : Integer default 0;
  trialBalanceMatch : Boolean default false;
  glBalancesValid   : Boolean default false;
  cutOffDataValid   : Boolean default false;
  overallScore      : Decimal(5, 2); // 0-100
  executiveSummary  : LargeString;
}

// ─── Configuration ───────────────────────────────────────────────────────────

entity ReconciliationConfig : cuid, managed {
  configName        : String(100) not null;
  companyCode       : String(4) not null;
  isActive          : Boolean default true;
  varianceThresholdAmt  : Decimal(25, 5) default 0.01;
  varianceThresholdPct  : Decimal(10, 5) default 0.001;
  checkGLBalances       : Boolean default true;
  checkCutOffAR         : Boolean default true;
  checkCutOffAP         : Boolean default true;
  checkCutOffAssets     : Boolean default true;
  checkCutOffInventory  : Boolean default true;
  checkTrialBalance     : Boolean default true;
  checkUnpostedDocs     : Boolean default true;
  checkParkedDocs       : Boolean default true;
  glAccountRanges       : Composition of many GLAccountRange on glAccountRanges.config = $self;
  excludedAccounts      : Composition of many ExcludedAccount on excludedAccounts.config = $self;
}

entity GLAccountRange : cuid {
  config        : Association to ReconciliationConfig;
  fromAccount   : String(10) not null;
  toAccount     : String(10) not null;
  description   : String(255);
  isActive      : Boolean default true;
}

entity ExcludedAccount : cuid {
  config        : Association to ReconciliationConfig;
  glAccount     : String(10) not null;
  reason        : String(255);
}

// ─── Source Data Snapshots ───────────────────────────────────────────────────

entity SourceSnapshot : cuid, managed {
  run             : Association to ReconciliationRun;
  snapshotType    : String(50); // LEGACY, STAGING, MIGRATION_EXTRACT
  glAccount       : String(10) not null;
  companyCode     : String(4) not null;
  fiscalYear      : String(4) not null;
  fiscalPeriod    : String(3) not null;
  currency        : String(5);
  balance         : Decimal(25, 5);
  debitBalance    : Decimal(25, 5);
  creditBalance   : Decimal(25, 5);
  uploadedAt      : Timestamp;
  sourceFileName  : String(255);
}

// ─── Type Definitions ────────────────────────────────────────────────────────

type RunType : String enum {
  FULL       = 'FULL';       // All checks
  GL_ONLY    = 'GL_ONLY';    // GL balances only
  CUTOFF_ONLY= 'CUTOFF_ONLY';// Cut-off validation only
  DELTA      = 'DELTA';      // Only changed accounts
}

type RunStatus : String enum {
  DRAFT     = 'DRAFT';
  RUNNING   = 'RUNNING';
  COMPLETED = 'COMPLETED';
  FAILED    = 'FAILED';
  CANCELLED = 'CANCELLED';
}

type CheckResult : String enum {
  PENDING = 'PENDING';
  PASS    = 'PASS';
  FAIL    = 'FAIL';
  WARNING = 'WARNING';
  SKIPPED = 'SKIPPED';
  ERROR   = 'ERROR';
}

type CheckCategory : String enum {
  GL_BALANCE        = 'GL_BALANCE';
  TRIAL_BALANCE     = 'TRIAL_BALANCE';
  CUTOFF_AR         = 'CUTOFF_AR';
  CUTOFF_AP         = 'CUTOFF_AP';
  CUTOFF_ASSET      = 'CUTOFF_ASSET';
  CUTOFF_INVENTORY  = 'CUTOFF_INVENTORY';
  UNPOSTED_DOCS     = 'UNPOSTED_DOCS';
  PARKED_DOCS       = 'PARKED_DOCS';
  PERIOD_CLOSE      = 'PERIOD_CLOSE';
  CURRENCY_REVAL    = 'CURRENCY_REVAL';
}

type CutOffCheckType : String enum {
  UNPOSTED_INVOICE  = 'UNPOSTED_INVOICE';
  PARKED_DOCUMENT   = 'PARKED_DOCUMENT';
  HELD_DOCUMENT     = 'HELD_DOCUMENT';
  BLOCKED_PAYMENT   = 'BLOCKED_PAYMENT';
  OPEN_GR_IR        = 'OPEN_GR_IR';
  ACCRUAL_MISSING   = 'ACCRUAL_MISSING';
  ASSET_CAPITALIZ   = 'ASSET_CAPITALIZ';
  INVENTORY_ADJUST  = 'INVENTORY_ADJUST';
}

type Severity : String enum {
  CRITICAL = 'CRITICAL';
  HIGH     = 'HIGH';
  MEDIUM   = 'MEDIUM';
  LOW      = 'LOW';
  INFO     = 'INFO';
}
