import {
  buildConversion,
  convertMicro,
  D365RateRow,
  parseRate,
  proposeSettlement,
  ratioToText,
  selectAccountingRate,
} from './yard-invoice-currency';
import { microToString, parseDecimalToMicro } from './yard-invoice-decimal';

const m = (text: string) => parseDecimalToMicro(text);
const MARCH = {
  StartDate: '2026-03-01T00:00:00Z',
  EndDate: '2026-03-31T00:00:00Z',
};
const USD_EGP: D365RateRow = {
  FromCurrency: 'USD',
  ToCurrency: 'EGP',
  RateTypeName: 'Default',
  Rate: 48.75,
  ConversionFactor: 'One',
  ...MARCH,
};

describe('parseRate', () => {
  it('reads D365 numbers and decimal text exactly', () => {
    expect(parseRate(48.75)).toEqual({ num: 195n, den: 4n });
    expect(parseRate('1.17641025641')).toEqual({
      num: 117641025641n,
      den: 100000000000n,
    });
    expect(parseRate(1e-7)).toEqual({ num: 1n, den: 10000000n });
  });

  it('rejects zero, negative and non-numeric rates instead of using 1', () => {
    for (const value of [0, -1, '0', 'abc', null, undefined, Number.NaN]) {
      expect(parseRate(value)).toBeNull();
    }
  });
});

describe('convertMicro', () => {
  it('rounds half away from zero to the minor unit', () => {
    const half = { num: 1n, den: 2n };
    expect(microToString(convertMicro(m('0.01'), half, 2))).toBe('0.01');
    expect(microToString(convertMicro(m('0.03'), half, 2))).toBe('0.02');
    expect(microToString(convertMicro(m('-0.01'), half, 2))).toBe('-0.01');
  });

  it('converts at an exact cross rate without float drift', () => {
    const cross = { num: 4n, den: 195n }; // 1 / 48.75
    expect(microToString(convertMicro(m('487.50'), cross, 2))).toBe('10.00');
    expect(microToString(convertMicro(m('520'), cross, 2))).toBe('10.67');
  });
});

describe('selectAccountingRate', () => {
  it('needs no rate for the accounting currency', () => {
    expect(
      selectAccountingRate([], 'EGP', 'EGP', 'Default', '2026-03-05'),
    ).toMatchObject({ status: 'OK', direction: 'ACCOUNTING_CURRENCY' });
  });

  it('uses the period that covers the payment date, inclusive of both ends', () => {
    for (const date of ['2026-03-01', '2026-03-31']) {
      const quote = selectAccountingRate(
        [USD_EGP],
        'USD',
        'EGP',
        'Default',
        date,
      );
      expect(quote).toMatchObject({ status: 'OK', direction: 'DIRECT' });
    }
    expect(
      selectAccountingRate([USD_EGP], 'USD', 'EGP', 'Default', '2026-04-01'),
    ).toMatchObject({ status: 'MISSING' });
  });

  it('ignores a rate of another rate type', () => {
    expect(
      selectAccountingRate(
        [{ ...USD_EGP, RateTypeName: 'Average' }],
        'USD',
        'EGP',
        'Default',
        '2026-03-05',
      ),
    ).toMatchObject({ status: 'MISSING' });
  });

  it('records where the rate came from', () => {
    const quote = selectAccountingRate(
      [USD_EGP],
      'USD',
      'EGP',
      'Default',
      '2026-03-05',
    );
    expect(quote.status === 'OK' && quote.source).toBe(
      'D365 ExchangeRates Default USD to EGP 48.75 (2026-03-01 to 2026-03-31)',
    );
  });
});

describe('buildConversion', () => {
  it('keeps the receipt rate (x100), the invoice rate and the cross rate apart', () => {
    const result = buildConversion({
      paymentCurrency: 'USD',
      invoiceCurrency: 'EGP',
      accountingCurrency: 'EGP',
      rateType: 'Default',
      date: '2026-03-05',
      rows: [USD_EGP],
    });
    expect(result.status).toBe('OK');
    if (result.status !== 'OK') return;
    expect(result.conversion.receiptExchangeRate).toBe(4875);
    expect(ratioToText(result.conversion.paymentToAccounting)).toBe('48.75');
    expect(ratioToText(result.conversion.invoiceToAccounting)).toBe('1');
    expect(ratioToText(result.conversion.crossRate)).toBe('48.75');
  });
});

describe('proposeSettlement', () => {
  const conversion = (() => {
    const result = buildConversion({
      paymentCurrency: 'EGP',
      invoiceCurrency: 'USD',
      accountingCurrency: 'EGP',
      rateType: 'Default',
      date: '2026-03-05',
      rows: [USD_EGP],
    });
    if (result.status !== 'OK') throw new Error('rate');
    return result.conversion;
  })();

  it('applies several cross-currency receipts in order and leaves the excess on the last one', () => {
    const proposal = proposeSettlement({
      payments: [
        { paymentReference: 'TT-A', amount: m('300') },
        { paymentReference: 'TT-B', amount: m('300') },
      ],
      paymentCurrency: 'EGP',
      invoiceCurrency: 'USD',
      openBalance: m('10'),
      conversion,
    });
    expect(proposal).toMatchObject({
      kind: 'OVERPAYMENT',
      paymentTotal: '600.00',
      paymentInInvoiceCurrency: '12.30',
      applied: '10.00',
      invoiceRemaining: '0.00',
      // 300 - (3.85 USD x 48.75 = 187.69 EGP)
      receiptExcess: '112.31',
    });
    expect(proposal.allocations).toEqual([
      {
        paymentReference: 'TT-A',
        amount: '300.00',
        inInvoiceCurrency: '6.15',
        applied: '6.15',
        excess: '0.00',
      },
      {
        paymentReference: 'TT-B',
        amount: '300.00',
        inInvoiceCurrency: '6.15',
        applied: '3.85',
        excess: '112.31',
      },
    ]);
  });

  it('previews the realized exchange gain D365 posted for the legacy EGP 520 receipt (M-P-80318078: 15.50)', () => {
    const proposal = proposeSettlement({
      payments: [{ paymentReference: 'CPay-000110162', amount: m('520') }],
      paymentCurrency: 'EGP',
      invoiceCurrency: 'USD',
      openBalance: m('10'),
      conversion,
      booking: { amountCur: m('10'), amountMst: m('472') },
    });
    expect(proposal.accounting).toEqual({
      accountingCurrency: 'EGP',
      appliedAtPaymentRate: '487.50',
      appliedAtBookedRate: '472.00',
      bookedRate: '47.2',
      realizedFx: '15.50',
      direction: 'GAIN',
    });
    expect(proposal.receiptExcess).toBe('32.50');
  });

  it('refuses to propose a cross-currency settlement without a rate', () => {
    expect(() =>
      proposeSettlement({
        payments: [{ paymentReference: 'R', amount: m('1') }],
        paymentCurrency: 'EGP',
        invoiceCurrency: 'USD',
        openBalance: m('1'),
        conversion: null,
      }),
    ).toThrow(/needs a conversion/);
  });
});

describe('EUR receipt for a USD invoice (EGP accounting currency)', () => {
  /** Payment-date Default rates: 1 EUR = 55 EGP, 1 USD = 50 EGP, so 1 EUR = 1.10 USD. */
  const JULY = {
    StartDate: '2026-07-01T00:00:00Z',
    EndDate: '2026-07-31T00:00:00Z',
  };
  const row = (
    from: string,
    rate: number | string,
    extra: Partial<D365RateRow> = {},
  ): D365RateRow => ({
    FromCurrency: from,
    ToCurrency: 'EGP',
    RateTypeName: 'Default',
    Rate: rate,
    ConversionFactor: 'One',
    ...JULY,
    ...extra,
  });
  const RATES = [row('EUR', 55), row('USD', 50)];
  const convert = (rows: D365RateRow[] = RATES, date = '2026-07-15') =>
    buildConversion({
      paymentCurrency: 'EUR',
      invoiceCurrency: 'USD',
      accountingCurrency: 'EGP',
      rateType: 'Default',
      date,
      rows,
    });
  const ok = (rows?: D365RateRow[], date?: string) => {
    const result = convert(rows, date);
    if (result.status !== 'OK') throw new Error(result.message);
    return result.conversion;
  };
  /** USD 110 open, booked at 48.00 (EGP 5,280). */
  const BOOKED_48 = { amountCur: m('110'), amountMst: m('5280') };
  const propose = (
    eur: string,
    booking: { amountCur: bigint; amountMst: bigint } | null = BOOKED_48,
    rows?: D365RateRow[],
  ) =>
    proposeSettlement({
      payments: [{ paymentReference: 'TT-EUR', amount: m(eur) }],
      paymentCurrency: 'EUR',
      invoiceCurrency: 'USD',
      openBalance: m('110'),
      conversion: ok(rows),
      booking,
    });

  it('derives 1 EUR = 1.10 USD from the two payment-date rates and keeps the EUR receipt rate', () => {
    const c = ok();
    expect(ratioToText(c.crossRate)).toBe('1.1');
    expect(c.receiptExchangeRate).toBe(5500);
    expect(c.effectiveDate).toBe('2026-07-15');
    expect(c.sources).toEqual([
      'D365 ExchangeRates Default EUR to EGP 55 (2026-07-01 to 2026-07-31)',
      'D365 ExchangeRates Default USD to EGP 50 (2026-07-01 to 2026-07-31)',
    ]);
  });

  it('EUR 100 covers USD 110 exactly; D365 records an EGP 220 gain (5,500 vs 5,280)', () => {
    expect(propose('100')).toMatchObject({
      kind: 'EXACT',
      paymentTotal: '100.00',
      paymentCurrency: 'EUR',
      paymentInInvoiceCurrency: '110.00',
      applied: '110.00',
      invoiceRemaining: '0.00',
      receiptExcess: '0.00',
      rate: {
        crossRate: '1.1',
        paymentToAccounting: '55',
        invoiceToAccounting: '50',
      },
      accounting: {
        accountingCurrency: 'EGP',
        appliedAtPaymentRate: '5500.00',
        appliedAtBookedRate: '5280.00',
        bookedRate: '48',
        realizedFx: '220.00',
        direction: 'GAIN',
      },
    });
  });

  it('the same receipt against an invoice booked at 52.00 (EGP 5,720) is an EGP 220 loss', () => {
    expect(
      propose('100', { amountCur: m('110'), amountMst: m('5720') }).accounting,
    ).toMatchObject({
      appliedAtPaymentRate: '5500.00',
      appliedAtBookedRate: '5720.00',
      realizedFx: '-220.00',
      direction: 'LOSS',
    });
  });

  it('EUR 90 settles USD 99; USD 11 stays open on the invoice and FX is only on the 99 matched', () => {
    expect(propose('90')).toMatchObject({
      kind: 'PARTIAL',
      applied: '99.00',
      invoiceRemaining: '11.00',
      receiptExcess: '0.00',
      accounting: {
        appliedAtPaymentRate: '4950.00',
        appliedAtBookedRate: '4752.00',
        realizedFx: '198.00',
      },
    });
  });

  it('EUR 110 settles USD 110; EUR 10 stays on the receipt as credit and FX is only on the 110 matched', () => {
    expect(propose('110')).toMatchObject({
      kind: 'OVERPAYMENT',
      paymentInInvoiceCurrency: '121.00',
      applied: '110.00',
      invoiceRemaining: '0.00',
      receiptExcess: '10.00',
      accounting: { realizedFx: '220.00', direction: 'GAIN' },
    });
  });

  it('rounds the converted amount half away from zero to the cent', () => {
    // 33.33 x 1.1 = 36.663 USD -> 36.66; nothing is written off.
    expect(propose('33.33')).toMatchObject({
      kind: 'PARTIAL',
      paymentInInvoiceCurrency: '36.66',
      applied: '36.66',
      invoiceRemaining: '73.34',
    });
  });

  it('reads an inverse quotation (EGP to USD 0.02) as 50 EGP per USD', () => {
    const rows = [row('EUR', 55), row('EGP', 0.02, { ToCurrency: 'USD' })];
    expect(ratioToText(ok(rows).crossRate)).toBe('1.1');
    expect(propose('100', BOOKED_48, rows).applied).toBe('110.00');
  });

  it('refuses a per-100 quotation instead of guessing its scale', () => {
    const result = convert([
      row('EUR', 5500, { ConversionFactor: 'Hundred' }),
      row('USD', 50),
    ]);
    expect(result.status).toBe('ERROR');
    expect(result.status === 'ERROR' && result.message).toMatch(
      /conversion factor Hundred/,
    );
  });

  it('refuses when either rate is missing, zero, not a number or out of period', () => {
    for (const rows of [
      [row('USD', 50)],
      [row('EUR', 55)],
      [row('EUR', 0), row('USD', 50)],
      [row('EUR', 'abc'), row('USD', 50)],
    ]) {
      expect(convert(rows).status).toBe('ERROR');
    }
    expect(convert(RATES, '2026-08-01').status).toBe('ERROR');
  });

  it('leaves the accounting view out when the invoice booking was not read', () => {
    expect(propose('100', null).accounting).toBeNull();
  });

  it('matches D365 settlement M-P-80107941 (EUR 5,130 receipt CPay-000062200 for USD invoice 000030784/Invoice)', () => {
    const october = {
      StartDate: '2025-10-01T00:00:00Z',
      EndDate: '2025-10-31T00:00:00Z',
    };
    const conversion = ok(
      [row('EUR', 56.9, october), row('USD', 48.6, october)],
      '2025-10-21',
    );
    const proposal = proposeSettlement({
      payments: [{ paymentReference: 'TT25211QKWYN', amount: m('5130') }],
      paymentCurrency: 'EUR',
      invoiceCurrency: 'USD',
      // USD 5,940 less USD 77.15 settled earlier by CPay-000077522.
      openBalance: m('5862.85'),
      conversion,
      booking: { amountCur: m('5940'), amountMst: m('291060') },
    });
    // D365 read back: settled EUR 5,007.64 = USD 5,862.85 = EGP 284,934.51,
    // ExchAdjustment -2,345.14 on the same settlement voucher, EUR 122.36 left on
    // the receipt (cleared later by Finance's manual journal GL-000046220).
    expect(proposal).toMatchObject({
      kind: 'OVERPAYMENT',
      applied: '5862.85',
      receiptExcess: '122.36',
      accounting: {
        appliedAtPaymentRate: '284934.51',
        appliedAtBookedRate: '287279.65',
        bookedRate: '49',
        realizedFx: '-2345.14',
        direction: 'LOSS',
      },
    });
  });
});
