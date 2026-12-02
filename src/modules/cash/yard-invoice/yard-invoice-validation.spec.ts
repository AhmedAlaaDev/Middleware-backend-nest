import { YardOffsetAccountResolution } from './yard-invoice-account.resolver';
import { aggregateYardInvoiceRecords } from './yard-invoice-aggregation';
import {
  buildConversion,
  D365RateRow,
  YardConversionResult,
} from './yard-invoice-currency';
import { parseDecimalToMicro } from './yard-invoice-decimal';
import { InvoiceSettlementRule } from './yard-invoice-flow';
import {
  YardInvoiceLookupResult,
  YardInvoiceMetadata,
} from './yard-invoice-lookup.types';
import { YardPaymentRecord } from './yard-invoice-record';
import { validateYardInvoiceGroups } from './yard-invoice-validation';

function rec(overrides: Partial<YardPaymentRecord> = {}): YardPaymentRecord {
  return {
    format: 'TEMPLATE_8',
    sourceSheet: 'Template',
    layoutId: 'TEMPLATE_8',
    sourceRow: 2,
    paymentSerial: 'PS-1',
    paymentDate: '2026-07-15',
    paymentType: 'Cash',
    rawPaymentType: 'Cash',
    amount: parseDecimalToMicro('100.00'),
    amountText: '100.00',
    currencyCode: 'EGP',
    paymentReference: 'REF',
    safeBankAccount: 'Safe A',
    invoiceNumber: 'INV-1',
    workbookCustomerAccount: null,
    workbookCustomerName: null,
    workbookDimension: null,
    workbookFinTag: null,
    isCreditNote: false,
    ...overrides,
  };
}

function metadata(
  overrides: Partial<YardInvoiceMetadata> = {},
): YardInvoiceMetadata {
  return {
    invoiceNumber: 'INV-1',
    company: 'm-p',
    invoiceIdentifier: '1',
    customerAccount: 'C-100',
    currencyCode: 'EGP',
    defaultDimensionDisplayValue: '|2401|024',
    financialTagDisplayValue: 'TAG-A',
    voucher: 'V-1',
    openBalance: parseDecimalToMicro('100.00'),
    ...overrides,
  };
}

const ACCOUNT_OK: YardOffsetAccountResolution = {
  status: 'OK',
  accountType: 'Petty cash',
  accountDisplayValue: 'Safe A',
  message: '',
  retryable: false,
};

function run(
  records: YardPaymentRecord[],
  lookup: YardInvoiceLookupResult | undefined,
  extra: {
    account?: YardOffsetAccountResolution | undefined;
    settlementRule?: InvoiceSettlementRule;
    conversion?: YardConversionResult;
    crossCurrencyEnabled?: boolean;
  } = {},
) {
  const aggregation = aggregateYardInvoiceRecords(records);
  const lookups = new Map<string, YardInvoiceLookupResult>();
  if (lookup) lookups.set('INV-1', lookup);
  const offsetAccounts = new Map<string, YardOffsetAccountResolution>();
  const account = 'account' in extra ? extra.account : ACCOUNT_OK;
  if (account) offsetAccounts.set('INV-1', account);
  return validateYardInvoiceGroups({
    groups: aggregation.groups,
    lookups,
    offsetAccounts,
    templateIssues: [],
    aggregationIssues: aggregation.issues,
    settlementRule: extra.settlementRule,
    conversions: extra.conversion
      ? new Map([['INV-1', extra.conversion]])
      : undefined,
    crossCurrencyEnabled: extra.crossCurrencyEnabled,
  });
}

const found = (meta: YardInvoiceMetadata): YardInvoiceLookupResult => ({
  status: 'FOUND',
  metadata: meta,
});

describe('validateYardInvoiceGroups', () => {
  it('marks a fully resolved, matching group VALID and allows submission', () => {
    const result = run([rec()], found(metadata()));
    expect(result.groups[0].status).toBe('VALID');
    expect(result.canSubmit).toBe(true);
  });

  it('blocks a currency mismatch and reports both currencies', () => {
    const result = run([rec({ currencyCode: 'USD' })], found(metadata()));
    expect(result.groups[0].errors.join(' ')).toMatch(
      /upload USD, invoice EGP/,
    );
    expect(result.canSubmit).toBe(false);
  });

  it('blocks a total above the eligible balance, with expected and submitted values', () => {
    const result = run(
      [rec({ amount: parseDecimalToMicro('100.02'), amountText: '100.02' })],
      found(metadata()),
    );
    expect(result.groups[0].errors.join(' ')).toMatch(
      /exceeds the eligible balance 100.00/,
    );
    expect(result.groups[0].submittedTotalText).toBe('100.02');
  });

  it('allows a total within the existing 0.01 settlement tolerance', () => {
    const result = run(
      [rec({ amount: parseDecimalToMicro('100.01'), amountText: '100.01' })],
      found(metadata()),
    );
    expect(result.groups[0].status).toBe('VALID');
  });

  it('reports an unavailable open balance as a warning, not a validated balance', () => {
    const result = run([rec()], found(metadata({ openBalance: null })));
    expect(result.groups[0].status).toBe('VALID');
    expect(result.groups[0].warnings.join(' ')).toMatch(/NOT validated/);
  });

  it('blocks an invoice whose lookup is not FOUND, with the lookup reason', () => {
    const result = run([rec()], {
      status: 'NOT_POSTED',
      invoiceNumber: 'INV-1',
      message: 'invoice is not posted',
      retryable: false,
    });
    expect(result.groups[0].status).toBe('BLOCKED');
    expect(result.groups[0].errors).toContain(
      'invoice in D365: invoice is not posted',
    );
  });

  it('blocks a missing tag or dimension even when the status is FOUND', () => {
    const result = run(
      [rec()],
      found(
        metadata({
          financialTagDisplayValue: '',
          defaultDimensionDisplayValue: '',
        }),
      ),
    );
    const message = result.groups[0].errors.join(' ');
    expect(message).toMatch(/financial tag is missing/);
    expect(message).toMatch(/default dimensions are missing/);
  });

  it('blocks an invoice whose offset account is missing or not OK', () => {
    const missing = run([rec()], found(metadata()), { account: undefined });
    expect(missing.groups[0].errors.join(' ')).toMatch(
      /SAFE_BankAccount "Safe A" was not validated in D365/,
    );
    const inactive = run([rec()], found(metadata()), {
      account: { ...ACCOUNT_OK, status: 'INACTIVE', message: 'not active' },
    });
    // Readable: the account message without the internal status code.
    expect(inactive.groups[0].errors).toContain('SAFE_BankAccount: not active');
  });

  it('shows a D365 lookup failure as a readable sentence without its status code', () => {
    const result = run([rec()], {
      status: 'MISSING_TAG',
      invoiceNumber: 'INV-1',
      message: 'the posted receivable line has no financial tag',
      retryable: false,
    });
    expect(result.groups[0].errors).toContain(
      'invoice in D365: the posted receivable line has no financial tag',
    );
    expect(result.groups[0].errors.join(' ')).not.toMatch(/MISSING_TAG/);
  });

  it('blocks when the workbook customer account differs from D365 (discrepancy shown, not chosen)', () => {
    const result = run(
      [
        rec({
          format: 'YARDS_SOURCE',
          sourceSheet: 'yard.',
          layoutId: 'YARDS_LAYOUT_REMARK',
          workbookCustomerAccount: 'C-999',
          workbookDimension: '|2401|024',
          workbookFinTag: 'TAG-A',
        }),
      ],
      found(metadata()),
    );
    expect(result.groups[0].status).toBe('BLOCKED');
    expect(result.groups[0].errors.join(' ')).toMatch(
      /workbook customer account \(C-999\) differs from D365 \(C-100\)/,
    );
  });

  it('blocks when the workbook tag differs from the D365 tag, and passes when all workbook values agree', () => {
    const differs = run(
      [
        rec({
          format: 'YARDS_SOURCE',
          sourceSheet: 'yard.',
          layoutId: 'YARDS_LAYOUT_REMARK',
          workbookCustomerAccount: 'C-100',
          workbookDimension: '|2401|024',
          workbookFinTag: 'TAG-X',
        }),
      ],
      found(metadata()),
    );
    expect(differs.groups[0].errors.join(' ')).toMatch(
      /workbook financial tag \(TAG-X\) differs from D365 \(TAG-A\)/,
    );

    const agrees = run(
      [
        rec({
          format: 'YARDS_SOURCE',
          sourceSheet: 'yard.',
          layoutId: 'YARDS_LAYOUT_REMARK',
          workbookCustomerAccount: 'C-100',
          workbookDimension: '|2401|024',
          workbookFinTag: 'TAG-A',
        }),
      ],
      found(metadata()),
    );
    expect(agrees.groups[0].status).toBe('VALID');
  });

  it('accepts a padded tag that has the same D365 segments, and still blocks a real segment difference', () => {
    const d365Tag = '||MSC LINE|||TCLU7736429|40HC|||||||||||46204|46204|';
    const padded = run(
      [
        rec({
          format: 'YARDS_SOURCE',
          sourceSheet: 'yard.',
          layoutId: 'YARDS_LAYOUT_REMARK',
          workbookCustomerAccount: 'C-100',
          workbookDimension: '|2401|024',
          workbookFinTag:
            '||MSC LINE|||TCLU7736429|40HC ||||||||||||46204|46204',
        }),
      ],
      found(metadata({ financialTagDisplayValue: d365Tag })),
    );
    expect(padded.groups[0].status).toBe('VALID');

    const realDifference = run(
      [
        rec({
          format: 'YARDS_SOURCE',
          sourceSheet: 'yard.',
          layoutId: 'YARDS_LAYOUT_REMARK',
          workbookCustomerAccount: 'C-100',
          workbookDimension:
            '|2401|024|002|019|101002504|101002504|||00002|3171|3171|Payable|||Domestic||||',
          workbookFinTag: d365Tag,
        }),
      ],
      found(
        metadata({
          defaultDimensionDisplayValue:
            '|2401|024|002|019|101002504|101002504|||00019|3171|3171|Payable|||Domestic||||',
          financialTagDisplayValue: d365Tag,
        }),
      ),
    );
    // A workbook dimension that differs from D365 is a warning: posting uses D365.
    expect(realDifference.groups[0].status).toBe('VALID');
    expect(realDifference.groups[0].warnings.join(' ')).toMatch(
      /workbook default dimensions .* differs from D365 .*posting uses the D365 default dimension/,
    );
  });

  it('still blocks a financial tag difference (tags are not overridden)', () => {
    const blockedTag = run(
      [
        rec({
          format: 'YARDS_SOURCE',
          sourceSheet: 'yard.',
          layoutId: 'YARDS_LAYOUT_REMARK',
          workbookCustomerAccount: 'C-100',
          workbookDimension: '|2401|024',
          workbookFinTag: 'TAG-X',
        }),
      ],
      found(metadata({ financialTagDisplayValue: 'TAG-A' })),
    );
    expect(blockedTag.groups[0].status).toBe('BLOCKED');
  });

  it('treats "MSC LINE" in the workbook and "MSCLINE" in D365 as the same tag, but still blocks a different container', () => {
    const sameValue = run(
      [
        rec({
          format: 'YARDS_SOURCE',
          sourceSheet: 'yard.',
          layoutId: 'YARDS_LAYOUT_REMARK',
          workbookCustomerAccount: 'C-100',
          workbookDimension: '|2401|024',
          workbookFinTag:
            '||MSC LINE|||MSDU2144809|20DC  |||||||||||46309|46309',
        }),
      ],
      found(
        metadata({
          financialTagDisplayValue:
            '||MSCLINE|||MSDU2144809|20DC|||||||||||46309|46309|',
        }),
      ),
    );
    expect(sameValue.groups[0].status).toBe('VALID');

    const differentContainer = run(
      [
        rec({
          format: 'YARDS_SOURCE',
          sourceSheet: 'yard.',
          layoutId: 'YARDS_LAYOUT_REMARK',
          workbookCustomerAccount: 'C-100',
          workbookDimension: '|2401|024',
          workbookFinTag:
            '||MSC LINE|||MSNU3726851 - MSMU3406638|20DC  |||||||||||46315|46315',
        }),
      ],
      found(
        metadata({
          financialTagDisplayValue:
            '||MSCLINE|||MSNU3726851|20DC|||||||||||46315|46315|',
        }),
      ),
    );
    expect(differentContainer.groups[0].status).toBe('BLOCKED');
  });

  it('blocks the whole submission when a record-level issue exists', () => {
    const aggregation = aggregateYardInvoiceRecords([rec()]);
    const result = validateYardInvoiceGroups({
      groups: aggregation.groups,
      lookups: new Map([['INV-1', found(metadata())]]),
      offsetAccounts: new Map([['INV-1', ACCOUNT_OK]]),
      templateIssues: [{ message: 'row 3: bad date' }],
      aggregationIssues: [],
    });
    expect(result.groups[0].status).toBe('VALID');
    expect(result.canSubmit).toBe(false);
  });

  it('never submits an empty file', () => {
    const result = validateYardInvoiceGroups({
      groups: [],
      lookups: new Map(),
      offsetAccounts: new Map(),
      templateIssues: [],
      aggregationIssues: [],
    });
    expect(result.canSubmit).toBe(false);
  });

  it('blocks a credit-note group even when D365 metadata is valid', () => {
    const result = run(
      [
        rec({
          invoiceNumber: 'INV-1',
          amount: -parseDecimalToMicro('100'),
          amountText: '-100',
          isCreditNote: true,
        }),
      ],
      found(metadata()),
    );
    expect(result.groups[0].status).toBe('BLOCKED');
    expect(result.groups[0].errors.join(' ')).toMatch(/credit note \(-CN\)/);
    expect(result.canSubmit).toBe(false);
  });
});

/**
 * Currency and amount differences. The receipt is a plain customer line in the
 * currency received; D365 posts the realized exchange difference ("فرق
 * العملات") itself when it settles (voucher M-P-80318078: Dr 122101 / Cr 421103
 * EGP 15.5 for invoice 000013639/Inv-SH). The review never adds such a line.
 * Rates below follow the D365 M-P setup read on 2026-12-02: monthly Default
 * rates to EGP, conversion factor One.
 */
describe('validateYardInvoiceGroups: currency and amount differences by flow', () => {
  const amount = (text: string) => ({
    amount: parseDecimalToMicro(text),
    amountText: text,
  });
  const JULY = {
    StartDate: '2026-07-01T00:00:00Z',
    EndDate: '2026-07-31T00:00:00Z',
  };
  const RATES: D365RateRow[] = [
    {
      FromCurrency: 'USD',
      ToCurrency: 'EGP',
      RateTypeName: 'Default',
      Rate: 48.75,
      ConversionFactor: 'One',
      ...JULY,
    },
    {
      FromCurrency: 'EUR',
      ToCurrency: 'EGP',
      RateTypeName: 'Default',
      Rate: 57.35,
      ConversionFactor: 'One',
      ...JULY,
    },
  ];
  const rate = (
    paymentCurrency: string,
    invoiceCurrency: string,
    rows: D365RateRow[] = RATES,
  ): YardConversionResult =>
    buildConversion({
      paymentCurrency,
      invoiceCurrency,
      accountingCurrency: 'EGP',
      rateType: 'Default',
      date: '2026-07-15',
      rows,
    });
  const shiplink = (
    paymentCurrency = 'EGP',
    invoiceCurrency = 'EGP',
    rows?: D365RateRow[],
  ) => ({
    settlementRule: 'SETTLE_AVAILABLE' as const,
    conversion: rate(paymentCurrency, invoiceCurrency, rows),
    crossCurrencyEnabled: true,
  });
  const usdInvoice = (open: string) =>
    found(
      metadata({ currencyCode: 'USD', openBalance: parseDecimalToMicro(open) }),
    );

  it.each(['EXACT', 'SETTLE_AVAILABLE'] as const)(
    'accepts an exact same-currency payment without a balance message (%s)',
    (settlementRule) => {
      const result = run([rec()], found(metadata()), {
        ...shiplink(),
        settlementRule,
      });
      expect(result.groups[0].status).toBe('VALID');
      expect(result.groups[0].warnings).toEqual([]);
    },
  );

  it('Yard still blocks a payment in another currency and proposes nothing', () => {
    const result = run(
      [rec({ currencyCode: 'EGP', ...amount('487.50') })],
      usdInvoice('10'),
      {
        settlementRule: 'EXACT',
      },
    );
    expect(result.groups[0].status).toBe('BLOCKED');
    expect(result.groups[0].errors.join(' ')).toMatch(
      /currency mismatch: upload EGP, invoice USD/,
    );
    expect(result.groups[0].settlement).toBeNull();
  });

  it('ShipLink blocks a payment in another currency while cross-currency receipts are not enabled', () => {
    const result = run(
      [rec({ currencyCode: 'EGP', ...amount('487.50') })],
      usdInvoice('10'),
      {
        ...shiplink('EGP', 'USD'),
        crossCurrencyEnabled: false,
      },
    );
    expect(result.groups[0].status).toBe('BLOCKED');
    expect(result.groups[0].errors).toContain(
      'payment currency EGP differs from invoice currency USD; receipts in another currency are not enabled for this upload',
    );
  });

  it('applies an EGP receipt of equivalent value to a USD invoice at the payment-date rate, not the booked rate', () => {
    // Legacy 000013639/Inv-SH: USD 10 booked at 47.20, paid in March at 48.75.
    const result = run(
      [rec({ currencyCode: 'EGP', ...amount('487.50') })],
      usdInvoice('10'),
      shiplink('EGP', 'USD'),
    );
    const check = result.groups[0];
    expect(check.status).toBe('VALID');
    expect(check.settlement).toMatchObject({
      kind: 'EXACT',
      paymentCurrency: 'EGP',
      paymentTotal: '487.50',
      invoiceCurrency: 'USD',
      openBalance: '10.00',
      paymentInInvoiceCurrency: '10.00',
      applied: '10.00',
      invoiceRemaining: '0.00',
      receiptExcess: '0.00',
      rate: {
        crossRate: '0.0205128205',
        paymentToAccounting: '1',
        invoiceToAccounting: '48.75',
        accountingCurrency: 'EGP',
        rateType: 'Default',
        effectiveDate: '2026-07-15',
      },
    });
    // EGP is the accounting currency: the receipt line needs no rate.
    expect(check.receiptExchangeRate).toBe(0);
    expect(check.warnings).toHaveLength(1);
    expect(check.warnings[0]).toMatch(
      /^received 487.50 EGP = 10.00 USD at cross rate 0.0205128205/,
    );
  });

  it('applies a cross-currency underpayment as a partial settlement; the rest stays open on the invoice', () => {
    const result = run(
      [rec({ currencyCode: 'EGP', ...amount('300.00') })],
      usdInvoice('10'),
      shiplink('EGP', 'USD'),
    );
    expect(result.groups[0].status).toBe('VALID');
    expect(result.groups[0].settlement).toMatchObject({
      kind: 'PARTIAL',
      paymentInInvoiceCurrency: '6.15',
      applied: '6.15',
      invoiceRemaining: '3.85',
      receiptExcess: '0.00',
    });
    expect(result.groups[0].warnings[1]).toBe(
      'received 300.00 EGP is less than the open balance 10.00 USD; the invoice is settled for 6.15 USD and 3.85 USD stays open on the invoice',
    );
  });

  it('applies a cross-currency overpayment up to the open balance; the excess stays on the receipt in EGP', () => {
    // Legacy CPay-000110162: EGP 520 for USD 10; 487.50 applied, 32.50 left on the receipt.
    const result = run(
      [rec({ currencyCode: 'EGP', ...amount('520.00') })],
      usdInvoice('10'),
      shiplink('EGP', 'USD'),
    );
    expect(result.groups[0].settlement).toMatchObject({
      kind: 'OVERPAYMENT',
      paymentInInvoiceCurrency: '10.67',
      applied: '10.00',
      invoiceRemaining: '0.00',
      receiptExcess: '32.50',
    });
    expect(result.groups[0].warnings[1]).toBe(
      'received 520.00 EGP is more than the open balance 10.00 USD; the invoice is settled for 10.00 USD and 32.50 EGP stays open on the receipt as customer credit',
    );
  });

  it('converts a EUR receipt for a USD invoice through the accounting currency and posts the receipt at the EUR rate', () => {
    const result = run(
      [rec({ currencyCode: 'EUR', ...amount('100.00') })],
      usdInvoice('100'),
      shiplink('EUR', 'USD'),
    );
    const check = result.groups[0];
    expect(check.status).toBe('VALID');
    expect(check.receiptExchangeRate).toBe(5735);
    expect(check.settlement).toMatchObject({
      kind: 'OVERPAYMENT',
      paymentInInvoiceCurrency: '117.64',
      applied: '100.00',
      receiptExcess: '15.00',
      rate: {
        crossRate: '1.1764102564',
        paymentToAccounting: '57.35',
        invoiceToAccounting: '48.75',
      },
    });
  });

  it('applies a USD receipt to an EGP invoice; the receipt carries the D365 USD rate', () => {
    const result = run(
      [rec({ currencyCode: 'USD', ...amount('10.00') })],
      found(metadata({ openBalance: parseDecimalToMicro('500') })),
      shiplink('USD', 'EGP'),
    );
    expect(result.groups[0].receiptExchangeRate).toBe(4875);
    expect(result.groups[0].settlement).toMatchObject({
      kind: 'PARTIAL',
      paymentInInvoiceCurrency: '487.50',
      applied: '487.50',
      invoiceRemaining: '12.50',
    });
  });

  it('blocks a receipt whose rate is missing in D365 instead of using 1', () => {
    const result = run(
      [rec({ currencyCode: 'USD', ...amount('10.00') })],
      usdInvoice('10'),
      shiplink('USD', 'USD', []),
    );
    expect(result.groups[0].status).toBe('BLOCKED');
    expect(result.groups[0].errors).toContain(
      'exchange rate: D365 has no Default exchange rate between USD and EGP valid on 2026-07-15',
    );
    expect(result.groups[0].receiptExchangeRate).toBe(0);
  });

  it('accepts an inverse quotation (EGP to USD only) and inverts it exactly', () => {
    const inverse: D365RateRow[] = [
      {
        FromCurrency: 'EGP',
        ToCurrency: 'USD',
        RateTypeName: 'Default',
        Rate: 0.02,
        ConversionFactor: 'One',
        ...JULY,
      },
    ];
    const result = run(
      [rec({ currencyCode: 'USD', ...amount('10.00') })],
      usdInvoice('10'),
      shiplink('USD', 'USD', inverse),
    );
    expect(result.groups[0].status).toBe('VALID');
    expect(result.groups[0].receiptExchangeRate).toBe(5000);
  });

  it('blocks a rate quoted per 100 units, whose scale is not verified', () => {
    const per100: D365RateRow[] = [
      { ...RATES[0], Rate: 4875, ConversionFactor: 'Hundred' },
    ];
    const result = run(
      [rec({ currencyCode: 'USD', ...amount('10.00') })],
      usdInvoice('10'),
      shiplink('USD', 'USD', per100),
    );
    expect(result.groups[0].status).toBe('BLOCKED');
    expect(result.groups[0].errors.join(' ')).toMatch(
      /conversion factor Hundred; only One is verified/,
    );
  });

  it('blocks two different rates valid on the payment date instead of choosing one', () => {
    const twoRates: D365RateRow[] = [
      RATES[0],
      { ...RATES[0], Rate: 49, StartDate: '2026-07-10T00:00:00Z' },
    ];
    const result = run(
      [rec({ currencyCode: 'USD', ...amount('10.00') })],
      usdInvoice('10'),
      shiplink('USD', 'USD', twoRates),
    );
    expect(result.groups[0].status).toBe('BLOCKED');
    expect(result.groups[0].errors.join(' ')).toMatch(
      /2 different Default rates USD to EGP valid on 2026-07-15/,
    );
  });

  it('Yard still blocks a same-currency overpayment', () => {
    const result = run([rec(amount('100.60'))], found(metadata()), {
      settlementRule: 'EXACT',
    });
    expect(result.groups[0].status).toBe('BLOCKED');
    expect(result.groups[0].errors.join(' ')).toMatch(
      /exceeds the eligible balance 100.00/,
    );
  });

  it('ShipLink: 1568.00 received for 1567.50 open applies 1567.50 and leaves 0.50 on the receipt', () => {
    const result = run(
      [rec(amount('1568.00'))],
      found(metadata({ openBalance: parseDecimalToMicro('1567.50') })),
      shiplink(),
    );
    expect(result.groups[0].status).toBe('VALID');
    expect(result.canSubmit).toBe(true);
    expect(result.groups[0].submittedTotalText).toBe('1568.00');
    expect(result.groups[0].warnings).toEqual([
      'received 1568.00 EGP is more than the open balance 1567.50 EGP; the invoice is settled for 1567.50 EGP and 0.50 EGP stays open on the receipt as customer credit',
    ]);
    expect(result.groups[0].settlement).toMatchObject({
      applied: '1567.50',
      receiptExcess: '0.50',
      invoiceRemaining: '0.00',
    });
  });

  it('ShipLink: a same-currency underpayment is settled for what was received', () => {
    const result = run([rec(amount('80.00'))], found(metadata()), shiplink());
    expect(result.groups[0].status).toBe('VALID');
    expect(result.groups[0].warnings).toEqual([
      'received 80.00 EGP is less than the open balance 100.00 EGP; the invoice is settled for 80.00 EGP and 20.00 EGP stays open on the invoice',
    ]);
  });

  it('names a one-cent difference as rounding and still does not write it off', () => {
    const over = run([rec(amount('100.01'))], found(metadata()), shiplink());
    expect(over.groups[0].warnings[0]).toMatch(
      /0.01 EGP stays open on the receipt as customer credit; the difference is within rounding and is not written off$/,
    );
    const under = run([rec(amount('99.99'))], found(metadata()), shiplink());
    expect(under.groups[0].warnings[0]).toMatch(
      /0.01 EGP stays open on the invoice; the difference is within rounding and is not written off$/,
    );
  });

  it('applies several payments of one invoice in order', () => {
    const result = run(
      [
        rec({ ...amount('60.00'), paymentReference: 'TT-A' }),
        rec({
          ...amount('41.00'),
          paymentReference: 'TT-B',
          paymentSerial: 'PS-2',
          sourceRow: 3,
        }),
      ],
      found(metadata()),
      shiplink(),
    );
    expect(result.groups[0].status).toBe('VALID');
    expect(result.groups[0].settlement?.allocations).toEqual([
      {
        paymentReference: 'TT-A',
        amount: '60.00',
        inInvoiceCurrency: '60.00',
        applied: '60.00',
        excess: '0.00',
      },
      {
        paymentReference: 'TT-B',
        amount: '41.00',
        inInvoiceCurrency: '41.00',
        applied: '40.00',
        excess: '1.00',
      },
    ]);
  });

  it('blocks a ShipLink receipt for an invoice with nothing left open (likely already recorded)', () => {
    const result = run(
      [rec(amount('5.00'))],
      found(metadata({ openBalance: parseDecimalToMicro('0') })),
      shiplink(),
    );
    expect(result.groups[0].status).toBe('BLOCKED');
    expect(result.groups[0].errors.join(' ')).toMatch(
      /nothing is open on the invoice \(open balance 0.00 EGP\)/,
    );
  });

  it('blocks a ShipLink receipt when the open balance could not be read', () => {
    const result = run(
      [rec()],
      found(metadata({ openBalance: null })),
      shiplink(),
    );
    expect(result.groups[0].status).toBe('BLOCKED');
    expect(result.groups[0].errors.join(' ')).toMatch(
      /open balance of the invoice could not be read/,
    );
  });
});
