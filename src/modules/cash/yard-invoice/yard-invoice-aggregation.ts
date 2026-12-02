import {
  absMicro,
  Micro,
  microToString,
  roundMicroToCurrency,
} from './yard-invoice-decimal';
import { YardPaymentRecord } from './yard-invoice-record';

import { getCurrencyDecimals } from '@/modules/cash/processors/outbound/vendor-payment/utils/money.util';

export interface YardInvoiceAggregationIssue {
  invoiceNumber: string;
  /** Source references such as "yard.!17489" or "Template!2". */
  sourceRefs: string[];
  message: string;
}

/** One source row that contributes to a consolidated invoice. */
export interface YardSourceRef {
  sourceSheet: string;
  sourceRow: number;
  paymentSerial: string | null;
  amountText: string;
  amount: Micro;
  workbookCustomerAccount: string | null;
  workbookDimension: string | null;
  workbookFinTag: string | null;
  paymentReference: string;
}

/**
 * One payment of an invoice: the rows of the invoice that share one
 * PaymentReference. A customer may pay the same invoice in separate transfers,
 * each with its own reference, so each payment is posted as its own receipt line.
 */
export interface YardInvoicePayment {
  paymentReference: string;
  /** Serials of this payment's rows, in workbook order. */
  paymentSerials: string[];
  /** Sheet!row labels of this payment's rows. */
  sourceRefs: string[];
  rawTotal: Micro;
  rawTotalText: string;
  roundedTotal: Micro;
  roundedTotalText: string;
}

export interface YardInvoiceGroup {
  invoiceNumber: string;
  currencyCode: string;
  paymentType: string;
  safeBankAccount: string;
  paymentDate: string;
  /**
   * Display only: the distinct payment references joined by " | ". Posting uses
   * `payments`, one receipt line per reference.
   */
  paymentReference: string;
  /** One entry per distinct PaymentReference, in workbook order. */
  payments: YardInvoicePayment[];
  /** Contributing source rows, in workbook order. */
  sources: YardSourceRef[];
  /** Serials of contributing rows, when the format has serials. */
  paymentSerials: string[];
  /** Sheet!row labels for display and audit. */
  sourceRefs: string[];
  rawTotal: Micro;
  rawTotalText: string;
  decimals: number;
  roundedTotal: Micro;
  roundedTotalText: string;
  /** rounded - raw: the rounding change applied to this invoice. */
  roundingChange: Micro;
  roundingChangeText: string;
  /** |raw - rounded|, reported so the reviewer sees the material difference. */
  roundingVariance: Micro;
  roundingVarianceText: string;
  /** Workbook values seen across the group (Yards format only). */
  workbookCustomerAccounts: string[];
  workbookDimensions: string[];
  workbookFinTags: string[];
  /** True when any contributing row is a credit note. */
  isCreditNote: boolean;
  /** Empty when the group is consolidatable. */
  errors: string[];
}

export interface YardInvoiceAggregationResult {
  groups: YardInvoiceGroup[];
  issues: YardInvoiceAggregationIssue[];
}

/**
 * PaymentReference is deliberately not here: rows of one invoice with different
 * references are separate payments (see YardInvoicePayment).
 */
/** Each field with the name the uploader sees in the workbook. */
const FIELDS_THAT_MUST_AGREE = [
  ['currencyCode', 'PaymentCurrency'],
  ['paymentType', 'Payment Type'],
  ['safeBankAccount', 'SAFE_BankAccount'],
  ['paymentDate', 'PaymentDate'],
] as const;

const WORKBOOK_FIELDS_THAT_MUST_AGREE = [
  ['workbookCustomerAccount', 'Customer account'],
  ['workbookDimension', 'Dimensions'],
  ['workbookFinTag', 'Financial tag'],
] as const;

/**
 * Canonical form used only to detect distinct invoices that would collapse
 * into one key. Lookups use the exact trimmed invoice text.
 */
export function invoiceCollisionKey(invoiceNumber: string): string {
  return invoiceNumber.toUpperCase().replace(/\s+/g, '');
}

function refOf(record: YardPaymentRecord): string {
  return `${record.sourceSheet}!${record.sourceRow}`;
}

/** The eight-column upload has one sheet, so its rows need no sheet name. */
export function yardFileRowLabel(sourceRef: string): string {
  return sourceRef.replace(/^Template!/, '');
}

function describeRows(rows: YardPaymentRecord[]): string {
  const labels = rows.map((r) => yardFileRowLabel(refOf(r)));
  return `${labels.length === 1 ? 'row' : 'rows'} ${labels.join(', ')}`;
}

/**
 * Names the column and which file rows hold which value, for example
 * 'Rows of this invoice have a different Payment Type: row 7 = "Cash"; row 8 =
 * "Deposit"'. Null when every row has the same value.
 */
function describeDifference(
  column: string,
  rows: YardPaymentRecord[],
  valueOf: (row: YardPaymentRecord) => string,
): string | null {
  const byValue = new Map<string, YardPaymentRecord[]>();
  for (const row of rows) {
    const value = valueOf(row);
    byValue.set(value, [...(byValue.get(value) ?? []), row]);
  }
  if (byValue.size <= 1) return null;
  const parts = [...byValue].map(
    ([value, list]) =>
      `${describeRows(list)} = ${value === '' ? '(empty)' : `"${value}"`}`,
  );
  return `Rows of this invoice have a different ${column}: ${parts.join('; ')}`;
}

/** Rows keyed by PaymentReference, in first-seen (workbook) order. */
function groupRowsByReference(
  rows: YardPaymentRecord[],
): Map<string, YardPaymentRecord[]> {
  const byReference = new Map<string, YardPaymentRecord[]>();
  for (const row of rows) {
    const list = byReference.get(row.paymentReference) ?? [];
    list.push(row);
    byReference.set(row.paymentReference, list);
  }
  return byReference;
}

function sumAmounts(rows: YardPaymentRecord[]): Micro {
  return rows.reduce<Micro>((sum, r) => sum + r.amount, 0n);
}

/**
 * Consolidates payment records into one group per exact invoice number.
 * Rows are never reordered, split or chosen by "first row wins". A group whose
 * rows disagree on a posting field or on a workbook value gets errors and is
 * not consolidatable. Credit notes are kept in the group for review and block it.
 */
export function aggregateYardInvoiceRecords(
  records: YardPaymentRecord[],
  options: { allowCreditNotes?: boolean } = {},
): YardInvoiceAggregationResult {
  const issues: YardInvoiceAggregationIssue[] = [];

  const variantsByKey = new Map<string, Set<string>>();
  for (const record of records) {
    const key = invoiceCollisionKey(record.invoiceNumber);
    const set = variantsByKey.get(key) ?? new Set<string>();
    set.add(record.invoiceNumber);
    variantsByKey.set(key, set);
  }
  const blockedInvoices = new Set<string>();
  for (const [key, variants] of variantsByKey) {
    if (variants.size <= 1) continue;
    const list = [...variants];
    for (const variant of list) {
      blockedInvoices.add(variant);
      issues.push({
        invoiceNumber: variant,
        sourceRefs: records
          .filter((r) => r.invoiceNumber === variant)
          .map(refOf),
        message: `invoice numbers ${list.map((v) => `"${v}"`).join(', ')} collide after normalization (${key}); distinct invoices are never merged`,
      });
    }
  }

  const serialRows = new Map<string, YardPaymentRecord[]>();
  for (const record of records) {
    if (record.paymentSerial === null) continue;
    const list = serialRows.get(record.paymentSerial) ?? [];
    list.push(record);
    serialRows.set(record.paymentSerial, list);
  }
  /** Repeated-serial message by the Sheet!row of each row that carries it. */
  const repeatedSerialMessages = new Map<string, string>();
  for (const [serial, list] of serialRows) {
    if (list.length > 1) {
      const message = `PaymentSerial "${serial}" is repeated on file ${describeRows(list)}`;
      list.forEach((r) => repeatedSerialMessages.set(refOf(r), message));
      issues.push({
        invoiceNumber: '',
        sourceRefs: list.map(refOf),
        message: `PaymentSerial "${serial}" appears on multiple rows; a repeated payment would be counted twice`,
      });
    }
  }

  const byInvoice = new Map<string, YardPaymentRecord[]>();
  for (const record of records) {
    if (blockedInvoices.has(record.invoiceNumber)) continue;
    const list = byInvoice.get(record.invoiceNumber) ?? [];
    list.push(record);
    byInvoice.set(record.invoiceNumber, list);
  }

  const groups: YardInvoiceGroup[] = [];
  for (const [invoiceNumber, rows] of byInvoice) {
    const first = rows[0];
    const errors: string[] = [];

    for (const [field, column] of [
      ...FIELDS_THAT_MUST_AGREE,
      ...WORKBOOK_FIELDS_THAT_MUST_AGREE,
    ]) {
      const difference = describeDifference(column, rows, (r) =>
        String(r[field] ?? ''),
      );
      if (difference) errors.push(difference);
    }

    errors.push(
      ...new Set(
        rows
          .map((r) => repeatedSerialMessages.get(refOf(r)))
          .filter((m): m is string => m !== undefined),
      ),
    );

    const isCreditNote = rows.some((r) => r.isCreditNote);
    if (isCreditNote && !options.allowCreditNotes) {
      errors.push(
        'credit note (-CN): not supported by the Yard cash receipt flow; the file cannot be submitted until these rows are removed or handled outside this flow',
      );
    } else if (isCreditNote && rows.some((r) => r.amount >= 0n)) {
      errors.push('credit note (-CN): every row must be a negative amount');
    }
    if (!isCreditNote && rows.some((r) => r.amount <= 0n)) {
      errors.push('contains a zero or negative amount');
    }

    const decimals = getCurrencyDecimals(first.currencyCode);
    const referenceRows = groupRowsByReference(rows);
    const payments: YardInvoicePayment[] = [];
    for (const [reference, paymentRows] of referenceRows) {
      const raw = sumAmounts(paymentRows);
      const { rounded: paymentRounded, unit } = roundMicroToCurrency(
        raw,
        decimals,
      );
      const paymentVariance = absMicro(raw - paymentRounded);
      if (paymentVariance > unit / 2n) {
        const label = referenceRows.size > 1 ? `payment "${reference}" ` : '';
        errors.push(
          `${label}rounding to ${decimals} decimals changes the total by ${microToString(paymentVariance)}, more than half a minor unit; rejected`,
        );
      }
      payments.push({
        paymentReference: reference,
        paymentSerials: paymentRows
          .map((r) => r.paymentSerial)
          .filter((s): s is string => s !== null),
        sourceRefs: paymentRows.map(refOf),
        rawTotal: raw,
        rawTotalText: microToString(raw),
        roundedTotal: paymentRounded,
        roundedTotalText: microToString(paymentRounded),
      });
    }
    const rawTotal = sumAmounts(rows);
    const rounded = payments.reduce<Micro>(
      (sum, p) => sum + p.roundedTotal,
      0n,
    );
    const variance = absMicro(rawTotal - rounded);

    const distinct = (values: (string | null)[]) => [
      ...new Set(values.filter((v): v is string => v !== null && v !== '')),
    ];

    groups.push({
      invoiceNumber,
      currencyCode: first.currencyCode,
      paymentType: first.paymentType,
      safeBankAccount: first.safeBankAccount,
      paymentDate: first.paymentDate,
      paymentReference: payments.map((p) => p.paymentReference).join(' | '),
      payments,
      sources: rows.map((r) => ({
        sourceSheet: r.sourceSheet,
        sourceRow: r.sourceRow,
        paymentSerial: r.paymentSerial,
        amountText: r.amountText,
        amount: r.amount,
        workbookCustomerAccount: r.workbookCustomerAccount,
        workbookDimension: r.workbookDimension,
        workbookFinTag: r.workbookFinTag,
        paymentReference: r.paymentReference,
      })),
      paymentSerials: rows
        .map((r) => r.paymentSerial)
        .filter((s): s is string => s !== null),
      sourceRefs: rows.map(refOf),
      rawTotal,
      rawTotalText: microToString(rawTotal),
      decimals,
      roundedTotal: rounded,
      roundedTotalText: microToString(rounded),
      roundingChange: rounded - rawTotal,
      roundingChangeText: microToString(rounded - rawTotal),
      roundingVariance: variance,
      roundingVarianceText: microToString(variance),
      workbookCustomerAccounts: distinct(
        rows.map((r) => r.workbookCustomerAccount),
      ),
      workbookDimensions: distinct(rows.map((r) => r.workbookDimension)),
      workbookFinTags: distinct(rows.map((r) => r.workbookFinTag)),
      isCreditNote,
      errors,
    });
  }

  return { groups, issues };
}
