import { YardOffsetAccountResolution } from './yard-invoice-account.resolver';
import {
  YardInvoiceGroup,
  YardInvoicePayment,
} from './yard-invoice-aggregation';
import { microToString } from './yard-invoice-decimal';
import {
  YardInvoiceLookupResult,
  YardInvoiceMetadata,
} from './yard-invoice-lookup.types';

import { EntryRawDataModel } from '@/modules/entry-processor/models';

/**
 * Maps one validated, consolidated Yard invoice group to the existing Cash-In
 * Yard source-row contract (EntryRawDataModel keys read by
 * CashInDirectLineBuilder). This is pure: it takes already-validated inputs
 * and never reads D365 or the workbook.
 *
 * Field mapping (business rules tracked in docs/cash-in-yard-invoice-upload.md):
 *   ACCOUNTTYPE                 'Cust'
 *   ACCOUNTDISPLAYVALUE         D365 CustTrans AccountNum (invoice customer)
 *   DEFAULTDIMENSIONDISPLAYVALUE D365 FreeTextInvoiceHeaders.DefaultDimensionDisplayValue
 *   FINTAGDISPLAYVALUE          D365 posted receivable-line tag
 *   OFFSETACCOUNTTYPE           'Petty cash' (Cash) or 'Bank' (other types)
 *   OFFSETACCOUNTDISPLAYVALUE   template SAFE_BankAccount (trimmed), validated
 *   OFFSETFINTAGDISPLAYVALUE    same invoice tag (assumption to confirm)
 *   CREDITAMOUNT                consolidated rounded total (receipt)
 *   DEBITAMOUNT                 0
 *   CURRENCYCODE                payment currency (the cash received)
 *   EXCHANGERATE                D365 payment-date rate x100 read at review
 *                               (ShipLink); 0 lets the processor resolve it (Yard)
 *   TRANSDATE                   template PaymentDate (YYYY-MM-DD)
 *   INVOICE                     template InvoiceNumber (exact text)
 *   PAYMENTID                   first PaymentSerial by source row; all serials
 *                               are kept on the job for traceability
 *   PAYMENTREFERENCE            template PaymentReference
 *   VOUCHERTYPE                 template Payment Type (Cash/Cheque/Transfer/Deposit)
 *   SafeType                    'Customer Collection' (required by the direct
 *                               Cash-In validator)
 *   DESCRIPTION                 'Yard receipt <invoice>'
 */
export interface YardPostingSourceMapping {
  /** Index of this row in the adapter output (0-based). */
  rowIndex: number;
  invoiceNumber: string;
  sourceRefs: string[];
  paymentSerials: string[];
  roundedTotalText: string;
}

export interface YardPostingAdapterInput {
  group: YardInvoiceGroup;
  metadata: YardInvoiceMetadata;
  offsetAccount: YardOffsetAccountResolution;
  /** Journal ExchangeRate (x100) of the receipt; 0 or absent: processor resolves it. */
  receiptExchangeRate?: number;
}

export class YardPostingAdapterError extends Error {}

/**
 * One Cash-In row per payment of each invoice. An invoice paid under two
 * references yields two rows with the same INVOICE and their own PAYMENTREFERENCE.
 * Line numbers run 1..n across the whole output.
 */
export function buildYardCashInSourceRows(
  inputs: YardPostingAdapterInput[],
  receiptPrefix = 'Yard receipt ',
  creditNotePrefix = 'Yard credit note ',
): {
  rows: EntryRawDataModel[];
  mapping: YardPostingSourceMapping[];
} {
  const rows: EntryRawDataModel[] = [];
  const mapping: YardPostingSourceMapping[] = [];

  for (const input of inputs) {
    for (const payment of input.group.payments) {
      rows.push(
        buildYardCashInPaymentRow(
          input,
          payment,
          rows.length + 1,
          receiptPrefix,
          creditNotePrefix,
        ),
      );
      mapping.push({
        rowIndex: rows.length - 1,
        invoiceNumber: input.group.invoiceNumber,
        sourceRefs: [...payment.sourceRefs],
        paymentSerials: [...payment.paymentSerials],
        roundedTotalText: payment.roundedTotalText,
      });
    }
  }

  return { rows, mapping };
}

/**
 * Cash-In row for one payment of a validated invoice. Throws when the invoice
 * or its payment is not postable; nothing is filled from another row.
 */
export function buildYardCashInPaymentRow(
  input: YardPostingAdapterInput,
  payment: YardInvoicePayment,
  lineNumber: number,
  receiptPrefix = 'Yard receipt ',
  creditNotePrefix = 'Yard credit note ',
): EntryRawDataModel {
  const { group, metadata, offsetAccount } = input;
  if (offsetAccount.status !== 'OK' || !offsetAccount.accountType) {
    throw new YardPostingAdapterError(
      `invoice ${group.invoiceNumber}: offset account not validated (${offsetAccount.status})`,
    );
  }
  if (metadata.invoiceNumber !== group.invoiceNumber) {
    throw new YardPostingAdapterError(
      `invoice ${group.invoiceNumber}: metadata belongs to another invoice`,
    );
  }
  if (
    !metadata.customerAccount ||
    !metadata.financialTagDisplayValue ||
    !metadata.defaultDimensionDisplayValue
  ) {
    throw new YardPostingAdapterError(
      `invoice ${group.invoiceNumber}: D365 customer, dimension or tag is missing`,
    );
  }
  if (
    group.isCreditNote ? payment.roundedTotal >= 0n : payment.roundedTotal <= 0n
  ) {
    throw new YardPostingAdapterError(
      `invoice ${group.invoiceNumber}: consolidated amount must be ${group.isCreditNote ? 'negative for a credit note' : 'positive'}`,
    );
  }
  const amount = Number(
    microToString(
      group.isCreditNote ? -payment.roundedTotal : payment.roundedTotal,
    ),
  );

  return {
    UniqueId: lineNumber,
    LINENUMBER: lineNumber,
    TRANSDATE: group.paymentDate,
    DESCRIPTION: `${group.isCreditNote ? creditNotePrefix : receiptPrefix}${group.invoiceNumber}`,
    ACCOUNTTYPE: 'Cust',
    ACCOUNTDISPLAYVALUE: metadata.customerAccount,
    DEFAULTDIMENSIONDISPLAYVALUE: metadata.defaultDimensionDisplayValue,
    FINTAGDISPLAYVALUE: metadata.financialTagDisplayValue,
    OFFSETACCOUNTTYPE: offsetAccount.accountType,
    OFFSETACCOUNTDISPLAYVALUE: offsetAccount.accountDisplayValue,
    OFFSETFINTAGDISPLAYVALUE: metadata.financialTagDisplayValue,
    // The receipt is in the currency the cash was received in. For Yard this is
    // validated to equal the invoice currency.
    CURRENCYCODE: group.currencyCode,
    EXCHANGERATE: input.receiptExchangeRate ?? 0,
    CREDITAMOUNT: group.isCreditNote ? 0 : amount,
    DEBITAMOUNT: group.isCreditNote ? amount : 0,
    INVOICE: group.invoiceNumber,
    PAYMENTID: payment.paymentSerials[0] ?? '',
    PAYMENTREFERENCE: payment.paymentReference,
    VOUCHERTYPE: group.paymentType,
    VoucherType: group.paymentType,
    SafeType: 'Customer Collection',
    DOCUMENT: '',
    DOCUMENTDATE: group.paymentDate,
    DUEDATE: '',
  } as unknown as EntryRawDataModel;
}

/** Helper for callers that hold lookups keyed by invoice number. */
export function metadataFromLookup(
  lookup: YardInvoiceLookupResult | undefined,
): YardInvoiceMetadata {
  if (!lookup || lookup.status !== 'FOUND') {
    throw new YardPostingAdapterError(
      `D365 lookup not FOUND (${lookup?.status ?? 'missing'})`,
    );
  }
  return lookup.metadata;
}
