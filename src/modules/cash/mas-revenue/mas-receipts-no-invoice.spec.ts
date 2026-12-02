import ExcelJS from 'exceljs';

import { buildMasReceiptsTemplate } from './mas-receipts-template';
import { MAS_RECEIPTS_SHEET_NAME } from './mas-receipts-template.constants';
import {
  normalizeMasReceipts,
  parseMasReceiptsWorkbook,
} from './mas-receipts-template.reader';

const FIRST_DATA_ROW = 5;

async function receiptsFile(rows: Array<Array<unknown>>): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(
    (await buildMasReceiptsTemplate()) as unknown as Parameters<
      typeof workbook.xlsx.load
    >[0],
  );
  const sheet = workbook.getWorksheet(MAS_RECEIPTS_SHEET_NAME)!;
  rows.forEach((values, index) => {
    const row = sheet.getRow(FIRST_DATA_ROW + index);
    values.forEach((value, column) => {
      row.getCell(column + 1).value = value as ExcelJS.CellValue;
    });
  });
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

/** One Book1-style receipt with no invoice number (column 2 is left empty). */
const receipt = (overrides: Partial<Record<number, unknown>> = {}) => {
  const values: Record<number, unknown> = {
    1: new Date('2026-10-28T00:00:00Z'),
    2: null,
    3: 'GIVAUDAN EGYPT',
    4: 'In',
    5: 'Port Said',
    6: 1600,
    7: 224,
    8: 1824,
    9: '20DC',
    10: 'SEKU1165565',
    11: 'HLCUIZ1260983630',
    12: 'Habag Lloyd',
    13: '100497772',
    ...overrides,
  };
  return Array.from({ length: 13 }, (_, index) => values[index + 1] ?? null);
};

describe('receipts without an invoice number', () => {
  it('accepts a receipt with no invoice number and keys it by its content', async () => {
    const parsed = await parseMasReceiptsWorkbook(
      await receiptsFile([receipt()]),
    );
    const result = normalizeMasReceipts(parsed);

    expect(result.issues).toEqual([]);
    expect(result.receipts).toHaveLength(1);
    expect(result.receipts[0].invoiceNumber).toMatch(/^NOINV-[0-9A-F]{12}$/);
    expect(result.receipts[0].journalLine?.text).toBe(
      `GIVAUDAN EGYPT - ${result.receipts[0].invoiceNumber}`,
    );
  });

  it('gives the same key to the same receipt and a different key to a different one', async () => {
    const parsed = await parseMasReceiptsWorkbook(
      await receiptsFile([receipt(), receipt({ 10: 'OTHERBOX1234' })]),
    );
    const result = normalizeMasReceipts(parsed);

    expect(result.issues).toEqual([]);
    expect(result.receipts[0].invoiceNumber).not.toBe(
      result.receipts[1].invoiceNumber,
    );
  });

  it('flags an identical receipt that appears twice in one file', async () => {
    const parsed = await parseMasReceiptsWorkbook(
      await receiptsFile([receipt(), receipt()]),
    );
    const result = normalizeMasReceipts(parsed);

    expect(result.receipts).toHaveLength(1);
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0].message).toMatch(/identical to row 5/);
  });

  it('still uses the invoice number when one is given', async () => {
    const parsed = await parseMasReceiptsWorkbook(
      await receiptsFile([receipt({ 2: '144' })]),
    );
    const result = normalizeMasReceipts(parsed);

    expect(result.issues).toEqual([]);
    expect(result.receipts[0].invoiceNumber).toBe('144');
  });
});
