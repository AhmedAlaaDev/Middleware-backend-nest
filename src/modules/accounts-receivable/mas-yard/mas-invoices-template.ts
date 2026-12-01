import ExcelJS from 'exceljs';

import {
  MAS_CHARGE_DISPLAY_HEADERS,
  MAS_CHARGE_FIELDS,
  MAS_CHARGE_REQUIRED_FIELDS,
  MAS_INVOICE_CHARGES_SHEET_NAME,
  MAS_INVOICE_DISPLAY_HEADERS,
  MAS_INVOICE_DOCUMENT_TYPES,
  MAS_INVOICE_LOOKUP_TEMPLATE_ROWS,
  MAS_INVOICE_REQUIRED_FIELDS,
  MAS_INVOICE_SHIPPING_LINES_SHEET_NAME,
  MAS_INVOICES_GUIDE_SHEET_NAME,
  MAS_INVOICES_SHEET_NAME,
  MAS_INVOICES_TEMPLATE_ROWS,
  MAS_INVOICES_TEMPLATE_VERSION,
  MAS_SHIPPING_LINE_DISPLAY_HEADERS,
  MAS_SHIPPING_LINE_FIELDS,
  MAS_SHIPPING_LINE_REQUIRED_FIELDS,
  type MasChargeField,
  type MasInvoiceField,
  type MasShippingLineField,
  MAS_LINE_BILLING_DISPLAY_HEADERS,
  MAS_LINE_BILLING_FIELDS,
  MAS_LINE_BILLING_REQUIRED_FIELDS,
  MAS_LINE_BILLING_SHEET_NAME,
  type MasLineBillingField,
} from './mas-invoices-template.constants';

const NAVY = 'FF1F3864';
const REQUIRED_FILL = 'FFD9E2F3';
const OPTIONAL_FILL = 'FFEDEDED';
const BAND_REQUIRED = 'FF2F5597';
const BAND_OPTIONAL = 'FF7F7F7F';
const GRID = 'FFBFBFBF';
const ERROR_FILL = 'FFF8CBAD';

export const MAS_INVOICES_HEADER_ROW = 4;
export const MAS_INVOICES_FIRST_DATA_ROW = MAS_INVOICES_HEADER_ROW + 1;

const INVOICE_COLUMNS: Array<{
  field: MasInvoiceField;
  width: number;
  kind: 'date' | 'amount' | 'text';
  hint: string;
}> = [
  { field: 'date', width: 13, kind: 'date', hint: 'Invoice date, yyyy-mm-dd.' },
  {
    field: 'invoiceNumber',
    width: 13,
    kind: 'text',
    hint: 'Source invoice number. Unique per document type. It becomes the free text number, for example 25 becomes 000000025/YD.',
  },
  {
    field: 'customer',
    width: 34,
    kind: 'text',
    hint: 'Customer name. Used when the customer has to be created in MAS.',
  },
  {
    field: 'taxNo',
    width: 16,
    kind: 'text',
    hint: 'Customer tax number, kept as text. Finds the MAS customer; a missing customer is listed for creation.',
  },
  {
    field: 'charge',
    width: 14,
    kind: 'text',
    hint: 'Pick a charge from the Charges sheet.',
  },
  {
    field: 'shippingLine',
    width: 16,
    kind: 'text',
    hint: 'Pick a shipping line from the Shipping Lines sheet.',
  },
  {
    field: 'value',
    width: 16,
    kind: 'amount',
    hint: 'Amount before VAT.',
  },
  { field: 'vat', width: 12, kind: 'amount', hint: 'VAT amount; 0 if none.' },
  {
    field: 'total',
    width: 14,
    kind: 'amount',
    hint: 'Value + VAT. This is the amount of the customer invoice.',
  },
  {
    field: 'currency',
    width: 10,
    kind: 'text',
    hint: 'Invoice currency, for example EGP.',
  },
  {
    field: 'yard',
    width: 14,
    kind: 'text',
    hint: 'The yard or treasury the invoice belongs to (for example Elmas Yard). It selects the Location dimension.',
  },
  {
    field: 'documentType',
    width: 14,
    kind: 'text',
    hint: 'Invoice (default) or Credit note. Enter credit note amounts as positive numbers.',
  },
  {
    field: 'originalInvoice',
    width: 14,
    kind: 'text',
    hint: 'Credit notes only: the invoice number the credit note reverses.',
  },
  {
    field: 'dueDate',
    width: 13,
    kind: 'date',
    hint: 'Optional. Defaults to the invoice date.',
  },
  {
    field: 'paymentDate',
    width: 13,
    kind: 'date',
    hint: 'Optional. Kept in the financial tag when the yard already knows it.',
  },
  { field: 'containerNo', width: 22, kind: 'text', hint: 'Financial tag.' },
  { field: 'billOfLading', width: 20, kind: 'text', hint: 'Financial tag.' },
  { field: 'containerType', width: 14, kind: 'text', hint: 'Financial tag.' },
  { field: 'permitNo', width: 12, kind: 'text', hint: 'Reference only.' },
  { field: 'enteredBy', width: 14, kind: 'text', hint: 'Reference only.' },
];

function columnLetter(index: number): string {
  let n = index;
  let letters = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
}

function thinBorder(): Partial<ExcelJS.Borders> {
  const side = { style: 'thin' as const, color: { argb: GRID } };
  return { top: side, left: side, bottom: side, right: side };
}

function titleBand(
  sheet: ExcelJS.Worksheet,
  lastColumn: number,
  title: string,
  subtitle: string,
): void {
  const last = columnLetter(lastColumn);
  sheet.mergeCells(`A1:${last}1`);
  const titleCell = sheet.getCell('A1');
  titleCell.value = title;
  titleCell.font = { bold: true, size: 15, color: { argb: 'FFFFFFFF' } };
  titleCell.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: NAVY },
  };
  titleCell.alignment = { vertical: 'middle', indent: 1 };
  sheet.getRow(1).height = 28;

  sheet.mergeCells(`A2:${last}2`);
  const sub = sheet.getCell('A2');
  sub.value = subtitle;
  sub.font = { italic: true, size: 10, color: { argb: 'FF595959' } };
  sub.alignment = { vertical: 'middle', wrapText: true, indent: 1 };
  sheet.getRow(2).height = 30;
}

function headerCell(
  cell: ExcelJS.Cell,
  text: string,
  required: boolean,
  hint: string,
): void {
  cell.value = required ? `${text} *` : text;
  cell.font = { bold: true, color: { argb: 'FF1F1F1F' } };
  cell.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: required ? REQUIRED_FILL : OPTIONAL_FILL },
  };
  cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
  cell.border = thinBorder();
  cell.note = hint;
}

function buildInvoicesSheet(workbook: ExcelJS.Workbook): void {
  const sheet = workbook.addWorksheet(MAS_INVOICES_SHEET_NAME, {
    views: [{ state: 'frozen', ySplit: MAS_INVOICES_HEADER_ROW, xSplit: 2 }],
    properties: { tabColor: { argb: BAND_REQUIRED } },
  });
  const count = INVOICE_COLUMNS.length;
  const required = new Set(MAS_INVOICE_REQUIRED_FIELDS);
  titleBand(
    sheet,
    count,
    'MAS (mas) · Yard Invoices — customer invoices for Accounts Receivable',
    'One row per invoice line, from row 5. Columns marked * are required. Total must equal Value + VAT. Charge and Shipping Line come from the finance sheets.',
  );

  const lastRow = MAS_INVOICES_FIRST_DATA_ROW + MAS_INVOICES_TEMPLATE_ROWS - 1;
  const col = (field: MasInvoiceField) =>
    columnLetter(INVOICE_COLUMNS.findIndex((c) => c.field === field) + 1);

  INVOICE_COLUMNS.forEach((column, index) => {
    const c = index + 1;
    sheet.getColumn(c).width = column.width;
    headerCell(
      sheet.getCell(MAS_INVOICES_HEADER_ROW, c),
      MAS_INVOICE_DISPLAY_HEADERS[column.field],
      required.has(column.field),
      column.hint,
    );
  });
  sheet.getRow(MAS_INVOICES_HEADER_ROW).height = 32;

  // Group band: what is posted, and what is kept for reference.
  sheet.mergeCells(`A3:${columnLetter(11)}3`);
  const bandA = sheet.getCell('A3');
  bandA.value = 'INVOICE — posted to D365';
  bandA.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 10 };
  bandA.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: BAND_REQUIRED },
  };
  bandA.alignment = { horizontal: 'center' };
  sheet.mergeCells(`L3:${columnLetter(count)}3`);
  const bandB = sheet.getCell('L3');
  bandB.value = 'OPTIONAL — credit notes, dates, tags and reference';
  bandB.font = { bold: true, size: 9, color: { argb: 'FFFFFFFF' } };
  bandB.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: BAND_OPTIONAL },
  };
  bandB.alignment = { horizontal: 'center' };

  for (let r = MAS_INVOICES_FIRST_DATA_ROW; r <= lastRow; r += 1) {
    INVOICE_COLUMNS.forEach((column, index) => {
      const cell = sheet.getCell(r, index + 1);
      cell.border = thinBorder();
      if (column.kind === 'date') cell.numFmt = 'yyyy-mm-dd';
      else if (column.kind === 'amount') cell.numFmt = '#,##0.00';
      else cell.numFmt = '@';
    });
  }

  const validate = (field: MasInvoiceField, rule: ExcelJS.DataValidation) => {
    for (let r = MAS_INVOICES_FIRST_DATA_ROW; r <= lastRow; r += 1) {
      sheet.getCell(`${col(field)}${r}`).dataValidation = rule;
    }
  };
  validate('charge', {
    type: 'list',
    allowBlank: true,
    formulae: [
      `'${MAS_INVOICE_CHARGES_SHEET_NAME}'!$A$5:$A$${4 + MAS_INVOICE_LOOKUP_TEMPLATE_ROWS}`,
    ],
    showErrorMessage: true,
    errorTitle: 'Charge',
    error: 'Choose a charge listed on the Charges sheet.',
  });
  validate('shippingLine', {
    type: 'list',
    allowBlank: true,
    formulae: [
      `'${MAS_INVOICE_SHIPPING_LINES_SHEET_NAME}'!$A$5:$A$${4 + MAS_INVOICE_LOOKUP_TEMPLATE_ROWS}`,
    ],
    showErrorMessage: true,
    errorTitle: 'Shipping line',
    error: 'Choose a shipping line listed on the Shipping Lines sheet.',
  });
  validate('documentType', {
    type: 'list',
    allowBlank: true,
    formulae: [`"${MAS_INVOICE_DOCUMENT_TYPES.join(',')}"`],
    showErrorMessage: true,
    errorTitle: 'Document type',
    error: 'Choose Invoice or Credit note.',
  });
  for (const field of ['value', 'vat'] as const) {
    validate(field, {
      type: 'decimal',
      operator: 'greaterThanOrEqual',
      allowBlank: true,
      formulae: [0],
      showErrorMessage: true,
      errorTitle: 'Amount',
      error:
        'Enter a number of 0 or more, with at most 2 decimals. Credit notes are entered as positive numbers.',
    });
  }
  validate('total', {
    type: 'decimal',
    operator: 'greaterThan',
    allowBlank: true,
    formulae: [0],
    showErrorMessage: true,
    errorTitle: 'Total',
    error: 'Total must be greater than 0 and equal Value + VAT.',
  });

  // A total that differs from Value + VAT is shown in red.
  const first = MAS_INVOICES_FIRST_DATA_ROW;
  sheet.addConditionalFormatting({
    ref: `${col('total')}${first}:${col('total')}${lastRow}`,
    rules: [
      {
        type: 'expression',
        priority: 1,
        formulae: [
          `AND(${col('total')}${first}<>"",ROUND(${col('value')}${first}+${col('vat')}${first}-${col('total')}${first},2)<>0)`,
        ],
        style: {
          fill: {
            type: 'pattern',
            pattern: 'solid',
            bgColor: { argb: ERROR_FILL },
          },
          font: { color: { argb: 'FF9C0006' }, bold: true },
        },
      },
    ],
  });

  sheet.autoFilter = {
    from: { row: MAS_INVOICES_HEADER_ROW, column: 1 },
    to: { row: MAS_INVOICES_HEADER_ROW, column: count },
  };
}

function lookupSheet<F extends string>(
  workbook: ExcelJS.Workbook,
  name: string,
  title: string,
  subtitle: string,
  columns: Array<{ field: F; header: string; width: number; hint: string }>,
  required: ReadonlySet<F>,
): ExcelJS.Worksheet {
  const sheet = workbook.addWorksheet(name, {
    views: [{ state: 'frozen', ySplit: MAS_INVOICES_HEADER_ROW }],
    properties: { tabColor: { argb: NAVY } },
  });
  titleBand(sheet, columns.length, title, subtitle);
  sheet.mergeCells(`A3:${columnLetter(columns.length)}3`);
  const band = sheet.getCell('A3');
  band.value = 'POSTING SETUP (maintained by finance)';
  band.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 10 };
  band.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: BAND_REQUIRED },
  };
  band.alignment = { horizontal: 'center' };
  columns.forEach((column, index) => {
    sheet.getColumn(index + 1).width = column.width;
    headerCell(
      sheet.getCell(MAS_INVOICES_HEADER_ROW, index + 1),
      column.header,
      required.has(column.field),
      column.hint,
    );
  });
  sheet.getRow(MAS_INVOICES_HEADER_ROW).height = 32;
  const lastRow =
    MAS_INVOICES_FIRST_DATA_ROW + MAS_INVOICE_LOOKUP_TEMPLATE_ROWS - 1;
  for (let r = MAS_INVOICES_FIRST_DATA_ROW; r <= lastRow; r += 1) {
    columns.forEach((_, index) => {
      const cell = sheet.getCell(r, index + 1);
      cell.border = thinBorder();
      cell.numFmt = '@';
    });
  }
  return sheet;
}

const CHARGE_HINTS: Record<MasChargeField, [number, string]> = {
  charge: [
    18,
    'Name used on the Invoices sheet (for example In, Out, Shifting).',
  ],
  chargeType: [
    24,
    'Exact description of the ChargeType dimension value in MAS D365 (for example Loading). Finance calls this the revenue type.',
  ],
  revenueAccount: [
    18,
    'Revenue main account the invoice credits (for example 415101).',
  ],
  costCenter: [14, 'Cost center dimension (finance example: 2401).'],
  billingCode: [
    16,
    'Billing code in MAS D365 for the shipping line billing classification.',
  ],
  approved: [
    16,
    'Yes once finance has checked this row. A row that is not approved blocks its invoices.',
  ],
  notes: [50, 'Free text for the reader.'],
};

const SHIPPING_LINE_HINTS: Record<MasShippingLineField, [number, string]> = {
  shippingLine: [22, 'Name used on the Invoices sheet.'],
  group: [22, 'Group label of the shipping line.'],
  billingClassification: [
    26,
    'Billing classification created in MAS D365 for this shipping line.',
  ],
};

function buildChargesSheet(workbook: ExcelJS.Workbook): void {
  lookupSheet<MasChargeField>(
    workbook,
    MAS_INVOICE_CHARGES_SHEET_NAME,
    'Charges — what each charge posts to (maintained by finance)',
    'Each invoice line credits the Revenue Account of its charge, with the cost center, the revenue type (ChargeType) and the billing code. Nothing is posted with an unapproved or unknown value.',
    MAS_CHARGE_FIELDS.map((field) => ({
      field,
      header: MAS_CHARGE_DISPLAY_HEADERS[field],
      width: CHARGE_HINTS[field][0],
      hint: CHARGE_HINTS[field][1],
    })),
    new Set(MAS_CHARGE_REQUIRED_FIELDS),
  );
}

function buildShippingLinesSheet(workbook: ExcelJS.Workbook): void {
  lookupSheet<MasShippingLineField>(
    workbook,
    MAS_INVOICE_SHIPPING_LINES_SHEET_NAME,
    'Shipping Lines — billing classification of each line (maintained by finance)',
    'The billing classification decides the billing code and the terms of payment of the invoice. It must exist in MAS D365.',
    MAS_SHIPPING_LINE_FIELDS.map((field) => ({
      field,
      header: MAS_SHIPPING_LINE_DISPLAY_HEADERS[field],
      width: SHIPPING_LINE_HINTS[field][0],
      hint: SHIPPING_LINE_HINTS[field][1],
    })),
    new Set(MAS_SHIPPING_LINE_REQUIRED_FIELDS),
  );
}

function buildLineBillingSheet(workbook: ExcelJS.Workbook): void {
  const hints: Record<MasLineBillingField, string> = {
    shippingLine: 'Name used on the Shipping Lines sheet.',
    charge: 'Name used on the Charges sheet.',
    billingCode:
      "Billing code for this charge on this line, as created in MAS D365 and linked to the line's billing classification.",
  };
  lookupSheet<MasLineBillingField>(
    workbook,
    MAS_LINE_BILLING_SHEET_NAME,
    'Line Billing Codes — a charge billed with its own code on one shipping line (maintained by finance)',
    'Optional. Use a row only when a shipping line bills a charge with a different code from the Charges sheet (for example Habag Lloyd). Lines without a row use the Charges sheet code.',
    MAS_LINE_BILLING_FIELDS.map((field) => ({
      field,
      header: MAS_LINE_BILLING_DISPLAY_HEADERS[field],
      width: field === 'billingCode' ? 18 : 24,
      hint: hints[field],
    })),
    new Set(MAS_LINE_BILLING_REQUIRED_FIELDS),
  );
}

const GUIDE_LINES: Array<[string, string]> = [
  ['What this file does', ''],
  [
    '',
    'Each row on the Invoices sheet is a yard invoice. The middleware creates a customer free-text invoice in MAS: the customer is debited and the revenue account of the charge is credited, with VAT. Finance posts the invoices in D365. The money is collected afterwards with the Collections template.',
  ],
  ['Steps', ''],
  [
    '1',
    'Finance fills the Charges and Shipping Lines sheets and marks each charge Approved by Finance.',
  ],
  [
    '2',
    'Enter one invoice per row on the Invoices sheet, starting on row 5. Do not add total or note rows.',
  ],
  [
    '3',
    'Upload the file in Accounts Receivable → Yard document, company MAS. Fix any line the batch lists and upload again.',
  ],
  ['4', 'Create the customers listed as missing, then post the batch to D365.'],
  ['Checks', ''],
  [
    '',
    'Total must equal Value + VAT, to the cent. Value and VAT cannot be negative. Credit notes are positive numbers with Document Type "Credit note".',
  ],
  [
    '',
    'An invoice number can appear once as an invoice and once as a credit note in a file.',
  ],
  [
    '',
    'The customer is found by its tax number. The charge, the shipping line, the billing code, the account and the tax groups must exist in MAS D365.',
  ],
  ['Collection', ''],
  [
    '',
    'After finance posts the invoices, upload the Collections template (Cash In). Its InvoiceNumber is the free text number, for example 000000025/YD.',
  ],
];

function buildGuideSheet(workbook: ExcelJS.Workbook): void {
  const sheet = workbook.addWorksheet(MAS_INVOICES_GUIDE_SHEET_NAME, {
    properties: { tabColor: { argb: BAND_OPTIONAL } },
  });
  sheet.getColumn(1).width = 20;
  sheet.getColumn(2).width = 110;
  titleBand(
    sheet,
    2,
    'How to use this template',
    `Template version ${MAS_INVOICES_TEMPLATE_VERSION}. Sheets: ${MAS_INVOICES_SHEET_NAME} (users), ${MAS_INVOICE_CHARGES_SHEET_NAME} and ${MAS_INVOICE_SHIPPING_LINES_SHEET_NAME} (finance).`,
  );
  let r = 4;
  for (const [label, text] of GUIDE_LINES) {
    const a = sheet.getCell(r, 1);
    const b = sheet.getCell(r, 2);
    if (text === '') {
      a.value = label;
      a.font = { bold: true, color: { argb: NAVY }, size: 12 };
      r += 1;
      continue;
    }
    a.value = label;
    a.alignment = { horizontal: 'right', vertical: 'top' };
    a.font = { bold: true };
    b.value = text;
    b.alignment = { wrapText: true, vertical: 'top' };
    r += 1;
  }
}

/** The MAS invoices template: Invoices, Charges, Shipping Lines and How to use. */
export async function buildMasInvoicesTemplate(): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'D365FO Middleware';
  workbook.company = 'MAS';
  buildInvoicesSheet(workbook);
  buildChargesSheet(workbook);
  buildShippingLinesSheet(workbook);
  buildLineBillingSheet(workbook);
  buildGuideSheet(workbook);
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

/** The same guide as Markdown, for the guide download. */
export function buildMasInvoicesGuide(): string {
  const lines = [
    `# MAS Yard Invoices template (version ${MAS_INVOICES_TEMPLATE_VERSION})`,
    '',
  ];
  for (const [label, text] of GUIDE_LINES) {
    if (text === '') lines.push('', `## ${label}`, '');
    else lines.push(label ? `${label}. ${text}` : `- ${text}`);
  }
  const required = new Set(MAS_INVOICE_REQUIRED_FIELDS);
  lines.push(
    '',
    '## Invoices columns',
    '',
    '| Column | Required | Meaning |',
    '| --- | --- | --- |',
    ...INVOICE_COLUMNS.map(
      (c) =>
        `| ${MAS_INVOICE_DISPLAY_HEADERS[c.field]} | ${required.has(c.field) ? 'Yes' : 'No'} | ${c.hint} |`,
    ),
    '',
    '## Charges columns',
    '',
    '| Column | Meaning |',
    '| --- | --- |',
    ...MAS_CHARGE_FIELDS.map(
      (f) => `| ${MAS_CHARGE_DISPLAY_HEADERS[f]} | ${CHARGE_HINTS[f][1]} |`,
    ),
    '',
    '## Shipping Lines columns',
    '',
    '| Column | Meaning |',
    '| --- | --- |',
    ...MAS_SHIPPING_LINE_FIELDS.map(
      (f) =>
        `| ${MAS_SHIPPING_LINE_DISPLAY_HEADERS[f]} | ${SHIPPING_LINE_HINTS[f][1]} |`,
    ),
    '',
  );
  return lines.join('\n');
}
