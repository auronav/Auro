'use strict';

const dayjs = require('dayjs');
const _ = require('lodash');

/**
 * Cut-Off Data Validator
 * Validates that all financial transactions occurring before the cut-off date
 * have been correctly migrated and posted in S/4HANA Public Cloud.
 *
 * Checks performed:
 *   1. Unposted documents before cut-off
 *   2. Parked / held documents
 *   3. Open GR/IR items
 *   4. Blocked payment items
 *   5. Open AR/AP invoices correctness
 *   6. Asset capitalisation completeness
 *   7. Accrual completeness
 *   8. Period lock status
 */
class CutOffValidator {
  constructor({ cutOffDate } = {}) {
    this.cutOffDate = dayjs(cutOffDate);
  }

  /**
   * Full cut-off validation — returns array of CutOffResult records.
   */
  async validateAll({
    parkedDocuments  = [],
    openAPInvoices   = [],
    openARInvoices   = [],
    openGRIR         = [],
    assetTransactions = [],
    journalEntries   = [],
    periodStatus     = []
  }) {
    const results = [];

    results.push(...this._checkParkedDocuments(parkedDocuments));
    results.push(...this._checkOpenAPInvoices(openAPInvoices));
    results.push(...this._checkOpenARInvoices(openARInvoices));
    results.push(...this._checkOpenGRIR(openGRIR));
    results.push(...this._checkAssetTransactions(assetTransactions));
    results.push(...this._checkPostDateViolations(journalEntries));
    results.push(...this._checkPeriodLock(periodStatus));

    return results;
  }

  /** Parked / held documents that should have been posted before cut-off */
  _checkParkedDocuments(docs) {
    return docs.map(doc => {
      const docDate    = dayjs(doc.DocumentDate);
      const isBeforeCO = docDate.isBefore(this.cutOffDate) || docDate.isSame(this.cutOffDate, 'day');
      const result     = isBeforeCO ? 'FAIL' : 'PASS';

      return {
        checkType     : 'PARKED_DOCUMENT',
        objectType    : 'JOURNAL_ENTRY',
        objectKey     : doc.PreliminaryPostingUUID ?? doc.AccountingDocument,
        objectDescription: `${doc.AccountingDocumentType} - ${doc.DocumentDate}`,
        companyCode   : doc.CompanyCode,
        documentNumber: doc.AccountingDocument,
        documentType  : doc.AccountingDocumentType,
        documentDate  : doc.DocumentDate,
        amount        : parseFloat(doc.AmountInCompanyCodeCurrency ?? 0),
        currency      : doc.CompanyCodeCurrency,
        status        : doc.PreliminaryPostingStatus ?? 'PARKED',
        result        : result,
        isBeforeCutOff: isBeforeCO,
        shouldBePosted: isBeforeCO,
        actuallyPosted: false,
        discrepancy   : isBeforeCO
          ? `Document dated ${doc.DocumentDate} is parked/held but was not posted before cut-off date ${this.cutOffDate.format('YYYY-MM-DD')}`
          : null,
        actionRequired: isBeforeCO
          ? 'Post or reverse this parked document immediately. It represents a financial transaction that should be reflected in the cut-off balance.'
          : null
      };
    });
  }

  /** Open AP invoices before cut-off — must be properly migrated */
  _checkOpenAPInvoices(invoices) {
    return invoices.map(inv => {
      const postDate   = dayjs(inv.PostingDate);
      const isBeforeCO = postDate.isBefore(this.cutOffDate) || postDate.isSame(this.cutOffDate, 'day');

      // Open AP invoices before cut-off are expected (open items) but must exist
      const result = isBeforeCO && inv.InvoiceStatus === 'MISSING' ? 'FAIL' : 'PASS';

      return {
        checkType     : 'UNPOSTED_INVOICE',
        objectType    : 'AP_INVOICE',
        objectKey     : inv.SupplierInvoiceIDByInvcgParty,
        objectDescription: `AP Invoice ${inv.SupplierInvoiceIDByInvcgParty} - ${inv.CompanyCodeCurrency} ${parseFloat(inv.InvoiceGrossAmount ?? 0).toFixed(2)}`,
        companyCode   : inv.CompanyCode,
        documentNumber: inv.SupplierInvoiceIDByInvcgParty,
        documentType  : 'RE',
        postingDate   : inv.PostingDate,
        documentDate  : inv.DocumentDate,
        amount        : parseFloat(inv.InvoiceGrossAmount ?? 0),
        currency      : inv.CompanyCodeCurrency,
        status        : inv.PaymentStatus ?? inv.InvoiceStatus ?? 'OPEN',
        result        : result,
        isBeforeCutOff: isBeforeCO,
        shouldBePosted: isBeforeCO,
        actuallyPosted: inv.InvoiceStatus !== 'MISSING',
        discrepancy   : result === 'FAIL' ? `AP Invoice not found in S/4HANA after migration` : null,
        actionRequired: result === 'FAIL' ? 'Investigate missing AP invoice in migration. Check source system and reload.' : null
      };
    });
  }

  /** Open AR invoices before cut-off */
  _checkOpenARInvoices(invoices) {
    return invoices.map(inv => {
      const billDate   = dayjs(inv.BillingDocumentDate);
      const isBeforeCO = billDate.isBefore(this.cutOffDate) || billDate.isSame(this.cutOffDate, 'day');
      const isTransferred = inv.TransferStatus === 'C'; // C = Transferred to accounting

      const result = isBeforeCO && !isTransferred ? 'FAIL' : 'PASS';

      return {
        checkType     : 'UNPOSTED_INVOICE',
        objectType    : 'AR_INVOICE',
        objectKey     : inv.BillingDocument,
        objectDescription: `Billing Doc ${inv.BillingDocument} - ${inv.TransactionCurrency} ${parseFloat(inv.TotalNetAmount ?? 0).toFixed(2)}`,
        companyCode   : inv.CompanyCode,
        documentNumber: inv.BillingDocument,
        documentType  : 'RV',
        postingDate   : inv.BillingDocumentDate,
        documentDate  : inv.BillingDocumentDate,
        amount        : parseFloat(inv.TotalNetAmount ?? 0),
        currency      : inv.TransactionCurrency,
        status        : inv.TransferStatus === 'C' ? 'TRANSFERRED' : 'PENDING',
        result        : result,
        isBeforeCutOff: isBeforeCO,
        shouldBePosted: isBeforeCO,
        actuallyPosted: isTransferred,
        discrepancy   : result === 'FAIL'
          ? `AR Billing Document ${inv.BillingDocument} (${inv.BillingDocumentDate}) not transferred to accounting before cut-off`
          : null,
        actionRequired: result === 'FAIL'
          ? 'Release billing document to accounting (VF02/VF04). This revenue is missing from GL.'
          : null
      };
    });
  }

  /** Open GR/IR items — must be cleared or accrued at cut-off */
  _checkOpenGRIR(items) {
    return items.map(item => {
      const postDate   = dayjs(item.PostingDate);
      const isBeforeCO = postDate.isBefore(this.cutOffDate) || postDate.isSame(this.cutOffDate, 'day');
      const amount     = parseFloat(item.AmountInCompanyCodeCurrency ?? 0);

      // GR/IR items older than 30 days before cut-off are CRITICAL
      const ageInDays  = this.cutOffDate.diff(postDate, 'day');
      const severity   = ageInDays > 30 ? 'CRITICAL' : ageInDays > 7 ? 'HIGH' : 'MEDIUM';

      return {
        checkType     : 'OPEN_GR_IR',
        objectType    : 'GR_IR',
        objectKey     : item.AccountingDocument,
        objectDescription: `GR/IR Item ${item.AccountingDocument} - ${item.PostingDate} - Age: ${ageInDays} days`,
        companyCode   : item.CompanyCode,
        documentNumber: item.AccountingDocument,
        documentType  : 'WE',
        postingDate   : item.PostingDate,
        amount        : amount,
        currency      : item.CompanyCodeCurrency,
        status        : 'OPEN',
        result        : isBeforeCO ? 'FAIL' : 'PASS',
        isBeforeCutOff: isBeforeCO,
        shouldBePosted: true,
        actuallyPosted: false,
        discrepancy   : isBeforeCO
          ? `Open GR/IR item ${item.AccountingDocument} (${ageInDays} days old, ${item.CompanyCodeCurrency} ${Math.abs(amount).toFixed(2)}) not cleared at cut-off`
          : null,
        actionRequired: isBeforeCO
          ? 'Clear GR/IR account by posting matching invoice (MIRO) or create accrual posting if invoice not yet received.'
          : null,
        severity
      };
    });
  }

  /** Asset transactions that may be missing capitalisation at cut-off */
  _checkAssetTransactions(transactions) {
    return transactions
      .filter(t => {
        const postDate = dayjs(t.PostingDate);
        return postDate.isBefore(this.cutOffDate) || postDate.isSame(this.cutOffDate, 'day');
      })
      .map(t => {
        const amount    = parseFloat(t.AcquisitionAmountInCoCodeCrcy ?? 0);
        // AuC (Assets under Construction) should be reviewed for capitalisation
        const isAuC     = t.TransactionType?.startsWith('11') ?? false;

        return {
          checkType     : 'ASSET_CAPITALIZ',
          objectType    : 'FIXED_ASSET',
          objectKey     : `${t.MasterFixedAsset}-${t.FixedAsset}`,
          objectDescription: `Asset ${t.MasterFixedAsset} Sub-asset ${t.FixedAsset} - ${t.TransactionType}`,
          companyCode   : t.CompanyCode,
          documentType  : 'AA',
          postingDate   : t.PostingDate,
          documentDate  : t.DocumentDate,
          amount        : amount,
          currency      : t.CompanyCodeCurrency,
          status        : 'POSTED',
          result        : isAuC ? 'WARNING' : 'PASS',
          isBeforeCutOff: true,
          discrepancy   : isAuC
            ? `Asset Under Construction ${t.MasterFixedAsset} has pending capitalisation. Review for cut-off accuracy.`
            : null,
          actionRequired: isAuC
            ? 'Confirm AuC settlement or capitalisation before cut-off. Run AIAB/AIBU if required.'
            : null
        };
      });
  }

  /** Detect backdated postings after cut-off (posting date ≤ cut-off but entered after) */
  _checkPostDateViolations(journalEntries) {
    const violations = journalEntries.filter(je => {
      const postDate    = dayjs(je.PostingDate);
      const docDate     = dayjs(je.DocumentDate);
      const isBeforeCO  = postDate.isBefore(this.cutOffDate) || postDate.isSame(this.cutOffDate, 'day');
      // If posting date is before cut-off but document was entered after cut-off + 3 days buffer
      const enteredLate = je.CreatedAt ? dayjs(je.CreatedAt).isAfter(this.cutOffDate.add(3, 'day')) : false;
      return isBeforeCO && enteredLate;
    });

    return violations.map(je => ({
      checkType     : 'UNPOSTED_INVOICE',
      objectType    : 'JOURNAL_ENTRY',
      objectKey     : je.AccountingDocument,
      objectDescription: `Late backdated posting ${je.AccountingDocument} - Post date: ${je.PostingDate}`,
      companyCode   : je.CompanyCode,
      documentNumber: je.AccountingDocument,
      documentType  : je.AccountingDocumentType,
      postingDate   : je.PostingDate,
      documentDate  : je.DocumentDate,
      result        : 'WARNING',
      isBeforeCutOff: true,
      discrepancy   : `Document ${je.AccountingDocument} was entered after cut-off but backdated to ${je.PostingDate}. Requires review.`,
      actionRequired: 'Review late posting to confirm it represents a genuine cut-off adjustment and has been approved.'
    }));
  }

  /** Verify that prior periods are locked after migration */
  _checkPeriodLock(periodStatuses) {
    return periodStatuses
      .filter(ps => {
        const periodDate = this._periodToDate(ps.FiscalYear, ps.FiscalPeriod);
        return periodDate && periodDate.isBefore(this.cutOffDate);
      })
      .map(ps => {
        const isLocked = ps.FiscalPeriodStatus === 'CLOSED' || ps.FiscalPeriodStatus === '2';
        return {
          checkType     : 'PERIOD_CLOSE',
          objectType    : 'FISCAL_PERIOD',
          objectKey     : `${ps.FiscalYear}/${ps.FiscalPeriod}`,
          objectDescription: `Fiscal Period ${ps.FiscalYear}/${ps.FiscalPeriod} Status: ${ps.FiscalPeriodStatus}`,
          companyCode   : ps.CompanyCode,
          status        : ps.FiscalPeriodStatus,
          result        : isLocked ? 'PASS' : 'FAIL',
          isBeforeCutOff: true,
          discrepancy   : !isLocked
            ? `Period ${ps.FiscalYear}/${ps.FiscalPeriod} is not closed. New postings can still be made to cut-off period.`
            : null,
          actionRequired: !isLocked
            ? 'Lock the period via OB52 (Period Close) or equivalent S/4HANA Public Cloud configuration to prevent unauthorised backdated postings.'
            : null
        };
      });
  }

  /** Generate executive summary of cut-off validation */
  generateSummary(results) {
    const byType = _.groupBy(results, 'checkType');
    const fails   = results.filter(r => r.result === 'FAIL');
    const warnings= results.filter(r => r.result === 'WARNING');
    const passes  = results.filter(r => r.result === 'PASS');

    const totalAmount = _.sumBy(fails, r => Math.abs(r.amount ?? 0));

    const lines = [
      `Cut-Off Validation Summary as at ${this.cutOffDate.format('DD-MMM-YYYY')}`,
      `─────────────────────────────────────────────────────`,
      `Total Items Checked : ${results.length}`,
      `  PASS              : ${passes.length}`,
      `  WARNINGS          : ${warnings.length}`,
      `  FAILURES          : ${fails.length}`,
      `Total Value at Risk : ${totalAmount.toLocaleString(undefined, { minimumFractionDigits: 2 })}`,
      ``,
      `Issues by Category:`,
      ...Object.entries(byType).map(([type, items]) => {
        const f = items.filter(i => i.result === 'FAIL').length;
        const w = items.filter(i => i.result === 'WARNING').length;
        return `  ${type.padEnd(25)} FAIL:${f}  WARN:${w}`;
      })
    ];

    return lines.join('\n');
  }

  _periodToDate(fiscalYear, fiscalPeriod) {
    try {
      const month = parseInt(fiscalPeriod, 10);
      return dayjs(`${fiscalYear}-${String(month).padStart(2,'0')}-01`);
    } catch { return null; }
  }
}

module.exports = CutOffValidator;
