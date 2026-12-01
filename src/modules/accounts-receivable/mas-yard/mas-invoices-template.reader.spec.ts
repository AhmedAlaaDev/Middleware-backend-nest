import ExcelJS from 'exceljs';

import {
  applyMasArYardOverlay,
  emptyMasArYardConfig,
} from './mas-ar-yard.config';
import { resolveMasArYardRow } from './mas-ar-yard.resolver';
import {
  buildMasInvoicesGuide,
  buildMasInvoicesTemplate,
  MAS_INVOICES_FIRST_DATA_ROW,
  MAS_INVOICES_HEADER_ROW,
} from './mas-invoices-template';
import {
  MAS_INVOICE_CHARGES_SHEET_NAME,
  MAS_INVOICE_SHIPPING_LINES_SHEET_NAME,
  MAS_INVOICES_SHEET_NAME,
} from './mas-invoices-template.constants';
import {
  isMasInvoicesWorkbook,
  parseMasInvoicesWorkbook,
} from './mas-invoices-template.reader';

type Row = Record<string, string | number | Date>;

const INVOICE: Row = {
  Date: '2026-11-12',
  'Invoice No': '25',
  Customer: 'ANGEL YEAST EGYPT',
  'Customer Tax No': '335093337',
  Charge: 'Out',
  'Shipping Line': 'CMA',
  'Value (excl. VAT)': 2000,
  VAT: 280,
  Total: 2280,
  Currency: 'EGP',
  Yard: 'Elmas Yard',
  'Container No': 'HAMU4342881',
  'B/L': '12716190',
  'Container Type': '40DC',
};

const CHARGE: Row = {
  Charge: 'Out',
  'Revenue Type': 'Loading',
  'Revenue Account': '415101',
  'Cost Center': '2401',
  'Billing Code': 'BC-OUT',
  'Approved by Finance': 'Yes',
};

const SHIPPING_LINE: Row = {
  'Shipping Line': 'CMA',
  Group: 'CMA',
  'Billing Classification': 'Yard-CMA',
};

function headerColumns(sheet: ExcelJS.Worksheet): Map<string, number> {
  const columns = new Map<string, number>();
  sheet.getRow(MAS_INVOICES_HEADER_ROW).eachCell((cell, column) => {
    const text = typeof cell.value === 'string' ? cell.value : '';
    columns.set(text.replace(' *', ''), column);
  });
  return columns;
}

function fill(sheet: ExcelJS.Worksheet, rows: Row[]): void {
  const columns = headerColumns(sheet);
  rows.forEach((row, index) => {
    for (const [header, value] of Object.entries(row)) {
      const column = columns.get(header);
      if (!column) throw new Error(`no column "${header}" on ${sheet.name}`);
      sheet.getCell(MAS_INVOICES_FIRST_DATA_ROW + index, column).value = value;
    }
  });
}

async function workbookWith(
  invoices: Row[],
  charges: Row[] = [CHARGE],
  lines: Row[] = [SHIPPING_LINE],
): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(
    (await buildMasInvoicesTemplate()) as unknown as Parameters<
      typeof workbook.xlsx.load
    >[0],
  );
  fill(workbook.getWorksheet(MAS_INVOICES_SHEET_NAME)!, invoices);
  fill(workbook.getWorksheet(MAS_INVOICE_CHARGES_SHEET_NAME)!, charges);
  fill(workbook.getWorksheet(MAS_INVOICE_SHIPPING_LINES_SHEET_NAME)!, lines);
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

describe('MAS invoices template', () => {
  it('builds a workbook the reader recognises, with the four sheets', async () => {
    const blank = await buildMasInvoicesTemplate();
    expect(await isMasInvoicesWorkbook(blank)).toBe(true);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(
      blank as unknown as Parameters<typeof workbook.xlsx.load>[0],
    );
    expect(workbook.worksheets.map((s) => s.name)).toEqual([
      'Invoices',
      'Charges',
      'Shipping Lines',
      'Line Billing Codes',
      'How to use',
    ]);
    expect(buildMasInvoicesGuide()).toContain('## Invoices columns');
  });

  it('reads a blank template as no invoices and no mappings', async () => {
    const parsed = await parseMasInvoicesWorkbook(
      await buildMasInvoicesTemplate(),
    );
    expect(parsed.rows).toEqual([]);
    expect(parsed.issues).toEqual([]);
    expect(parsed.overlay).toEqual({
      charges: {},
      shippingLines: {},
      lineBillingCodes: {},
    });
  });

  it('turns an invoice row into the AR Yard layout', async () => {
    const parsed = await parseMasInvoicesWorkbook(
      await workbookWith([INVOICE]),
    );
    expect(parsed.issues).toEqual([]);
    expect(parsed.rows).toHaveLength(1);
    expect(parsed.rows[0]).toMatchObject({
      source: 'Elmas Yard',
      'Document type': 'invoice',
      MovementType: 'Out',
      'Invoice No.': '25',
      'Crdt No.': '0',
      'Bill to Party': 'ANGEL YEAST EGYPT',
      'Tax No': '335093337',
      'Description of charges': 'Out',
      Amount: 2000,
      VAT: 280,
      TOTAL: 2280,
      Curr: 'EGP',
      'Shipping Line': 'CMA',
      'Container No': 'HAMU4342881',
      'Booking No.': '12716190',
      'Size/Type': '40DC',
      UniqueId: MAS_INVOICES_FIRST_DATA_ROW,
    });
    expect((parsed.rows[0].IssueDate as Date).toISOString()).toBe(
      '2026-11-12T00:00:00.000Z',
    );
    expect((parsed.rows[0]['Due Date'] as Date).toISOString()).toBe(
      '2026-11-12T00:00:00.000Z',
    );
  });

  it('marks gate in and out as the movement type', async () => {
    const parsed = await parseMasInvoicesWorkbook(
      await workbookWith(
        [{ ...INVOICE, Charge: 'In' }],
        [{ ...CHARGE, Charge: 'In' }],
      ),
    );
    expect(parsed.rows[0].MovementType).toBe('In');
  });

  it('reads a credit note as a credit row that names the invoice it reverses', async () => {
    const parsed = await parseMasInvoicesWorkbook(
      await workbookWith([
        {
          ...INVOICE,
          'Invoice No': '1',
          'Document Type': 'Credit note',
          'Original Invoice': '25',
        },
      ]),
    );
    expect(parsed.issues).toEqual([]);
    expect(parsed.rows[0]).toMatchObject({
      'Document type': 'credit',
      'Invoice No.': '25',
      'Crdt No.': '1',
      TOTAL: 2280,
    });
  });

  it('allows the same number as an invoice and as a credit note', async () => {
    const parsed = await parseMasInvoicesWorkbook(
      await workbookWith([
        INVOICE,
        {
          ...INVOICE,
          'Document Type': 'Credit note',
          'Original Invoice': '25',
        },
      ]),
    );
    expect(parsed.issues).toEqual([]);
    expect(parsed.rows).toHaveLength(2);
  });

  it('reports every problem with its sheet, row and column', async () => {
    const parsed = await parseMasInvoicesWorkbook(
      await workbookWith([
        INVOICE,
        { ...INVOICE }, // same invoice again
        { ...INVOICE, 'Invoice No': '26', Total: 2300 },
        { ...INVOICE, 'Invoice No': '27', VAT: -280, Total: 1720 },
        { ...INVOICE, 'Invoice No': '28', Date: 'tomorrow' },
        { ...INVOICE, 'Invoice No': '29', 'Customer Tax No': '' },
        { ...INVOICE, 'Invoice No': '30', 'Value (excl. VAT)': 2000.005 },
        { ...INVOICE, 'Invoice No': '31', 'Document Type': 'Refund' },
        { ...INVOICE, 'Invoice No': '32', Currency: 'EG' },
      ]),
    );
    expect(parsed.rows).toHaveLength(1);
    const found = parsed.issues.map(
      (i) => `${i.row} ${i.column}: ${i.message}`,
    );
    const row = (offset: number) => MAS_INVOICES_FIRST_DATA_ROW + offset;
    expect(found).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          `${row(1)} Invoice No: invoice 25 is already on row ${row(0)}`,
        ),
        expect.stringContaining(
          `${row(2)} Total: Value + VAT is 2280.00, but Total is 2300.00`,
        ),
        expect.stringContaining(`${row(3)} VAT: must not be negative`),
        expect.stringContaining(`${row(4)} Date: use a real date`),
        expect.stringContaining(
          `${row(5)} Customer Tax No: a value is required`,
        ),
        expect.stringContaining(
          `${row(6)} Value (excl. VAT): more than 2 decimals`,
        ),
        expect.stringContaining(
          `${row(7)} Document Type: use Invoice or Credit note`,
        ),
        expect.stringContaining(
          `${row(8)} Currency: use a 3-letter currency code`,
        ),
      ]),
    );
    expect(parsed.issues.every((i) => i.sheet === 'Invoices')).toBe(true);
  });

  it('refuses a formula in a cell that decides the accounting', async () => {
    const buffer = await workbookWith([INVOICE]);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(
      buffer as unknown as Parameters<typeof workbook.xlsx.load>[0],
    );
    const sheet = workbook.getWorksheet(MAS_INVOICES_SHEET_NAME)!;
    const column = headerColumns(sheet).get('Value (excl. VAT)')!;
    sheet.getCell(MAS_INVOICES_FIRST_DATA_ROW, column).value = {
      formula: '1000+1000',
      result: 2000,
    };
    const parsed = await parseMasInvoicesWorkbook(
      Buffer.from(await workbook.xlsx.writeBuffer()),
    );
    expect(parsed.issues).toEqual([
      expect.objectContaining({
        column: 'Value (excl. VAT)',
        message: 'this cell is a formula; enter the value itself',
      }),
    ]);
  });

  it('reads the finance sheets into the overlay, approved only when marked Yes', async () => {
    const parsed = await parseMasInvoicesWorkbook(
      await workbookWith(
        [INVOICE],
        [
          CHARGE,
          { Charge: 'Shifting', 'Revenue Account': '415103' },
          { ...CHARGE, Charge: 'Repair', 'Approved by Finance': 'No' },
        ],
      ),
    );
    expect(parsed.issues).toEqual([]);
    expect(parsed.overlay.charges.OUT).toEqual({
      item: 'Loading',
      revenueAccount: '415101',
      costCenter: '2401',
      billingCode: 'BC-OUT',
      verified: true,
    });
    expect(parsed.overlay.charges.SHIFTING).toEqual({
      item: '',
      revenueAccount: '415103',
      costCenter: '',
      billingCode: '',
      verified: false,
    });
    expect(parsed.overlay.charges.REPAIR.verified).toBe(false);
    expect(parsed.overlay.shippingLines.CMA).toEqual({
      group: 'CMA',
      billingClassification: 'Yard-CMA',
    });
  });

  it('refuses a charge or shipping line listed twice', async () => {
    const parsed = await parseMasInvoicesWorkbook(
      await workbookWith(
        [INVOICE],
        [CHARGE, CHARGE],
        [SHIPPING_LINE, SHIPPING_LINE],
      ),
    );
    expect(parsed.issues.map((i) => i.sheet).sort()).toEqual([
      'Charges',
      'Shipping Lines',
    ]);
  });

  it('feeds the resolver: a complete approved mapping resolves, an incomplete one names the gap', async () => {
    const parsed = await parseMasInvoicesWorkbook(
      await workbookWith(
        [INVOICE],
        [CHARGE, { Charge: 'Shifting', 'Revenue Account': '415103' }],
      ),
    );
    const config = applyMasArYardOverlay(
      emptyMasArYardConfig(),
      parsed.overlay,
    );
    const base = {
      source: 'Elmas Yard',
      isCredit: false,
      invoiceNumber: '25',
      creditNumber: '0',
      shippingLine: 'CMA',
      vat: 280,
    };
    const complete = resolveMasArYardRow({ ...base, charge: 'Out' }, config);
    expect(complete.item).toBe('Loading');
    expect(complete.account).toBe('415101');
    expect(complete.billingClassification).toBe('Yard-CMA');
    expect(complete.errors.map((e) => e.message)).not.toContainEqual(
      expect.stringContaining('charge'),
    );

    const partial = resolveMasArYardRow(
      { ...base, charge: 'Shifting' },
      config,
    );
    const messages = partial.errors.map((e) => e.message).join(' | ');
    expect(messages).toContain('has no revenue type');
    expect(messages).toContain('has no cost center');
    expect(messages).toContain('has no billing code');
    expect(messages).toContain('not been approved by finance');
  });

  it('refuses a workbook without the header row', async () => {
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet('Invoices').addRow(['nothing', 'useful']);
    workbook.addWorksheet('Charges').addRow(['nothing']);
    await expect(
      parseMasInvoicesWorkbook(Buffer.from(await workbook.xlsx.writeBuffer())),
    ).rejects.toThrow(/header row was not found/);
  });
});
