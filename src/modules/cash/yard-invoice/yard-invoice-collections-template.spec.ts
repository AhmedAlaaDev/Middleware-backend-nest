import ExcelJS from 'exceljs';

import {
  buildYardInvoiceCollectionsGuide,
  buildYardInvoiceCollectionsTemplate,
} from './yard-invoice-collections-template';
import { parseYardInvoiceTemplate } from './yard-invoice-template.parser';
import {
  YARD_INVOICE_TEMPLATE_HEADERS,
  YARD_INVOICE_TEMPLATE_SHEET,
} from './yard-invoice.constants';

async function load(buffer: Buffer): Promise<ExcelJS.Workbook> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(
    buffer as unknown as Parameters<typeof workbook.xlsx.load>[0],
  );
  return workbook;
}

describe('collections template', () => {
  it('has exactly the one sheet and the eight headers the upload parser requires', async () => {
    const workbook = await load(await buildYardInvoiceCollectionsTemplate());
    expect(workbook.worksheets.map((s) => s.name)).toEqual([
      YARD_INVOICE_TEMPLATE_SHEET,
    ]);
    const headers = YARD_INVOICE_TEMPLATE_HEADERS.map((_, i) => {
      const value = workbook.worksheets[0].getRow(1).getCell(i + 1).value;
      return typeof value === 'string' ? value : '';
    });
    expect(headers).toEqual([...YARD_INVOICE_TEMPLATE_HEADERS]);
  });

  it('parses as an empty upload: the formatted blank rows are not content', async () => {
    const parsed = await parseYardInvoiceTemplate(
      await buildYardInvoiceCollectionsTemplate(),
    );
    expect(parsed.rows).toEqual([]);
    expect(parsed.issues).toEqual([]);
    expect(parsed.contentRowCount).toBe(0);
  });

  it('accepts a filled row exactly as the guide describes it', async () => {
    const workbook = await load(await buildYardInvoiceCollectionsTemplate());
    const sheet = workbook.worksheets[0];
    const values: Array<string | number | Date> = [
      'MAS-000025',
      new Date(Date.UTC(2026, 10, 12)),
      'Cash',
      2280,
      'EGP',
      'Inv 25 HLBU2421370',
      'Elmas Safe',
      '000000025/YD',
    ];
    values.forEach((value, i) => {
      sheet.getCell(2, i + 1).value = value;
    });
    const parsed = await parseYardInvoiceTemplate(
      Buffer.from(await workbook.xlsx.writeBuffer()),
    );
    expect(parsed.issues).toEqual([]);
    expect(parsed.rows).toHaveLength(1);
    expect(parsed.rows[0]).toMatchObject({
      paymentSerial: 'MAS-000025',
      paymentDate: '2026-11-12',
      paymentType: 'Cash',
      currencyCode: 'EGP',
      safeBankAccount: 'Elmas Safe',
      invoiceNumber: '000000025/YD',
    });
  });

  it('gives a guide that names every column', () => {
    const guide = buildYardInvoiceCollectionsGuide();
    for (const header of YARD_INVOICE_TEMPLATE_HEADERS) {
      expect(guide).toContain(header);
    }
    expect(guide).toContain('000000025/YD');
  });
});
