'use strict';

/**
 * S/4HANA Public Cloud API Client
 * Wraps OData v4 calls to SAP S/4HANA Public Cloud APIs via BTP Destination Service.
 *
 * APIs used:
 *   - API_GLACCOUNT_BALANCE_SRV   (GL Account Balances)
 *   - API_JOURNALENTRYITEMBASIC_SRV (Journal Entries)
 *   - API_GLACCOUNTMASTER_SRV     (GL Account Master)
 *   - API_COMPANYCODE_SRV         (Company Code)
 *   - API_SUPPLIERINVOICE_SRV     (AP Invoices)
 *   - API_CUSTOMERINVOICE_SRV     (AR Invoices)
 *   - API_FIXEDASSET_SRV          (Fixed Assets)
 */

const axios = require('axios');
const { retrieveJwt } = require('@sap/xssec');

const DESTINATION_NAME = process.env.S4HANA_DESTINATION || 'S4HANA_PUBLIC_CLOUD';
const BASE_PATH = '/sap/opu/odata/sap';

class S4HanaClient {
  constructor(req) {
    this.req = req;
    this.baseUrl = null;
    this.authHeader = null;
  }

  /** Resolve destination from BTP Destination Service */
  async init() {
    if (process.env.NODE_ENV === 'development' && process.env.S4HANA_BASE_URL) {
      this.baseUrl = process.env.S4HANA_BASE_URL;
      const user = process.env.S4HANA_USER;
      const pass = process.env.S4HANA_PASS;
      if (user && pass) {
        const token = Buffer.from(`${user}:${pass}`).toString('base64');
        this.authHeader = `Basic ${token}`;
      }
      return;
    }

    try {
      const { getDestination } = require('@sap-cloud-sdk/connectivity');
      const dest = await getDestination({ destinationName: DESTINATION_NAME });
      this.baseUrl = dest.url;
      this.authHeader = `Bearer ${dest.authTokens?.[0]?.value}`;
    } catch (e) {
      throw new Error(`Failed to resolve destination '${DESTINATION_NAME}': ${e.message}`);
    }
  }

  /** Generic OData GET with CSRF token handling */
  async get(service, entity, params = {}) {
    const url = `${this.baseUrl}${BASE_PATH}/${service}/${entity}`;
    const query = this._buildODataQuery(params);
    const fullUrl = query ? `${url}?${query}` : url;

    const response = await axios.get(fullUrl, {
      headers: {
        Authorization: this.authHeader,
        Accept: 'application/json',
        'sap-client': process.env.SAP_CLIENT || '100',
        'x-csrf-token': 'Fetch'
      }
    });

    return response.data?.value ?? response.data?.d?.results ?? response.data;
  }

  _buildODataQuery(params) {
    const parts = [];
    if (params.$filter)  parts.push(`$filter=${encodeURIComponent(params.$filter)}`);
    if (params.$select)  parts.push(`$select=${params.$select}`);
    if (params.$expand)  parts.push(`$expand=${params.$expand}`);
    if (params.$orderby) parts.push(`$orderby=${params.$orderby}`);
    if (params.$top)     parts.push(`$top=${params.$top}`);
    if (params.$skip)    parts.push(`$skip=${params.$skip}`);
    return parts.join('&');
  }

  // ─── GL Account Balance APIs ───────────────────────────────────────────────

  /**
   * Fetch GL account balances for a company code and fiscal period.
   * Uses: API_GLACCOUNT_BALANCE_SRV
   */
  async getGLBalances({ companyCode, fiscalYear, fiscalPeriod, fromAccount, toAccount }) {
    const filters = [
      `CompanyCode eq '${companyCode}'`,
      `FiscalYear eq '${fiscalYear}'`,
      `FiscalPeriod eq '${fiscalPeriod}'`
    ];

    if (fromAccount && toAccount) {
      filters.push(`GLAccount ge '${fromAccount}' and GLAccount le '${toAccount}'`);
    }

    return this.get('API_GLACCOUNT_BALANCE_SRV', 'A_GLAccountBalance', {
      $filter: filters.join(' and '),
      $select: [
        'GLAccount', 'CompanyCode', 'FiscalYear', 'FiscalPeriod',
        'CurrencyType', 'Currency',
        'GLAcctBalanceDebitAmtInCoCodeCrcy',
        'GLAcctBalanceCreditAmtInCoCodeCrcy',
        'GLAcctBalanceAmtInCoCodeCrcy',
        'OpeningDebitAmount', 'OpeningCreditAmount',
        'OpeningBalanceAmount'
      ].join(','),
      $top: 10000
    });
  }

  /**
   * Fetch cumulative GL balances (all periods up to specified).
   */
  async getGLCumulativeBalances({ companyCode, fiscalYear, upToPeriod }) {
    return this.get('API_GLACCOUNT_BALANCE_SRV', 'A_GLAccountCumulativeBalance', {
      $filter: `CompanyCode eq '${companyCode}' and FiscalYear eq '${fiscalYear}' and FiscalPeriod le '${upToPeriod}'`,
      $select: 'GLAccount,CompanyCode,FiscalYear,FiscalPeriod,Currency,GLAcctBalanceAmtInCoCodeCrcy',
      $orderby: 'GLAccount,FiscalPeriod',
      $top: 50000
    });
  }

  // ─── Journal Entry APIs ────────────────────────────────────────────────────

  /**
   * Fetch journal entry items for cut-off period analysis.
   * Uses: API_JOURNALENTRYITEMBASIC_SRV
   */
  async getJournalEntries({ companyCode, fromDate, toDate, documentType }) {
    const filters = [
      `CompanyCode eq '${companyCode}'`,
      `PostingDate ge datetime'${fromDate}T00:00:00'`,
      `PostingDate le datetime'${toDate}T23:59:59'`
    ];

    if (documentType) {
      filters.push(`AccountingDocumentType eq '${documentType}'`);
    }

    return this.get('API_JOURNALENTRYITEMBASIC_SRV', 'A_JournalEntryItem', {
      $filter: filters.join(' and '),
      $select: [
        'CompanyCode', 'FiscalYear', 'AccountingDocument', 'AccountingDocumentItem',
        'AccountingDocumentType', 'PostingDate', 'DocumentDate',
        'GLAccount', 'AmountInCompanyCodeCurrency', 'CompanyCodeCurrency',
        'DebitCreditCode', 'PostingKey', 'DocumentItemText',
        'AccountingDocumentCategory', 'IsReversal', 'ReversalReferenceDocument'
      ].join(','),
      $top: 50000
    });
  }

  /**
   * Fetch unposted / parked / held documents for cut-off validation.
   */
  async getParkedDocuments({ companyCode, fromDate, toDate }) {
    const filters = [
      `CompanyCode eq '${companyCode}'`,
      `DocumentDate ge datetime'${fromDate}T00:00:00'`,
      `DocumentDate le datetime'${toDate}T23:59:59'`,
    ];

    return this.get('API_JOURNALENTRYITEMBASIC_SRV', 'A_PreliminaryPosting', {
      $filter: filters.join(' and '),
      $select: 'CompanyCode,PreliminaryPostingUUID,AccountingDocumentType,DocumentDate,AmountInCompanyCodeCurrency,CompanyCodeCurrency,PreliminaryPostingStatus',
      $top: 5000
    });
  }

  // ─── GL Account Master ─────────────────────────────────────────────────────

  /**
   * Fetch GL account master data including account type and names.
   */
  async getGLAccountMaster({ companyCode, fromAccount, toAccount }) {
    const filters = [`ChartOfAccounts eq '${process.env.CHART_OF_ACCOUNTS || 'INT'}'`];

    if (fromAccount && toAccount) {
      filters.push(`GLAccount ge '${fromAccount}' and GLAccount le '${toAccount}'`);
    }

    return this.get('API_GLACCOUNTMASTER_SRV', 'A_GLAccountText', {
      $filter: filters.join(' and '),
      $select: 'GLAccount,ChartOfAccounts,GLAccountName,GLAccountLongName,AccountType,IsBalanceSheetAccount,IsProfitLossAccount',
      $top: 10000
    });
  }

  // ─── Supplier Invoice (AP) ─────────────────────────────────────────────────

  /**
   * Fetch uncleared AP invoices before cut-off date.
   */
  async getOpenAPInvoices({ companyCode, upToDate }) {
    return this.get('API_SUPPLIERINVOICE_SRV', 'A_SupplierInvoice', {
      $filter: `CompanyCode eq '${companyCode}' and PostingDate le datetime'${upToDate}T23:59:59' and IsCleared eq false`,
      $select: 'CompanyCode,SupplierInvoiceIDByInvcgParty,FiscalYear,CompanyCodeCurrency,InvoiceGrossAmount,PostingDate,DocumentDate,AccountingDocumentType,PaymentStatus,InvoiceStatus',
      $top: 5000
    });
  }

  // ─── Customer Invoice (AR) ────────────────────────────────────────────────

  /**
   * Fetch uncleared AR invoices before cut-off date.
   */
  async getOpenARInvoices({ companyCode, upToDate }) {
    return this.get('API_CUSTOMERINVOICE_SRV', 'A_BillingDocument', {
      $filter: `CompanyCode eq '${companyCode}' and BillingDocumentDate le datetime'${upToDate}T23:59:59' and TransferStatus ne 'C'`,
      $select: 'BillingDocument,CompanyCode,BillingDocumentDate,TaxAmount,TotalNetAmount,TransactionCurrency,TransferStatus,CreationDate',
      $top: 5000
    });
  }

  // ─── GR/IR Account ────────────────────────────────────────────────────────

  /**
   * Fetch open GR/IR items (goods receipt without invoice receipt).
   */
  async getOpenGRIRItems({ companyCode, upToDate }) {
    return this.get('API_JOURNALENTRYITEMBASIC_SRV', 'A_JournalEntryItem', {
      $filter: `CompanyCode eq '${companyCode}' and GLAccount eq '${process.env.GRIR_ACCOUNT || '0019300000'}' and PostingDate le datetime'${upToDate}T23:59:59' and IsCleared eq false`,
      $select: 'CompanyCode,AccountingDocument,GLAccount,AmountInCompanyCodeCurrency,CompanyCodeCurrency,PostingDate,ClearingDate,AssignmentReference',
      $top: 5000
    });
  }

  // ─── Fixed Assets ─────────────────────────────────────────────────────────

  /**
   * Fetch asset transactions at cut-off date.
   */
  async getAssetTransactions({ companyCode, fromDate, toDate }) {
    return this.get('API_FIXEDASSET_SRV', 'A_AssetTransactionAcquis', {
      $filter: `CompanyCode eq '${companyCode}' and PostingDate ge datetime'${fromDate}T00:00:00' and PostingDate le datetime'${toDate}T23:59:59'`,
      $select: 'CompanyCode,MasterFixedAsset,FixedAsset,PostingDate,AcquisitionAmountInCoCodeCrcy,CompanyCodeCurrency,TransactionType,DocumentDate',
      $top: 5000
    });
  }

  // ─── Period Status ─────────────────────────────────────────────────────────

  /**
   * Check if fiscal period is open/closed.
   */
  async getFiscalPeriodStatus({ companyCode, fiscalYear, fiscalPeriod }) {
    return this.get('API_COMPANYCODE_SRV', 'A_CompanyCodeFiscalYear', {
      $filter: `CompanyCode eq '${companyCode}' and FiscalYear eq '${fiscalYear}'`,
      $select: 'CompanyCode,FiscalYear,FiscalPeriod,FiscalPeriodStatus',
      $top: 100
    });
  }

  // ─── Trial Balance ─────────────────────────────────────────────────────────

  /**
   * Fetch complete trial balance (all GL accounts with balances).
   */
  async getTrialBalance({ companyCode, fiscalYear, fiscalPeriod }) {
    const balances = await this.getGLBalances({ companyCode, fiscalYear, fiscalPeriod });
    const master   = await this.getGLAccountMaster({ companyCode });

    const masterMap = {};
    master.forEach(a => { masterMap[a.GLAccount] = a; });

    return balances.map(b => ({
      glAccount       : b.GLAccount,
      glAccountName   : masterMap[b.GLAccount]?.GLAccountName ?? '',
      accountType     : masterMap[b.GLAccount]?.AccountType ?? '',
      isBalanceSheet  : masterMap[b.GLAccount]?.IsBalanceSheetAccount ?? false,
      openingBalance  : parseFloat(b.OpeningBalanceAmount ?? 0),
      periodDebits    : parseFloat(b.GLAcctBalanceDebitAmtInCoCodeCrcy ?? 0),
      periodCredits   : parseFloat(b.GLAcctBalanceCreditAmtInCoCodeCrcy ?? 0),
      closingBalance  : parseFloat(b.GLAcctBalanceAmtInCoCodeCrcy ?? 0),
      currency        : b.Currency
    }));
  }
}

module.exports = S4HanaClient;
