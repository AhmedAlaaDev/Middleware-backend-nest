import ExcelJS from 'exceljs';

import {
  YARD_INVOICE_LIMITS,
  YARD_INVOICE_TEMPLATE_HEADERS,
  YARD_INVOICE_TEMPLATE_SHEET,
  type YardInvoiceTemplateHeader,
} from './yard-invoice.constants';

/**
 * The blank collections template: the eight-column file of the invoice-driven Yard Cash In
 * upload. The parser takes exactly one sheet named "Template" with these headers in this
 * order and no extra column, so the guide travels as Markdown and the hints as header
 * notes. Each row collects money against one posted invoice: debit the cash or bank
 * account, credit the customer, settled to the invoice.
 */
export const YARD_COLLECTIONS_TEMPLATE_VERSION = 1;

const TEMPLATE_ROWS = 1000;

const COLUMNS: Record<
  YardInvoiceTemplateHeader,
  { width: number; kind: 'text' | 'date' | 'amount'; hint: string }
> = {
  PaymentSerial: {
    width: 18,
    kind: 'text',
    hint: 'Unique serial of the collection, kept as text (up to 50 characters). A repeated serial blocks the file.',
  },
  PaymentDate: {
    width: 14,
    kind: 'date',
    hint: 'Date the money was received: yyyy-mm-dd or dd-mm-yyyy.',
  },
  'Payment Type': {
    width: 14,
    kind: 'text',
    hint: 'Cash, Cheque, Transfer or Deposit. Cash uses a petty cash account; the others a bank account.',
  },
  'PaymentNet Total': {
    width: 18,
    kind: 'amount',
    hint: 'Amount received, greater than zero. It cannot exceed the open balance of the invoice.',
  },
  PaymentCurrency: {
    width: 16,
    kind: 'text',
    hint: 'Three-letter currency code. It must equal the currency of the invoice.',
  },
  PaymentReference: {
    width: 26,
    kind: 'text',
    hint: `Optional. At most ${YARD_INVOICE_LIMITS.maxReferenceLength} characters; a longer text is refused, not cut.`,
  },
  SAFE_BankAccount: {
    width: 20,
    kind: 'text',
    hint: 'The D365 petty cash ID (Cash) or bank account ID that received the money.',
  },
  InvoiceNumber: {
    width: 22,
    kind: 'text',
    hint: 'Free text number of the posted invoice, exactly as in D365 (for example 000000025/YD). Kept as text.',
  },
};

/** The blank collections template. */
export async function buildYardInvoiceCollectionsTemplate(): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'D365FO Middleware';
  const sheet = workbook.addWorksheet(YARD_INVOICE_TEMPLATE_SHEET, {
    views: [{ state: 'frozen', ySplit: 1 }],
  });

  YARD_INVOICE_TEMPLATE_HEADERS.forEach((header, index) => {
    const spec = COLUMNS[header];
    sheet.getColumn(index + 1).width = spec.width;
    const cell = sheet.getCell(1, index + 1);
    cell.value = header;
    cell.font = { bold: true };
    cell.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FFD9E2F3' },
    };
    cell.alignment = {
      vertical: 'middle',
      horizontal: 'center',
      wrapText: true,
    };
    cell.note = spec.hint;
  });
  sheet.getRow(1).height = 30;

  for (let r = 2; r <= TEMPLATE_ROWS + 1; r += 1) {
    YARD_INVOICE_TEMPLATE_HEADERS.forEach((header, index) => {
      const cell = sheet.getCell(r, index + 1);
      const kind = COLUMNS[header].kind;
      cell.numFmt =
        kind === 'date' ? 'yyyy-mm-dd' : kind === 'amount' ? '#,##0.00' : '@';
    });
    sheet.getCell(r, 3).dataValidation = {
      type: 'list',
      allowBlank: true,
      formulae: ['"Cash,Cheque,Transfer,Deposit"'],
      showErrorMessage: true,
      errorTitle: 'Payment Type',
      error: 'Choose Cash, Cheque, Transfer or Deposit.',
    };
  }
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

/** The collections guide, as Markdown. */
export function buildYardInvoiceCollectionsGuide(): string {
  return [
    `# Collections template (version ${YARD_COLLECTIONS_TEMPLATE_VERSION})`,
    '',
    'One row collects money against one **posted** customer invoice: the cash or bank account is debited,',
    'the customer is credited, and the receipt is settled to the invoice when settlement is enabled.',
    'It is the second step after the invoices were uploaded to Accounts Receivable and posted in D365.',
    '',
    '## Rules',
    '',
    `- One sheet named **${YARD_INVOICE_TEMPLATE_SHEET}** with exactly these headers, in this order: ${YARD_INVOICE_TEMPLATE_HEADERS.join(', ')}. No extra column.`,
    '- PaymentSerial, PaymentReference, SAFE_BankAccount and InvoiceNumber are stored as text. A numeric cell is refused.',
    '- No formulas. Enter the values.',
    '- Amounts are greater than zero. Credit notes (a number ending in -CN) are not collected here.',
    `- At most ${YARD_INVOICE_LIMITS.maxDataRows} rows per file; PaymentReference at most 35 characters.`,
    '- The customer, the dimensions and the financial tag come from the posted invoice in D365, not from the file.',
    '- The payment currency must equal the invoice currency, and the amount cannot exceed the invoice open balance.',
    '',
    '## Columns',
    '',
    '| Column | Meaning |',
    '| --- | --- |',
    ...YARD_INVOICE_TEMPLATE_HEADERS.map(
      (header) => `| ${header} | ${COLUMNS[header].hint} |`,
    ),
    '',
    '## Example',
    '',
    '| PaymentSerial | PaymentDate | Payment Type | PaymentNet Total | PaymentCurrency | PaymentReference | SAFE_BankAccount | InvoiceNumber |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
    '| MAS-000025 | 2026-11-12 | Cash | 2280.00 | EGP | Inv 25 HLBU2421370 | (petty cash ID) | 000000025/YD |',
    '',
  ].join('\n');
}
