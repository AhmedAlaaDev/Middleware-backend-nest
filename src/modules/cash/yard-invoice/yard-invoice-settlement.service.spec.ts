import { D365FOClientService } from '@/modules/d365fo/services/d365fo-client.service';
import { ODataQueryBuilderService } from '@/modules/d365fo/services/odata-query-builder.service';

import {
  buildConversion,
  conversionKey,
  D365RateRow,
  YardConversionResult,
} from './yard-invoice-currency';
import { YardInvoiceRateResolver } from './yard-invoice-rate.resolver';
import {
  isYardInvoiceSettlementEnabled,
  planYardSettlements,
  YardInvoiceSettlementService,
  YardJournalLine,
  YardOpenInvoice,
} from './yard-invoice-settlement.service';

const COMPANY = 'm-p';
const JOURNAL = 'Mesco-000020052';

function line(
  lineNumber: number,
  invoice: string,
  amount = 1370,
): YardJournalLine {
  return {
    LineNumber: lineNumber,
    TransactionText: `Yard receipt ${invoice}`,
    AccountDisplayValue: '101011024',
    CreditAmount: amount,
    DebitAmount: 0,
    CurrencyCode: 'EGP',
  };
}

function open(
  invoice: string,
  amount = 1370,
  overrides: Partial<YardOpenInvoice> = {},
): YardOpenInvoice {
  return {
    Invoice: invoice,
    AccountNum: '101011024',
    CurrencyCode: 'EGP',
    AmountCur: amount,
    SettleAmountCur: 0,
    Voucher: `Rev-${invoice}`,
    Closed: '1900-01-01T00:00:00Z',
    DueDate: '2026-07-01T12:00:00Z',
    ...overrides,
  };
}

/** Fake D365: serves the journal lines, existing settlements and open invoices, and records writes. */
function fakeD365(options: {
  lines: YardJournalLine[];
  invoices: YardOpenInvoice[];
  alreadySettled?: Array<
    number | { line: number; invoice: string; amount: number }
  >;
  failPostsAfter?: number;
  rates?: YardInvoiceRateResolver;
}) {
  const settled: Array<{
    JournalLineNumber: number;
    SettlementAmountInInvoiceCurrency: number;
    InvoiceNumber?: string;
  }> = (options.alreadySettled ?? []).map((n) =>
    typeof n === 'number'
      ? { JournalLineNumber: n, SettlementAmountInInvoiceCurrency: 1370 }
      : {
          JournalLineNumber: n.line,
          SettlementAmountInInvoiceCurrency: n.amount,
          InvoiceNumber: n.invoice,
        },
  );
  const posts: Array<{
    endpoint: string;
    body: Record<string, unknown>;
    options: unknown;
  }> = [];
  const get = jest.fn((endpoint: string) => {
    if (endpoint.startsWith('/data/CustomerPaymentJournalLines')) {
      return Promise.resolve({ value: options.lines });
    }
    if (endpoint.startsWith('/data/CustTransBiEntities')) {
      return Promise.resolve({ value: options.invoices });
    }
    if (endpoint.startsWith('/data/PaymentJournalLineSettledInvoices')) {
      return Promise.resolve({ value: settled });
    }
    return Promise.reject(new Error(`unexpected endpoint ${endpoint}`));
  });
  const post = jest.fn(
    (endpoint: string, body: Record<string, unknown>, opts: unknown) => {
      const index = posts.length;
      posts.push({ endpoint, body, options: opts });
      if (
        options.failPostsAfter !== undefined &&
        index >= options.failPostsAfter
      ) {
        return Promise.reject(new Error('503 from D365'));
      }
      settled.push({
        InvoiceNumber: String(body.InvoiceNumber),
        JournalLineNumber: Number(body.JournalLineNumber),
        SettlementAmountInInvoiceCurrency: Number(
          body.SettlementAmountInInvoiceCurrency,
        ),
      });
      return Promise.resolve({});
    },
  );
  const client = { get, post } as unknown as D365FOClientService;
  const service = new YardInvoiceSettlementService(
    client,
    new ODataQueryBuilderService(),
    options.rates,
  );
  return { service, get, post, posts, settled };
}

describe('isYardInvoiceSettlementEnabled', () => {
  it('is off unless the flag is exactly true', () => {
    expect(isYardInvoiceSettlementEnabled({})).toBe(false);
    expect(
      isYardInvoiceSettlementEnabled({
        YARD_INVOICE_SETTLEMENT_ENABLED: 'false',
      }),
    ).toBe(false);
    expect(
      isYardInvoiceSettlementEnabled({
        YARD_INVOICE_SETTLEMENT_ENABLED: 'true',
      }),
    ).toBe(true);
  });
});

describe('planYardSettlements', () => {
  it('plans one settlement per receipt when every receipt matches one open invoice', () => {
    const lines = [line(1, 'INV-1'), line(2, 'INV-2')];
    const byInvoice = new Map([
      ['INV-1', [open('INV-1')]],
      ['INV-2', [open('INV-2')]],
    ]);
    const { plan, problems } = planYardSettlements(lines, byInvoice);
    expect(problems).toEqual([]);
    expect(plan).toEqual([
      {
        journalLineNumber: 1,
        invoiceNumber: 'INV-1',
        amount: 1370,
        dueDate: '2026-07-01T12:00:00Z',
      },
      {
        journalLineNumber: 2,
        invoiceNumber: 'INV-2',
        amount: 1370,
        dueDate: '2026-07-01T12:00:00Z',
      },
    ]);
  });

  it('returns no plan when any receipt does not match, so nothing is settled', () => {
    const lines = [line(1, 'INV-1'), line(2, 'INV-2', 999)];
    const byInvoice = new Map([
      ['INV-1', [open('INV-1')]],
      ['INV-2', [open('INV-2')]],
    ]);
    const { plan, problems } = planYardSettlements(lines, byInvoice);
    expect(plan).toEqual([]);
    expect(problems).toEqual([
      expect.stringMatching(/^INV-2 \(line 2\): receipt 999 vs open 1370/),
    ]);
  });

  it('settles an invoice paid in two receipts when together they equal the open balance', () => {
    const lines = [line(1, 'INV-1', 1000), line(2, 'INV-1', 370)];
    const byInvoice = new Map([['INV-1', [open('INV-1', 1370)]]]);
    const { plan, problems } = planYardSettlements(lines, byInvoice);
    expect(problems).toEqual([]);
    expect(plan).toEqual([
      {
        journalLineNumber: 1,
        invoiceNumber: 'INV-1',
        amount: 1000,
        dueDate: '2026-07-01T12:00:00Z',
      },
      {
        journalLineNumber: 2,
        invoiceNumber: 'INV-1',
        amount: 370,
        dueDate: '2026-07-01T12:00:00Z',
      },
    ]);
  });

  it('plans nothing when the receipts of an invoice do not add up to its open balance', () => {
    const lines = [line(1, 'INV-1', 1000), line(2, 'INV-1', 300)];
    const byInvoice = new Map([['INV-1', [open('INV-1', 1370)]]]);
    const { plan, problems } = planYardSettlements(lines, byInvoice);
    expect(plan).toEqual([]);
    expect(problems).toEqual(['INV-1: 2 receipts total 1300 vs open 1370']);
  });

  it('flags a customer mismatch and an ambiguous invoice', () => {
    const lines = [line(1, 'INV-1'), line(2, 'INV-2')];
    const byInvoice = new Map([
      ['INV-1', [open('INV-1', 1370, { AccountNum: '999' })]],
      ['INV-2', [open('INV-2'), open('INV-2')]],
    ]);
    const { plan, problems } = planYardSettlements(lines, byInvoice);
    expect(plan).toEqual([]);
    expect(problems.join(' ')).toMatch(/customer 101011024 vs invoice 999/);
    expect(problems.join(' ')).toMatch(
      /INV-2: 2 open invoice rows \(ambiguous\)/,
    );
  });

  it('ignores closed and payment-side rows when matching', () => {
    const lines = [line(1, 'INV-1')];
    const byInvoice = new Map([
      [
        'INV-1',
        [
          open('INV-1', 1370, { Closed: '2026-07-02T00:00:00Z' }),
          open('INV-1', -1370),
        ],
      ],
    ]);
    const { problems } = planYardSettlements(lines, byInvoice);
    expect(problems).toEqual(['INV-1: no open invoice in D365']);
  });
});

describe('YardInvoiceSettlementService', () => {
  it('settles every receipt, writes without retries, and verifies the settled total', async () => {
    const lines = [line(1, 'INV-1'), line(2, 'INV-2')];
    const ctx = fakeD365({ lines, invoices: [open('INV-1'), open('INV-2')] });

    const report = await ctx.service.settleJournal({
      company: COMPANY,
      journalBatchNumber: JOURNAL,
    });

    expect(report).toMatchObject({
      yardLines: 2,
      toSettle: 2,
      settled: 2,
      failed: 0,
      stoppedEarly: false,
    });
    expect(report.verifiedRows).toBe(2);
    expect(report.verifiedTotal).toBe(2740);
    expect(ctx.posts[0].body).toMatchObject({
      JournalLineCompany: COMPANY,
      JournalBatchNumber: JOURNAL,
      JournalLineNumber: 1,
      InvoiceNumber: 'INV-1',
      InvoiceCompany: COMPANY,
      SettlementAmountInInvoiceCurrency: 1370,
    });
    expect(
      ctx.posts.every((p) => (p.options as { retries: number }).retries === 0),
    ).toBe(true);
  });

  it('writes nothing when any receipt fails the match', async () => {
    const lines = [line(1, 'INV-1'), line(2, 'INV-2', 999)];
    const ctx = fakeD365({ lines, invoices: [open('INV-1'), open('INV-2')] });

    const report = await ctx.service.settleJournal({
      company: COMPANY,
      journalBatchNumber: JOURNAL,
    });

    expect(ctx.post).not.toHaveBeenCalled();
    expect(report).toMatchObject({ toSettle: 0, settled: 0 });
    expect(report.problems).toHaveLength(1);
  });

  it('skips receipts that are already settled, so a retried job does not settle them twice', async () => {
    const lines = [line(1, 'INV-1'), line(2, 'INV-2')];
    const ctx = fakeD365({
      lines,
      invoices: [open('INV-1'), open('INV-2')],
      alreadySettled: [1],
    });

    const report = await ctx.service.settleJournal({
      company: COMPANY,
      journalBatchNumber: JOURNAL,
    });

    expect(report).toMatchObject({
      alreadySettled: 1,
      toSettle: 1,
      settled: 1,
    });
    expect(ctx.posts).toHaveLength(1);
    expect(ctx.posts[0].body.JournalLineNumber).toBe(2);
  });

  it('stops after three failures in a row and reports the run as stopped early', async () => {
    const lines = [
      line(1, 'INV-1'),
      line(2, 'INV-2'),
      line(3, 'INV-3'),
      line(4, 'INV-4'),
    ];
    const invoices = ['INV-1', 'INV-2', 'INV-3', 'INV-4'].map((n) => open(n));
    const ctx = fakeD365({ lines, invoices, failPostsAfter: 0 });

    const report = await ctx.service.settleJournal({
      company: COMPANY,
      journalBatchNumber: JOURNAL,
    });

    expect(ctx.post).toHaveBeenCalledTimes(3);
    expect(report).toMatchObject({ failed: 3, settled: 0, stoppedEarly: true });
  });
});

describe('planYardSettlements: settlement rule', () => {
  const SHIPLINK = { settlementRule: 'SETTLE_AVAILABLE' as const };

  it('settles a ShipLink overpayment for the open balance; the rest stays on the receipt', () => {
    const { plan, problems } = planYardSettlements(
      [line(1, 'INV-1', 12)],
      new Map([['INV-1', [open('INV-1', 11.4)]]]),
      SHIPLINK,
    );
    expect(problems).toEqual([]);
    expect(plan).toEqual([
      {
        journalLineNumber: 1,
        invoiceNumber: 'INV-1',
        amount: 11.4,
        dueDate: '2026-07-01T12:00:00Z',
      },
    ]);
  });

  it('keeps blocking the same overpayment for Yard', () => {
    const { plan, problems } = planYardSettlements(
      [line(1, 'INV-1', 12)],
      new Map([['INV-1', [open('INV-1', 11.4)]]]),
    );
    expect(plan).toEqual([]);
    expect(problems).toEqual([
      expect.stringMatching(/^INV-1 \(line 1\): receipt 12 vs open 11.4/),
    ]);
  });

  it('settles an exact ShipLink match for its own amount', () => {
    const { plan } = planYardSettlements(
      [line(1, 'INV-1', 1370)],
      new Map([['INV-1', [open('INV-1', 1370)]]]),
      SHIPLINK,
    );
    expect(plan.map((p) => p.amount)).toEqual([1370]);
  });

  it('allocates the open balance across several receipts in line order and leaves an unused receipt unmarked', () => {
    const { plan, problems } = planYardSettlements(
      [line(3, 'INV-1', 100), line(1, 'INV-1', 1000), line(2, 'INV-1', 500)],
      new Map([['INV-1', [open('INV-1', 1370)]]]),
      SHIPLINK,
    );
    expect(problems).toEqual([]);
    expect(plan.map((p) => [p.journalLineNumber, p.amount])).toEqual([
      [1, 1000],
      [2, 370],
    ]);
  });

  it('settles a ShipLink underpayment for what was received; the rest stays open on the invoice', () => {
    const { plan, problems } = planYardSettlements(
      [line(1, 'INV-1', 1000), line(2, 'INV-1', 300)],
      new Map([['INV-1', [open('INV-1', 1370)]]]),
      SHIPLINK,
    );
    expect(problems).toEqual([]);
    expect(plan.map((p) => [p.journalLineNumber, p.amount])).toEqual([
      [1, 1000],
      [2, 300],
    ]);
  });

  it('keeps refusing a Yard underpayment', () => {
    const { plan, problems } = planYardSettlements(
      [line(1, 'INV-1', 1000), line(2, 'INV-1', 300)],
      new Map([['INV-1', [open('INV-1', 1370)]]]),
    );
    expect(plan).toEqual([]);
    expect(problems).toEqual(['INV-1: 2 receipts total 1300 vs open 1370']);
  });

  it('settles 1568.00 received for 1567.50 open as 1567.50', () => {
    const { plan } = planYardSettlements(
      [line(1, 'INV-1', 1568)],
      new Map([['INV-1', [open('INV-1', 1567.5)]]]),
      SHIPLINK,
    );
    expect(plan.map((p) => p.amount)).toEqual([1567.5]);
  });

  it('caps a converted cross-currency receipt at the open balance in the invoice currency', () => {
    const convert = jest.fn(() => ({ amount: 10.67 }));
    const { plan, problems } = planYardSettlements(
      [{ ...line(1, 'INV-1', 520), CurrencyCode: 'EGP' }],
      new Map([['INV-1', [open('INV-1', 10, { CurrencyCode: 'USD' })]]]),
      { ...SHIPLINK, convert },
    );
    expect(problems).toEqual([]);
    expect(convert).toHaveBeenCalledWith(
      expect.objectContaining({ LineNumber: 1 }),
      520,
      expect.objectContaining({ CurrencyCode: 'USD' }),
    );
    expect(plan.map((p) => p.amount)).toEqual([10]);
  });

  it('settles nothing when a cross-currency receipt cannot be converted', () => {
    const { plan, problems } = planYardSettlements(
      [
        { ...line(1, 'INV-1', 520), CurrencyCode: 'EGP' },
        line(2, 'INV-2', 1370),
      ],
      new Map([
        ['INV-1', [open('INV-1', 10, { CurrencyCode: 'USD' })]],
        ['INV-2', [open('INV-2', 1370)]],
      ]),
      { ...SHIPLINK, convert: () => ({ problem: 'no rate' }) },
    );
    expect(plan).toEqual([]);
    expect(problems).toEqual(['INV-1 (line 1): no rate']);
  });

  it('refuses a receipt in another currency when no converter is given', () => {
    const { plan, problems } = planYardSettlements(
      [{ ...line(1, 'INV-1', 520), CurrencyCode: 'EGP' }],
      new Map([['INV-1', [open('INV-1', 10, { CurrencyCode: 'USD' })]]]),
      SHIPLINK,
    );
    expect(plan).toEqual([]);
    expect(problems.join(' ')).toMatch(/currency EGP vs USD/);
  });

  it('works in cents at the rounding boundary', () => {
    const { plan } = planYardSettlements(
      [line(1, 'INV-1', 0.1), line(2, 'INV-1', 0.2)],
      new Map([['INV-1', [open('INV-1', 0.29)]]]),
      SHIPLINK,
    );
    expect(plan.map((p) => p.amount)).toEqual([0.1, 0.19]);
  });

  it('on a retry, subtracts what this journal already marked so the open balance is not allocated twice', () => {
    const lines = [line(2, 'INV-1', 500)];
    const byInvoice = new Map([['INV-1', [open('INV-1', 1370)]]]);
    expect(
      planYardSettlements(lines, byInvoice, {
        ...SHIPLINK,
        alreadyMarkedByInvoice: new Map([['INV-1', 1000]]),
      }).plan.map((p) => p.amount),
    ).toEqual([370]);
    expect(
      planYardSettlements(lines, byInvoice, {
        ...SHIPLINK,
        alreadyMarkedByInvoice: new Map([['INV-1', 1370]]),
      }),
    ).toEqual({ plan: [], problems: [] });
  });
});

describe('YardInvoiceSettlementService: ShipLink overpayment', () => {
  it('posts the open balance, never more, and a retried run posts nothing again', async () => {
    const lines = [line(1, 'INV-1', 1000), line(2, 'INV-1', 500)];
    const ctx = fakeD365({ lines, invoices: [open('INV-1', 1370)] });

    const first = await ctx.service.settleJournal({
      company: COMPANY,
      journalBatchNumber: JOURNAL,
      settlementRule: 'SETTLE_AVAILABLE',
    });
    expect(first).toMatchObject({ settled: 2, failed: 0, verifiedTotal: 1370 });
    expect(
      ctx.posts.map((p) => p.body.SettlementAmountInInvoiceCurrency),
    ).toEqual([1000, 370]);

    const again = await ctx.service.settleJournal({
      company: COMPANY,
      journalBatchNumber: JOURNAL,
      settlementRule: 'SETTLE_AVAILABLE',
    });
    expect(again).toMatchObject({ alreadySettled: 2, toSettle: 0 });
    expect(ctx.posts).toHaveLength(2);
  });

  it('after a partial run, settles only what is left of the open balance', async () => {
    const lines = [line(1, 'INV-1', 1000), line(2, 'INV-1', 500)];
    const ctx = fakeD365({
      lines,
      invoices: [open('INV-1', 1370)],
      alreadySettled: [{ line: 1, invoice: 'INV-1', amount: 1000 }],
    });

    await ctx.service.settleJournal({
      company: COMPANY,
      journalBatchNumber: JOURNAL,
      settlementRule: 'SETTLE_AVAILABLE',
    });
    expect(ctx.posts.map((p) => p.body)).toEqual([
      expect.objectContaining({
        JournalLineNumber: 2,
        SettlementAmountInInvoiceCurrency: 370,
      }),
    ]);
  });
});

describe('YardInvoiceSettlementService: ShipLink cross-currency receipts', () => {
  const MARCH = {
    StartDate: '2026-03-01T00:00:00Z',
    EndDate: '2026-03-31T00:00:00Z',
  };
  const RATES: D365RateRow[] = [
    {
      FromCurrency: 'USD',
      ToCurrency: 'EGP',
      RateTypeName: 'Default',
      Rate: 48.75,
      ConversionFactor: 'One',
      ...MARCH,
    },
  ];
  /** Resolver backed by fixed D365 rows, like the live ExchangeRates read. */
  const rates = (rows: D365RateRow[] = RATES) => {
    const resolve = jest.fn(
      (
        _company: string,
        requests: {
          paymentCurrency: string;
          invoiceCurrency: string;
          date: string;
        }[],
      ) =>
        Promise.resolve(
          new Map<string, YardConversionResult>(
            requests.map((r) => [
              conversionKey(r.paymentCurrency, r.invoiceCurrency, r.date),
              buildConversion({
                ...r,
                accountingCurrency: 'EGP',
                rateType: 'Default',
                rows,
              }),
            ]),
          ),
        ),
    );
    return {
      resolver: { resolve } as unknown as YardInvoiceRateResolver,
      resolve,
    };
  };
  const egpReceipt = (amount: number): YardJournalLine => ({
    ...line(1, '000013639/Inv-SH', amount),
    TransactionText: 'ShipLink receipt 000013639/Inv-SH',
    ExchangeRate: 100,
    TransactionDate: '2026-03-05T12:00:00Z',
  });
  const usdInvoice = open('000013639/Inv-SH', 10, { CurrencyCode: 'USD' });

  it('marks EGP 520 against USD 10 open for USD 10 at the payment-date rate, leaves the cross rate to D365 and reads it back', async () => {
    const { resolver } = rates();
    const ctx = fakeD365({
      lines: [egpReceipt(520)],
      invoices: [usdInvoice],
      rates: resolver,
    });
    const report = await ctx.service.settleJournal({
      company: COMPANY,
      journalBatchNumber: JOURNAL,
      settlementRule: 'SETTLE_AVAILABLE',
      crossCurrencyEnabled: true,
    });
    expect(report.problems).toEqual([]);
    expect(ctx.posts.map((p) => p.body)).toEqual([
      expect.objectContaining({
        JournalLineNumber: 1,
        InvoiceNumber: '000013639/Inv-SH',
        SettlementAmountInInvoiceCurrency: 10,
        InvoiceToPaymentCrossRate: 0,
      }),
    ]);
    // Nothing else is written: no exchange-difference line.
    expect(ctx.post).toHaveBeenCalledTimes(1);
    expect(report.crossCurrencyMarkings).toEqual([
      {
        journalLineNumber: 1,
        invoiceNumber: '000013639/Inv-SH',
        settlementAmountInInvoiceCurrency: 10,
        invoiceToPaymentCrossRate: 0,
        expectedCrossRate: '0.0205128205',
      },
    ]);
  });

  it('marks a cross-currency partial payment for its converted amount', async () => {
    const { resolver } = rates();
    const ctx = fakeD365({
      lines: [egpReceipt(300)],
      invoices: [usdInvoice],
      rates: resolver,
    });
    await ctx.service.settleJournal({
      company: COMPANY,
      journalBatchNumber: JOURNAL,
      settlementRule: 'SETTLE_AVAILABLE',
      crossCurrencyEnabled: true,
    });
    expect(
      ctx.posts.map((p) => p.body.SettlementAmountInInvoiceCurrency),
    ).toEqual([6.15]);
  });

  it('writes nothing for a cross-currency receipt while cross-currency settlement is off', async () => {
    const { resolver, resolve } = rates();
    const ctx = fakeD365({
      lines: [egpReceipt(520)],
      invoices: [usdInvoice],
      rates: resolver,
    });
    const report = await ctx.service.settleJournal({
      company: COMPANY,
      journalBatchNumber: JOURNAL,
      settlementRule: 'SETTLE_AVAILABLE',
    });
    expect(ctx.post).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
    expect(report.problems).toEqual([
      '000013639/Inv-SH (line 1): receipt in EGP for an invoice in USD; cross-currency settlement is not enabled',
    ]);
  });

  it('writes nothing when D365 has no rate for the receipt date', async () => {
    const { resolver } = rates([]);
    const ctx = fakeD365({
      lines: [egpReceipt(520)],
      invoices: [usdInvoice],
      rates: resolver,
    });
    const report = await ctx.service.settleJournal({
      company: COMPANY,
      journalBatchNumber: JOURNAL,
      settlementRule: 'SETTLE_AVAILABLE',
      crossCurrencyEnabled: true,
    });
    expect(ctx.post).not.toHaveBeenCalled();
    expect(report.problems[0]).toMatch(
      /no D365 rate to convert EGP to USD on 2026-03-05/,
    );
  });

  it('writes nothing when the receipt was posted at a rate other than the D365 rate', async () => {
    const { resolver } = rates();
    const usdReceipt: YardJournalLine = {
      ...egpReceipt(10),
      CurrencyCode: 'USD',
      ExchangeRate: 4800,
    };
    const ctx = fakeD365({
      lines: [usdReceipt],
      invoices: [open('000013639/Inv-SH', 500)],
      rates: resolver,
    });
    const report = await ctx.service.settleJournal({
      company: COMPANY,
      journalBatchNumber: JOURNAL,
      settlementRule: 'SETTLE_AVAILABLE',
      crossCurrencyEnabled: true,
    });
    expect(ctx.post).not.toHaveBeenCalled();
    expect(report.problems[0]).toMatch(
      /posted at rate 4800 but D365's Default rate on 2026-03-05 is 4875/,
    );
  });

  it('a rerun after the marking was written sends nothing again', async () => {
    const { resolver } = rates();
    const ctx = fakeD365({
      lines: [egpReceipt(520)],
      invoices: [usdInvoice],
      rates: resolver,
    });
    const input = {
      company: COMPANY,
      journalBatchNumber: JOURNAL,
      settlementRule: 'SETTLE_AVAILABLE' as const,
      crossCurrencyEnabled: true,
    };
    await ctx.service.settleJournal(input);
    const again = await ctx.service.settleJournal(input);
    expect(ctx.post).toHaveBeenCalledTimes(1);
    expect(again).toMatchObject({
      alreadySettled: 1,
      toSettle: 0,
      verifiedTotal: 10,
    });
  });
});

describe('YardInvoiceSettlementService: ShipLink EUR receipt for a USD invoice', () => {
  const JULY = {
    StartDate: '2026-07-01T00:00:00Z',
    EndDate: '2026-07-31T00:00:00Z',
  };
  /** 1 EUR = 55 EGP, 1 USD = 50 EGP: 1 EUR = 1.10 USD. */
  const RATES: D365RateRow[] = [
    {
      FromCurrency: 'EUR',
      ToCurrency: 'EGP',
      RateTypeName: 'Default',
      Rate: 55,
      ConversionFactor: 'One',
      ...JULY,
    },
    {
      FromCurrency: 'USD',
      ToCurrency: 'EGP',
      RateTypeName: 'Default',
      Rate: 50,
      ConversionFactor: 'One',
      ...JULY,
    },
  ];
  const resolver = {
    resolve: jest.fn(
      (
        _company: string,
        requests: {
          paymentCurrency: string;
          invoiceCurrency: string;
          date: string;
        }[],
      ) =>
        Promise.resolve(
          new Map<string, YardConversionResult>(
            requests.map((r) => [
              conversionKey(r.paymentCurrency, r.invoiceCurrency, r.date),
              buildConversion({
                ...r,
                accountingCurrency: 'EGP',
                rateType: 'Default',
                rows: RATES,
              }),
            ]),
          ),
        ),
    ),
  } as unknown as YardInvoiceRateResolver;
  const eurReceipt = (amount: number): YardJournalLine => ({
    ...line(1, '000020001/OF-SH', amount),
    CurrencyCode: 'EUR',
    ExchangeRate: 5500,
    TransactionDate: '2026-07-15T12:00:00Z',
  });
  const usdInvoice = open('000020001/OF-SH', 110, { CurrencyCode: 'USD' });
  const input = {
    company: COMPANY,
    journalBatchNumber: JOURNAL,
    settlementRule: 'SETTLE_AVAILABLE' as const,
    crossCurrencyEnabled: true,
  };

  it.each([
    [100, 110],
    [90, 99],
    [110, 110],
  ])(
    'EUR %s marks USD %s of the invoice and writes nothing else',
    async (eur, usd) => {
      const ctx = fakeD365({
        lines: [eurReceipt(eur)],
        invoices: [usdInvoice],
        rates: resolver,
      });
      const report = await ctx.service.settleJournal(input);
      expect(report.problems).toEqual([]);
      expect(ctx.post).toHaveBeenCalledTimes(1);
      expect(ctx.posts[0].body).toMatchObject({
        JournalLineNumber: 1,
        InvoiceNumber: '000020001/OF-SH',
        SettlementAmountInInvoiceCurrency: usd,
        InvoiceToPaymentCrossRate: 0,
      });
      expect(report.crossCurrencyMarkings).toEqual([
        expect.objectContaining({
          settlementAmountInInvoiceCurrency: usd,
          expectedCrossRate: '1.1',
        }),
      ]);
    },
  );

  it('a retry after the marking was accepted finds it and posts nothing again', async () => {
    const ctx = fakeD365({
      lines: [eurReceipt(100)],
      invoices: [usdInvoice],
      rates: resolver,
    });
    await ctx.service.settleJournal(input);
    const again = await ctx.service.settleJournal(input);
    expect(ctx.post).toHaveBeenCalledTimes(1);
    expect(again).toMatchObject({
      alreadySettled: 1,
      toSettle: 0,
      verifiedTotal: 110,
    });
  });

  it('refuses a receipt posted at another EUR rate than the D365 payment-date rate', async () => {
    const ctx = fakeD365({
      lines: [{ ...eurReceipt(100), ExchangeRate: 5600 }],
      invoices: [usdInvoice],
      rates: resolver,
    });
    const report = await ctx.service.settleJournal(input);
    expect(ctx.post).not.toHaveBeenCalled();
    expect(report.problems[0]).toMatch(
      /posted at rate 5600 but D365's Default rate on 2026-07-15 is 5500/,
    );
  });
});
