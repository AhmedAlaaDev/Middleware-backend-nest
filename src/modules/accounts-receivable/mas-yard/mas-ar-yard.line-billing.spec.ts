import ExcelJS from 'exceljs';

import {
  applyMasArYardOverlay,
  MasArYardConfigError,
  masLineBillingKey,
  parseMasArYardConfig,
  type MasArYardConfig,
} from './mas-ar-yard.config';
import { resolveMasArYardRow } from './mas-ar-yard.resolver';
import {
  buildMasInvoicesTemplate,
  MAS_INVOICES_FIRST_DATA_ROW,
} from './mas-invoices-template';
import { MAS_LINE_BILLING_SHEET_NAME } from './mas-invoices-template.constants';
import { parseMasInvoicesWorkbook } from './mas-invoices-template.reader';

function baseConfig(charge: { billingCode: string }): MasArYardConfig {
  return parseMasArYardConfig({
    locationBySource: { 'Elmas Yard': '005' },
    dimensions: {
      activityName: '024',
      businessUnit: '002',
      salesMan: '3171',
      coordinatorMan: '3171',
      freightType: 'Payable',
      direction: 'Domestic',
    },
    charges: {
      Out: {
        item: 'CONTAINER SERVICE',
        revenueAccount: '415701',
        costCenter: '2401',
        billingCode: charge.billingCode,
        verified: true,
      },
    },
    shippingLines: {
      CMA: { group: 'CMA', billingClassification: 'Yard-CMA' },
      'Habag Lloyd': {
        group: 'Habag Lloyd',
        billingClassification: 'Yard-Habag Lloy',
      },
    },
    taxable: { salesTaxGroup: 'TAX', salesTaxItemGroup: 'Tax 14' },
    nonTaxable: {
      salesTaxGroup: 'NONTAXABLE',
      salesTaxItemGroup: 'NONTAXABLE',
    },
    postingProfile: 'Customer',
    termsOfPayment: 'Cash',
    creditNoteAccount: '417901',
    invoiceSuffix: 'YD',
    creditNoteSuffix: 'YD-CN',
  });
}

/** The Charges sheet may leave the code blank when every line has its own code. */
const CHARGE_WITHOUT_CODE = {
  item: 'CONTAINER SERVICE',
  revenueAccount: '415701',
  costCenter: '2401',
  billingCode: '',
  verified: true,
};

const row = (shippingLine: string) => ({
  source: 'Elmas Yard',
  isCredit: false,
  invoiceNumber: '25',
  creditNumber: '',
  shippingLine,
  charge: 'Out',
  vat: 280,
});

const billingErrors = (errors: Array<{ field: string; message: string }>) =>
  errors.filter((e) => e.message.includes('billing code'));

describe('line-specific billing codes', () => {
  it('uses the line code for Habag Lloyd and the charge code for CMA', () => {
    const config = applyMasArYardOverlay(
      baseConfig({ billingCode: 'YD-01005' }),
      {
        charges: {},
        shippingLines: {},
        lineBillingCodes: {
          [masLineBillingKey('Habag Lloyd', 'Out')]: '415701-HL',
        },
      },
    );

    const habag = resolveMasArYardRow(row('Habag Lloyd'), config);
    const cma = resolveMasArYardRow(row('CMA'), config);

    expect(habag.billingCode).toBe('415701-HL');
    expect(cma.billingCode).toBe('YD-01005');
    expect(billingErrors(habag.errors)).toEqual([]);
    expect(billingErrors(cma.errors)).toEqual([]);
  });

  it('accepts a charge with no code when every line has its own', () => {
    const config = applyMasArYardOverlay(
      baseConfig({ billingCode: 'YD-01005' }),
      {
        charges: { OUT: { ...CHARGE_WITHOUT_CODE } },
        shippingLines: {},
        lineBillingCodes: {
          [masLineBillingKey('CMA', 'Out')]: '415701',
          [masLineBillingKey('Habag Lloyd', 'Out')]: '415701-HL',
        },
      },
    );

    expect(
      billingErrors(resolveMasArYardRow(row('CMA'), config).errors),
    ).toEqual([]);
    expect(
      billingErrors(resolveMasArYardRow(row('Habag Lloyd'), config).errors),
    ).toEqual([]);
  });

  it('still reports a missing billing code for a line without its own code', () => {
    const config = applyMasArYardOverlay(
      baseConfig({ billingCode: 'YD-01005' }),
      {
        charges: { OUT: { ...CHARGE_WITHOUT_CODE } },
        shippingLines: {},
      },
    );

    const errors = billingErrors(
      resolveMasArYardRow(row('Habag Lloyd'), config).errors,
    );

    expect(errors.map((e) => e.message)).toEqual([
      'MAS charge "Out" has no billing code',
    ]);
  });

  it('rejects a config key that is not "<shipping line>|<charge>"', () => {
    expect(() =>
      parseMasArYardConfig({
        lineBillingCodes: { 'Habag Lloyd': '415701-HL' },
      }),
    ).toThrow(MasArYardConfigError);
  });

  it('reads the Line Billing Codes sheet into the overlay', async () => {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(
      (await buildMasInvoicesTemplate()) as unknown as Parameters<
        typeof workbook.xlsx.load
      >[0],
    );
    const sheet = workbook.getWorksheet(MAS_LINE_BILLING_SHEET_NAME)!;
    sheet.getCell(MAS_INVOICES_FIRST_DATA_ROW, 1).value = 'Habag Lloyd';
    sheet.getCell(MAS_INVOICES_FIRST_DATA_ROW, 2).value = 'In';
    sheet.getCell(MAS_INVOICES_FIRST_DATA_ROW, 3).value = '415701-HL';

    const parsed = await parseMasInvoicesWorkbook(
      Buffer.from(await workbook.xlsx.writeBuffer()),
    );

    expect(parsed.issues).toEqual([]);
    expect(parsed.overlay.lineBillingCodes).toEqual({
      [masLineBillingKey('Habag Lloyd', 'In')]: '415701-HL',
    });
  });

  it('reports a line-code row with a missing part, and a duplicate', async () => {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(
      (await buildMasInvoicesTemplate()) as unknown as Parameters<
        typeof workbook.xlsx.load
      >[0],
    );
    const sheet = workbook.getWorksheet(MAS_LINE_BILLING_SHEET_NAME)!;
    sheet.getCell(MAS_INVOICES_FIRST_DATA_ROW, 1).value = 'Habag Lloyd';
    sheet.getCell(MAS_INVOICES_FIRST_DATA_ROW, 2).value = 'Out';
    sheet.getCell(MAS_INVOICES_FIRST_DATA_ROW + 1, 1).value = 'Habag Lloyd';
    sheet.getCell(MAS_INVOICES_FIRST_DATA_ROW + 1, 2).value = 'Out';
    sheet.getCell(MAS_INVOICES_FIRST_DATA_ROW + 1, 3).value = '415701-HL';
    sheet.getCell(MAS_INVOICES_FIRST_DATA_ROW + 2, 1).value = 'CMA';

    const parsed = await parseMasInvoicesWorkbook(
      Buffer.from(await workbook.xlsx.writeBuffer()),
    );

    expect(parsed.issues.map((i) => i.sheet)).toEqual([
      MAS_LINE_BILLING_SHEET_NAME,
      MAS_LINE_BILLING_SHEET_NAME,
    ]);
    expect(parsed.overlay.lineBillingCodes).toEqual({
      [masLineBillingKey('Habag Lloyd', 'Out')]: '415701-HL',
    });
  });
});
