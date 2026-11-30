import {
  emptyMasArYardConfig,
  parseMasArYardConfig,
  type MasArYardConfig,
} from './mas-ar-yard.config';
import {
  buildMasFreeTextNumber,
  resolveMasArYardRow,
  type MasArYardRowInput,
} from './mas-ar-yard.resolver';

const OPEN_CONFIG: MasArYardConfig = parseMasArYardConfig({
  locationBySource: { 'Elmas Yard': '005' },
  dimensions: {
    activityName: '024',
    businessUnit: '002',
    salesMan: 'S1',
    coordinatorMan: 'C1',
    freightType: 'Payable',
    direction: 'Domestic',
  },
  charges: {
    In: {
      item: 'Lift on',
      revenueAccount: '415701',
      costCenter: '2401',
      billingCode: 'BC-IN',
      verified: true,
    },
  },
  shippingLines: {
    CMA: { group: 'CMA', billingClassification: 'Yard-CMA' },
  },
  taxable: { salesTaxGroup: 'TAX', salesTaxItemGroup: 'Tax 14' },
  nonTaxable: { salesTaxGroup: 'NONTAXABLE', salesTaxItemGroup: 'NONTAXABLE' },
  postingProfile: 'Customer',
  termsOfPayment: 'Cash',
  creditNoteAccount: '417901',
  invoiceSuffix: 'YD',
  creditNoteSuffix: 'YD-CN',
});

const ROW: MasArYardRowInput = {
  source: 'Elmas Yard',
  isCredit: false,
  invoiceNumber: '25',
  creditNumber: '',
  shippingLine: 'CMA',
  charge: 'In',
  vat: 280,
};

describe('buildMasFreeTextNumber', () => {
  it('pads to nine digits and appends the suffix', () => {
    expect(buildMasFreeTextNumber('25', 'YD')).toBe('000000025/YD');
  });

  it('uses the last dash-separated token and the last nine digits', () => {
    expect(buildMasFreeTextNumber('INV-0012', 'YD')).toBe('000000012/YD');
    expect(buildMasFreeTextNumber('1234567890123', 'YD')).toBe('567890123/YD');
  });

  it('ignores text after a slash and returns null without digits', () => {
    expect(buildMasFreeTextNumber('36745/YD', 'YD')).toBe('000036745/YD');
    expect(buildMasFreeTextNumber('abc', 'YD')).toBeNull();
    expect(buildMasFreeTextNumber('', 'YD')).toBeNull();
  });
});

describe('resolveMasArYardRow', () => {
  it('blocks every row while the configuration is closed, naming each missing item', () => {
    const result = resolveMasArYardRow(ROW, emptyMasArYardConfig());
    const fields = result.errors.map((error) => error.field);
    expect(fields).toEqual(
      expect.arrayContaining([
        'Location',
        'ShippingLine',
        'DescriptionOfCharges',
        'SalesTaxGroup',
        'PostingProfile',
        'Activity',
        'BusinessUnit',
        'SalesMan',
        'CoordinatorMan',
        'FreightType',
        'Direction',
        'FreeTextNumber',
      ]),
    );
    expect(result.freeTextNumber).toBe('');
    expect(result.account).toBe('');
  });

  it('resolves a configured invoice row without errors', () => {
    const result = resolveMasArYardRow(ROW, OPEN_CONFIG);
    expect(result.errors).toEqual([]);
    expect(result).toMatchObject({
      freeTextNumber: '000000025/YD',
      location: '005',
      shippingLineGroup: 'CMA',
      billingClassification: 'Yard-CMA',
      item: 'Lift on',
      account: '415701',
      costCenter: '2401',
      billingCode: 'BC-IN',
      salesTaxGroup: 'TAX',
      salesTaxItemGroup: 'Tax 14',
      postingProfile: 'Customer',
      termsOfPayment: 'Cash',
    });
  });

  it('matches source values regardless of case and spacing', () => {
    const result = resolveMasArYardRow(
      { ...ROW, source: ' ELMAS   yard', shippingLine: 'cma ', charge: ' in' },
      OPEN_CONFIG,
    );
    expect(result.errors).toEqual([]);
  });

  it('selects the non-taxable setting when the row has no VAT', () => {
    const result = resolveMasArYardRow({ ...ROW, vat: 0 }, OPEN_CONFIG);
    expect(result.errors).toEqual([]);
    expect(result.salesTaxGroup).toBe('NONTAXABLE');
  });

  it('reports a charge or shipping line that is not mapped', () => {
    const result = resolveMasArYardRow(
      { ...ROW, charge: 'Out', shippingLine: 'Hapag Lloyd' },
      OPEN_CONFIG,
    );
    expect(result.errors.map((e) => e.field).sort()).toEqual(
      ['DescriptionOfCharges', 'ShippingLine'].sort(),
    );
    expect(
      result.errors.find((e) => e.field === 'ShippingLine')?.message,
    ).toMatch(/Hapag Lloyd/);
  });

  it('blocks a charge mapping that has not been verified', () => {
    const unverified = parseMasArYardConfig({
      ...JSON.parse(JSON.stringify(OPEN_CONFIG)),
      charges: {
        In: {
          item: 'Lift on',
          revenueAccount: '415701',
          costCenter: '2401',
          billingCode: 'BC-IN',
        },
      },
    });
    const result = resolveMasArYardRow(ROW, unverified);
    expect(result.errors).toEqual([
      expect.objectContaining({
        field: 'DescriptionOfCharges',
        message: expect.stringContaining('not been approved by finance'),
      }),
    ]);
  });

  it('posts a credit row to the credit note account with the credit number', () => {
    const result = resolveMasArYardRow(
      { ...ROW, isCredit: true, creditNumber: '3', invoiceNumber: '258' },
      OPEN_CONFIG,
    );
    expect(result.errors).toEqual([]);
    expect(result.account).toBe('417901');
    expect(result.freeTextNumber).toBe('000000003/YD-CN');
  });

  it('blocks a credit row while no credit note account is configured', () => {
    const config = parseMasArYardConfig({
      ...JSON.parse(JSON.stringify(OPEN_CONFIG)),
      creditNoteAccount: null,
    });
    const result = resolveMasArYardRow(
      { ...ROW, isCredit: true, creditNumber: '3' },
      config,
    );
    expect(result.errors.map((e) => e.field)).toContain(
      'LedgerDimensionDisplayValue',
    );
  });

  it('reports a missing invoice number', () => {
    const result = resolveMasArYardRow(
      { ...ROW, invoiceNumber: '' },
      OPEN_CONFIG,
    );
    expect(result.errors).toEqual([
      { field: 'FreeTextNumber', message: 'No invoice number found' },
    ]);
  });
});
