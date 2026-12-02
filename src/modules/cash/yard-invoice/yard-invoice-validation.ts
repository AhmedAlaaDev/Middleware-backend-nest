import { YardOffsetAccountResolution } from './yard-invoice-account.resolver';
import {
  YardInvoiceAggregationIssue,
  YardInvoiceGroup,
} from './yard-invoice-aggregation';
import {
  proposeSettlement,
  YardConversionResult,
  YardSettlementProposal,
} from './yard-invoice-currency';
import { microToString, parseDecimalToMicro } from './yard-invoice-decimal';
import { InvoiceSettlementRule } from './yard-invoice-flow';
import {
  YardInvoiceLookupResult,
  YardInvoiceMetadata,
} from './yard-invoice-lookup.types';
import { YARD_INVOICE_BALANCE_TOLERANCE_MAJOR } from './yard-invoice.constants';

export type YardInvoiceGroupStatus = 'VALID' | 'BLOCKED';

export interface YardInvoiceGroupValidation {
  invoiceNumber: string;
  status: YardInvoiceGroupStatus;
  errors: string[];
  warnings: string[];
  /** Resolved D365 metadata, present only when the lookup found the invoice. */
  metadata: YardInvoiceMetadata | null;
  offsetAccount: YardOffsetAccountResolution | null;
  expectedOpenBalanceText: string | null;
  submittedTotalText: string;
  /** SETTLE_AVAILABLE receipts only: how the cash is applied to the invoice. */
  settlement: YardSettlementProposal | null;
  /**
   * Journal ExchangeRate (x100) of the receipt line, read from D365 for the
   * payment date; 0 when the payment is in the accounting currency or the flow
   * leaves the rate to the Cash-In processor (Yard).
   */
  receiptExchangeRate: number;
}

export interface YardInvoiceValidationResult {
  groups: YardInvoiceGroupValidation[];
  /** True only when every group is VALID and there are no file-level issues. */
  canSubmit: boolean;
  blockedCount: number;
}

/**
 * Pure validation of consolidated invoices against D365 lookup and account
 * results. Nothing here is a fallback: a missing lookup or account blocks the
 * invoice, and customer, currency, dimensions, tag and account are never
 * filled from another row.
 */
export function validateYardInvoiceGroups(input: {
  groups: YardInvoiceGroup[];
  lookups: Map<string, YardInvoiceLookupResult>;
  offsetAccounts?: Map<string, YardOffsetAccountResolution>;
  /** Record-level issues from the workbook parser (either format). */
  templateIssues: { message: string }[];
  aggregationIssues: YardInvoiceAggregationIssue[];
  /** Default EXACT. */
  settlementRule?: InvoiceSettlementRule;
  /** SETTLE_AVAILABLE: D365 rates per invoice number, for the payment date. */
  conversions?: Map<string, YardConversionResult>;
  /** SETTLE_AVAILABLE: payment currency may differ from the invoice currency. */
  crossCurrencyEnabled?: boolean;
}): YardInvoiceValidationResult {
  const fileLevelBlocked =
    input.templateIssues.length > 0 || input.aggregationIssues.length > 0;

  const groups = input.groups.map((group) =>
    validateGroup(
      group,
      input.lookups.get(group.invoiceNumber),
      input.offsetAccounts?.get(group.invoiceNumber),
      input.settlementRule ?? 'EXACT',
      {
        conversion: input.conversions?.get(group.invoiceNumber),
        crossCurrencyEnabled: input.crossCurrencyEnabled === true,
      },
    ),
  );

  const blockedCount = groups.filter((g) => g.status === 'BLOCKED').length;
  return {
    groups,
    canSubmit: !fileLevelBlocked && blockedCount === 0 && groups.length > 0,
    blockedCount,
  };
}

/**
 * Compares a workbook value with the D365 value. Customer accounts compare
 * trimmed. Dimensions and tags are D365 display strings padded with separators
 * and spaces, so they compare by their non-empty segments in order. A real
 * difference in any segment value still fails the comparison.
 */
export function sameDisplayValue(
  label: string,
  workbookValue: string,
  d365Value: string,
): boolean {
  if (label === 'customer account') {
    return workbookValue.trim() === d365Value.trim();
  }
  return canonicalSegments(workbookValue) === canonicalSegments(d365Value);
}

function canonicalSegments(value: string): string {
  return (
    value
      .split('|')
      // Spaces inside a segment are not significant: the workbook writes "MSC LINE"
      // where D365 stores "MSCLINE".
      .map((segment) => segment.replace(/\s+/g, ''))
      .filter((segment) => segment !== '')
      .join('|')
  );
}

function validateGroup(
  group: YardInvoiceGroup,
  lookup: YardInvoiceLookupResult | undefined,
  offsetAccount: YardOffsetAccountResolution | undefined,
  settlementRule: InvoiceSettlementRule,
  rates: {
    conversion: YardConversionResult | undefined;
    crossCurrencyEnabled: boolean;
  } = { conversion: undefined, crossCurrencyEnabled: false },
): YardInvoiceGroupValidation {
  const errors = [...group.errors];
  const warnings: string[] = [];
  let metadata: YardInvoiceMetadata | null = null;
  let expectedOpenBalanceText: string | null = null;
  let settlement: YardSettlementProposal | null = null;
  let receiptExchangeRate = 0;
  const settleAvailable =
    settlementRule === 'SETTLE_AVAILABLE' && !group.isCreditNote;

  if (!lookup) {
    if (errors.length === 0) {
      errors.push('invoice was not looked up in D365');
    }
  } else if (lookup.status !== 'FOUND') {
    errors.push(`invoice in D365: ${lookup.message}`);
  } else {
    metadata = lookup.metadata;

    if (settleAvailable) {
      const proposal = proposeReceiptSettlement(group, metadata, rates);
      errors.push(...proposal.errors);
      warnings.push(...proposal.warnings);
      settlement = proposal.settlement;
      receiptExchangeRate = proposal.receiptExchangeRate;
      expectedOpenBalanceText =
        metadata.openBalance === null
          ? null
          : microToString(metadata.openBalance);
    } else if (metadata.currencyCode !== group.currencyCode) {
      errors.push(
        `currency mismatch: upload ${group.currencyCode}, invoice ${metadata.currencyCode}`,
      );
    }
    if (!metadata.customerAccount) {
      errors.push('customer account is missing on the invoice');
    }
    if (!metadata.defaultDimensionDisplayValue) {
      errors.push('default dimensions are missing on the invoice');
    }
    if (!metadata.financialTagDisplayValue) {
      errors.push('financial tag is missing on the invoice');
    }

    if (settleAvailable) {
      // The settlement proposal above checks the balance.
    } else if (metadata.openBalance === null) {
      warnings.push(
        'open balance could not be read; balance is NOT validated for this invoice',
      );
    } else {
      expectedOpenBalanceText = microToString(metadata.openBalance);
      const tolerance = parseDecimalToMicro(
        String(YARD_INVOICE_BALANCE_TOLERANCE_MAJOR),
      );
      // A credit note total is negative; its eligible balance is the open credit.
      const total = group.isCreditNote
        ? -group.roundedTotal
        : group.roundedTotal;
      if (total > metadata.openBalance + tolerance) {
        errors.push(
          `total ${microToString(total)} exceeds the eligible balance ${expectedOpenBalanceText} (tolerance ${microToString(tolerance)})`,
        );
      }
    }
  }

  // Source-workbook values (Yards format) must match D365. The D365 value is
  // the one posted; any disagreement is shown and blocks the invoice.
  if (metadata) {
    const checks: [string, string[], string][] = [
      [
        'customer account',
        group.workbookCustomerAccounts,
        metadata.customerAccount,
      ],
      [
        'default dimensions',
        group.workbookDimensions,
        metadata.defaultDimensionDisplayValue,
      ],
      [
        'financial tag',
        group.workbookFinTags,
        metadata.financialTagDisplayValue,
      ],
    ];
    for (const [label, workbookValues, d365Value] of checks) {
      if (workbookValues.length === 0) continue;
      if (
        workbookValues.length === 1 &&
        sameDisplayValue(label, workbookValues[0], String(d365Value ?? ''))
      )
        continue;
      const difference =
        'workbook ' +
        label +
        ' (' +
        workbookValues.join(' | ') +
        ') differs from D365 (' +
        d365Value +
        ')';
      // The default dimension is posted from D365 (the customer's master
      // setting), so a workbook dimension that differs is shown as a warning.
      if (label === 'default dimensions' && workbookValues.length === 1) {
        warnings.push(difference + '; posting uses the D365 default dimension');
      } else {
        errors.push(difference + '; resolve the difference before submitting');
      }
    }
  }

  if (!offsetAccount) {
    // The account is only checked for invoices that pass the earlier steps, so
    // beside another error "not validated" would point at a value that may be good.
    if (errors.length === 0) {
      errors.push(
        `SAFE_BankAccount "${group.safeBankAccount}" was not validated in D365`,
      );
    }
  } else if (offsetAccount.status !== 'OK') {
    errors.push(`SAFE_BankAccount: ${offsetAccount.message}`);
  }

  return {
    invoiceNumber: group.invoiceNumber,
    status: errors.length > 0 ? 'BLOCKED' : 'VALID',
    errors,
    warnings,
    metadata,
    offsetAccount: offsetAccount ?? null,
    expectedOpenBalanceText,
    submittedTotalText: microToString(group.roundedTotal),
    settlement,
    receiptExchangeRate,
  };
}

/**
 * SETTLE_AVAILABLE: checks the currencies and rates, then proposes how the
 * receipts of one invoice are applied. The receipt keeps the cash received in
 * its own currency; only the applied amount is in the invoice currency.
 */
function proposeReceiptSettlement(
  group: YardInvoiceGroup,
  metadata: YardInvoiceMetadata,
  rates: {
    conversion: YardConversionResult | undefined;
    crossCurrencyEnabled: boolean;
  },
): {
  errors: string[];
  warnings: string[];
  settlement: YardSettlementProposal | null;
  receiptExchangeRate: number;
} {
  const errors: string[] = [];
  const paymentCurrency = group.currencyCode;
  const invoiceCurrency = metadata.currencyCode;
  const crossCurrency = paymentCurrency !== invoiceCurrency;
  if (crossCurrency && !rates.crossCurrencyEnabled) {
    errors.push(
      `payment currency ${paymentCurrency} differs from invoice currency ${invoiceCurrency}; receipts in another currency are not enabled for this upload`,
    );
  }
  const conversion = rates.conversion;
  if (!conversion) {
    errors.push(
      `exchange rate for ${paymentCurrency} on ${group.paymentDate} was not read from D365`,
    );
  } else if (conversion.status !== 'OK') {
    errors.push(`exchange rate: ${conversion.message}`);
  }
  if (metadata.openBalance === null) {
    errors.push(
      'the open balance of the invoice could not be read from D365, so the settlement cannot be proposed',
    );
  } else if (metadata.openBalance <= 0n) {
    errors.push(
      `nothing is open on the invoice (open balance ${microToString(metadata.openBalance)} ${invoiceCurrency}); the payment may already be recorded`,
    );
  }
  if (
    errors.length > 0 ||
    !conversion ||
    conversion.status !== 'OK' ||
    metadata.openBalance === null
  ) {
    return { errors, warnings: [], settlement: null, receiptExchangeRate: 0 };
  }

  const settlement = proposeSettlement({
    payments: group.payments.map((p) => ({
      paymentReference: p.paymentReference,
      amount: p.roundedTotal,
    })),
    paymentCurrency,
    invoiceCurrency,
    openBalance: metadata.openBalance,
    conversion: crossCurrency ? conversion.conversion : null,
    accountingConversion: conversion.conversion,
    booking: metadata.booking,
  });
  return {
    errors,
    warnings: describeSettlement(settlement),
    settlement,
    receiptExchangeRate: conversion.conversion.receiptExchangeRate,
  };
}

/** Readable proposal lines for the preview; empty for an exact same-currency match. */
export function describeSettlement(p: YardSettlementProposal): string[] {
  const received = `${p.paymentTotal} ${p.paymentCurrency}`;
  const lines: string[] = [];
  if (p.rate) {
    lines.push(
      `received ${received} = ${p.paymentInInvoiceCurrency} ${p.invoiceCurrency} at cross rate ${p.rate.crossRate} (${p.rate.rateType} rates on ${p.rate.effectiveDate}: 1 ${p.paymentCurrency} = ${p.rate.paymentToAccounting} ${p.rate.accountingCurrency}, 1 ${p.invoiceCurrency} = ${p.rate.invoiceToAccounting} ${p.rate.accountingCurrency}); D365 posts any realized exchange difference against the booked invoice rate when it settles`,
    );
  }
  const open = `${p.openBalance} ${p.invoiceCurrency}`;
  const tolerance = parseDecimalToMicro(
    String(YARD_INVOICE_BALANCE_TOLERANCE_MAJOR),
  );
  const difference =
    parseDecimalToMicro(p.paymentInInvoiceCurrency) -
    parseDecimalToMicro(p.openBalance);
  const rounding =
    difference !== 0n && difference <= tolerance && -difference <= tolerance
      ? '; the difference is within rounding and is not written off'
      : '';
  if (p.kind === 'OVERPAYMENT') {
    lines.push(
      `received ${received} is more than the open balance ${open}; the invoice is settled for ${p.applied} ${p.invoiceCurrency} and ${p.receiptExcess} ${p.paymentCurrency} stays open on the receipt as customer credit${rounding}`,
    );
  } else if (p.kind === 'PARTIAL') {
    lines.push(
      `received ${received} is less than the open balance ${open}; the invoice is settled for ${p.applied} ${p.invoiceCurrency} and ${p.invoiceRemaining} ${p.invoiceCurrency} stays open on the invoice${rounding}`,
    );
  }
  const a = p.accounting;
  if (a && a.direction !== 'NONE') {
    const size = a.realizedFx.replace(/^-/, '');
    lines.push(
      `D365 will record a realized exchange ${a.direction === 'GAIN' ? 'gain' : 'loss'} of ${size} ${a.accountingCurrency} on the ${p.applied} ${p.invoiceCurrency} settled (${a.appliedAtPaymentRate} ${a.accountingCurrency} at the payment-date rate vs ${a.appliedAtBookedRate} ${a.accountingCurrency} at the booked rate ${a.bookedRate}); it posts this itself when it settles, so the upload carries no exchange-difference line`,
    );
  }
  return lines;
}
