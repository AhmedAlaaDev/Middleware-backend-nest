import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';

import {
  YardInvoiceAccountResolver,
  YardOffsetAccountResolution,
  offsetRequestKey,
} from './yard-invoice-account.resolver';
import {
  buildConversion,
  conversionKey,
  D365RateRow,
  YardConversionResult,
} from './yard-invoice-currency';
import { parseDecimalToMicro } from './yard-invoice-decimal';
import { YardInvoiceEnrichmentService } from './yard-invoice-enrichment.service';
import {
  NewYardInvoiceJob,
  YardInvoiceJobPatch,
  YardInvoiceJobRecord,
  YardInvoiceJobStore,
  YardInvoiceLinePage,
} from './yard-invoice-job.store';
import { YardInvoiceLookupResult } from './yard-invoice-lookup.types';
import {
  YardInvoicePreviewService,
  YardInvoiceReviewLine,
} from './yard-invoice-preview.service';
import { YardInvoiceRateResolver } from './yard-invoice-rate.resolver';
import {
  YARD_INVOICE_STALE_MS,
  YardInvoiceSubmitService,
} from './yard-invoice-submit.service';
import { YardInvoiceJobStatus } from './yard-invoice-upload-job.schema';
import {
  baseRow,
  buildTemplateWorkbook,
  TemplateFixtureRow,
} from './yard-invoice.test-helpers';

import { PostCashBatchToDFOCommand } from '@/modules/cash/commands';
import {
  DataBatchStatus,
  EntryProcessorTypes,
} from '@/modules/data-batch/enums/data-batch.enum';

/** In-memory store with the same atomic claim semantics as the Mongo adapter. */
class MemoryJobStore extends YardInvoiceJobStore {
  readonly records = new Map<string, YardInvoiceJobRecord>();
  readonly lines = new Map<string, YardInvoiceReviewLine[]>();
  private seq = 0;

  create(record: NewYardInvoiceJob): Promise<YardInvoiceJobRecord> {
    const created: YardInvoiceJobRecord = {
      id: `job-${++this.seq}`,
      company: record.company,
      createdByUserId: record.createdByUserId,
      fileName: record.fileName,
      format: null,
      payloadHash: null,
      status: record.status,
      summary: null,
      invoiceCount: 0,
      canSubmit: false,
      batchId: null,
      postingJobId: null,
      submissionStatus: null,
      lastError: null,
      correlationId: record.correlationId,
      submittedAt: null,
      updatedAt: new Date(),
    };
    this.records.set(created.id, created);
    return Promise.resolve({ ...created });
  }
  findById(id: string): Promise<YardInvoiceJobRecord | null> {
    const r = this.records.get(id);
    return Promise.resolve(r ? { ...r } : null);
  }
  findByBatchId(batchId: string): Promise<YardInvoiceJobRecord | null> {
    const r = [...this.records.values()].find((x) => x.batchId === batchId);
    return Promise.resolve(r ? { ...r } : null);
  }
  claim(
    id: string,
    from: YardInvoiceJobStatus[],
    to: YardInvoiceJobStatus,
  ): Promise<YardInvoiceJobRecord | null> {
    const r = this.records.get(id);
    if (!r || !from.includes(r.status)) return Promise.resolve(null);
    r.status = to;
    r.updatedAt = new Date();
    return Promise.resolve({ ...r });
  }
  update(id: string, patch: YardInvoiceJobPatch): Promise<void> {
    const r = this.records.get(id);
    if (!r) return Promise.reject(new Error('missing job'));
    Object.assign(r, patch, { updatedAt: new Date() });
    return Promise.resolve();
  }
  replaceLines(jobId: string, lines: YardInvoiceReviewLine[]): Promise<void> {
    this.lines.set(jobId, lines);
    return Promise.resolve();
  }
  pageLines(
    jobId: string,
    page: number,
    pageSize: number,
  ): Promise<YardInvoiceLinePage> {
    const all = this.lines.get(jobId) ?? [];
    return Promise.resolve({
      total: all.length,
      items: all.slice((page - 1) * pageSize, page * pageSize),
    });
  }
}

const ACCOUNT_OK: YardOffsetAccountResolution = {
  status: 'OK',
  accountType: 'Petty cash',
  accountDisplayValue: 'Yard Safe',
  message: '',
  retryable: false,
};

const FOUND = (invoice: string): YardInvoiceLookupResult => ({
  status: 'FOUND',
  metadata: {
    invoiceNumber: invoice,
    company: 'm-p',
    invoiceIdentifier: '1',
    customerAccount: 'C-100',
    currencyCode: 'EGP',
    defaultDimensionDisplayValue: '|2401|024',
    financialTagDisplayValue: 'TAG-A',
    voucher: `V-${invoice}`,
    openBalance: parseDecimalToMicro('10000'),
  },
});

const USER = { id: 'user-1', role: 'user' };

/** Records operational events so tests can assert what the Observability page receives. */
const operationalLogs = {
  emit: jest.fn().mockResolvedValue(undefined),
};

async function waitFor(
  predicate: () => boolean,
  attempts = 2000,
): Promise<void> {
  for (let i = 0; i < attempts; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error('condition not reached');
}

async function setup(
  options: {
    rows?: TemplateFixtureRow[];
    account?: YardOffsetAccountResolution;
    pollBatchStatus?: DataBatchStatus;
    processorErrors?: string[];
    /** The real processor reorders lines; true makes the fake do the same. */
    reorderLines?: boolean;
    flow?: 'YARD' | 'SHIPLINK';
    openBalance?: string;
    /** Currency of the D365 invoice (default EGP, the accounting currency). */
    invoiceCurrency?: string;
    /** D365 ExchangeRates rows served to the rate reader. */
    rates?: D365RateRow[];
    /** CustTrans AmountCur / AmountMST of the invoice as booked. */
    booking?: { amountCur: string; amountMst: string };
  } = {},
) {
  const store = new MemoryJobStore();
  const state: {
    lookup: (inv: string) => YardInvoiceLookupResult;
    account: YardOffsetAccountResolution;
  } = {
    lookup: (invoice) => {
      const result = FOUND(invoice);
      if (options.openBalance && result.status === 'FOUND') {
        result.metadata.openBalance = parseDecimalToMicro(options.openBalance);
      }
      if (options.invoiceCurrency && result.status === 'FOUND') {
        result.metadata.currencyCode = options.invoiceCurrency;
      }
      if (options.booking && result.status === 'FOUND') {
        result.metadata.booking = {
          amountCur: parseDecimalToMicro(options.booking.amountCur),
          amountMst: parseDecimalToMicro(options.booking.amountMst),
        };
      }
      return result;
    },
    account: options.account ?? ACCOUNT_OK,
  };
  const enrichment = {
    resolveInvoices: jest.fn((_c: string, invoices: string[]) =>
      Promise.resolve(new Map(invoices.map((inv) => [inv, state.lookup(inv)]))),
    ),
  } as unknown as YardInvoiceEnrichmentService;
  const accounts = {
    resolveMany: jest.fn(
      (_c: string, requests: Parameters<typeof offsetRequestKey>[0][]) =>
        Promise.resolve(
          new Map(requests.map((r) => [offsetRequestKey(r), state.account])),
        ),
    ),
  } as unknown as YardInvoiceAccountResolver;
  const rateRows = options.rates ?? JULY_RATES;
  const rates = {
    resolve: jest.fn(
      (
        _c: string,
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
                rows: rateRows,
              }),
            ]),
          ),
        ),
    ),
  };
  const preview = new YardInvoicePreviewService(
    enrichment,
    accounts,
    rates as unknown as YardInvoiceRateResolver,
  );

  const processorState: { errors: string[] } = {
    errors: options.processorErrors ?? [],
  };
  const processor = {
    formatAndEnrichAsync: jest.fn((rows: Record<string, unknown>[]) => {
      const lines = rows.map((row) => ({
        ...row,
        SourceIds: [String(row.UniqueId)],
        GetErrors: () => [] as string[],
      }));
      return Promise.resolve(options.reorderLines ? lines.reverse() : lines);
    }),
    validateAsync: jest.fn((lines: Record<string, unknown>[]) =>
      Promise.resolve(
        lines.map((l) => {
          const added: string[] = [];
          return {
            ...l,
            GetErrors: () => [...processorState.errors, ...added],
            AddError: (property: string, message: string) => {
              added.push(`${property}: ${message}`);
            },
          };
        }),
      ),
    ),
  };
  const processorFactory = {
    getProcessorByName: jest.fn((type: EntryProcessorTypes) => {
      expect(type).toBe(EntryProcessorTypes.CashInYard);
      return processor;
    }),
  };
  const dataBatchService = {
    createAsync: jest.fn(() => Promise.resolve({ id: 'batch-1' })),
    getByIdAsync: jest.fn(() =>
      Promise.resolve({
        id: 'batch-1',
        status: options.pollBatchStatus ?? DataBatchStatus.PendingPosting,
        errorCount: 0,
      }),
    ),
  };
  const commandBus = {
    execute: jest.fn((_command: unknown) =>
      Promise.resolve({
        jobId: 'post-1',
        message: 'queued',
        submissionStatus: 'queued',
      }),
    ),
  };

  const service = new YardInvoiceSubmitService(
    store,
    preview,
    commandBus as never,
    dataBatchService as never,
    processorFactory as never,
    operationalLogs as never,
  );

  const buffer = await buildTemplateWorkbook(
    options.rows ?? [
      baseRow({
        PaymentSerial: 'PS-1',
        'PaymentNet Total': '1350.0001',
        InvoiceNumber: '000061156/YD',
      }),
      baseRow({
        PaymentSerial: 'PS-2',
        'PaymentNet Total': '100',
        InvoiceNumber: '000061156/YD',
      }),
      baseRow({
        PaymentSerial: 'PS-3',
        'PaymentNet Total': '50',
        InvoiceNumber: '000061157/YD',
      }),
    ],
  );

  const started = await service.startReview({
    fileBuffer: buffer,
    fileName: 'Yards-Shiplink.xlsx',
    companyId: 'm-p',
    user: USER,
    flow: options.flow,
  });
  await waitFor(
    () =>
      store.records.get(started.jobId)?.status === 'PREVIEWED' ||
      store.records.get(started.jobId)?.status === 'REVIEW_FAILED',
  );

  return {
    service,
    store,
    buffer,
    jobId: started.jobId,
    state,
    processorState,
    processor,
    dataBatchService,
    commandBus,
    accounts,
    enrichment,
    rates,
  };
}

/** D365 M-P Default rates for July 2026 (monthly periods, conversion factor One). */
const JULY_RATES: D365RateRow[] = [
  {
    FromCurrency: 'USD',
    ToCurrency: 'EGP',
    RateTypeName: 'Default',
    Rate: 48.75,
    ConversionFactor: 'One',
    StartDate: '2026-07-01T00:00:00Z',
    EndDate: '2026-07-31T00:00:00Z',
  },
];

function batchRows(ctx: { dataBatchService: { createAsync: jest.Mock } }) {
  const calls = ctx.dataBatchService.createAsync.mock
    .calls as unknown as unknown[][];
  return calls[0][4] as Record<string, unknown>[];
}

describe('YardInvoiceSubmitService: background review', () => {
  it('starts a review in the background and stores the summary, lines and payload hash', async () => {
    const ctx = await setup();
    const job = ctx.store.records.get(ctx.jobId)!;
    expect(job).toMatchObject({
      status: 'PREVIEWED',
      format: 'TEMPLATE_8',
      canSubmit: true,
      invoiceCount: 2,
    });
    expect(job.payloadHash).toMatch(/^[0-9a-f]{64}$/);
    expect(ctx.store.lines.get(ctx.jobId)).toHaveLength(2);
  });

  it('emits an observability event for the review result, tied to the job', async () => {
    operationalLogs.emit.mockClear();
    const ctx = await setup();
    expect(operationalLogs.emit).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'yard_invoice.review',
        jobId: ctx.jobId,
        status: 'validated',
        level: 'info',
        metadata: expect.objectContaining({
          invoiceCount: 2,
          canSubmit: true,
        }),
      }),
    );
  });

  it('returns a page of lines with the per-invoice outcome', async () => {
    const ctx = await setup();
    const page = await ctx.service.getLines(ctx.jobId, USER, 1, 1);
    expect(page.total).toBe(2);
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({ outcome: 'READY_TO_SUBMIT' });
  });

  it('records a review that fails to read as REVIEW_FAILED with a safe message', async () => {
    const store = new MemoryJobStore();
    const preview = {
      review: jest.fn(() => Promise.reject(new Error('unsupported workbook'))),
    } as unknown as YardInvoicePreviewService;
    const service = new YardInvoiceSubmitService(
      store,
      preview,
      {} as never,
      {} as never,
      {} as never,
      operationalLogs as never,
    );
    const view = await service.startReview({
      fileBuffer: Buffer.from('x'),
      fileName: 'bad.xlsx',
      companyId: 'm-p',
      user: USER,
    });
    expect(view.status).toBe('REVIEWING');
    await waitFor(
      () => store.records.get(view.jobId)?.status === 'REVIEW_FAILED',
    );
    expect(store.records.get(view.jobId)?.lastError).toBe(
      'unsupported workbook',
    );
  });

  it('reports a stale review as REVIEW_INTERRUPTED', async () => {
    const ctx = await setup();
    ctx.store.records.get(ctx.jobId)!.status = 'REVIEWING';
    ctx.store.records.get(ctx.jobId)!.updatedAt = new Date(
      Date.now() - YARD_INVOICE_STALE_MS - 60_000,
    );
    expect((await ctx.service.getJob(ctx.jobId, USER)).status).toBe(
      'REVIEW_INTERRUPTED',
    );
  });
});

describe('YardInvoiceSubmitService: empty uploads', () => {
  it('does not create or queue a batch from a workbook with no transaction rows', async () => {
    const ctx = await setup({ rows: [] });
    const job = ctx.store.records.get(ctx.jobId)!;
    expect(job).toMatchObject({
      status: 'REVIEW_FAILED',
      lastError: 'No transaction rows found.',
      batchId: null,
    });
    expect(ctx.store.lines.get(ctx.jobId) ?? []).toHaveLength(0);
    expect(ctx.dataBatchService.createAsync).not.toHaveBeenCalled();
    expect(ctx.commandBus.execute).not.toHaveBeenCalled();
  });
});

describe('YardInvoiceSubmitService: submit', () => {
  it('creates one batch from the reviewed file, sums same-invoice rows and queues it through the existing command', async () => {
    const ctx = await setup();
    const started = await ctx.service.submit(ctx.jobId, ctx.buffer, USER);
    expect(started.status).toBe('SUBMITTING');
    await waitFor(() => ctx.store.records.get(ctx.jobId)?.status === 'QUEUED');

    expect(ctx.dataBatchService.createAsync).toHaveBeenCalledTimes(1);
    const args = ctx.dataBatchService.createAsync.mock.calls[0] as unknown[];
    expect(args[0]).toBe(EntryProcessorTypes.CashInYard);
    const rows = args[4] as Record<string, unknown>[];
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      INVOICE: '000061156/YD',
      CREDITAMOUNT: 1450,
      OFFSETACCOUNTTYPE: 'Petty cash',
    });
    expect(ctx.commandBus.execute).toHaveBeenCalledTimes(1);
    expect(
      (ctx.commandBus.execute.mock.calls[0][0] as PostCashBatchToDFOCommand)
        .batchId,
    ).toBe('batch-1');
    expect(ctx.store.records.get(ctx.jobId)).toMatchObject({
      batchId: 'batch-1',
      postingJobId: 'post-1',
    });
  });

  it('does not create a second batch or queue again when the job was already submitted', async () => {
    const ctx = await setup();
    await ctx.service.submit(ctx.jobId, ctx.buffer, USER);
    await waitFor(() => ctx.store.records.get(ctx.jobId)?.status === 'QUEUED');
    const again = await ctx.service.submit(ctx.jobId, ctx.buffer, USER);
    expect(again.status).toBe('QUEUED');
    expect(ctx.dataBatchService.createAsync).toHaveBeenCalledTimes(1);
    expect(ctx.commandBus.execute).toHaveBeenCalledTimes(1);
  });

  it('lets exactly one of two concurrent submits start', async () => {
    const ctx = await setup();
    const results = await Promise.allSettled([
      ctx.service.submit(ctx.jobId, ctx.buffer, USER),
      ctx.service.submit(ctx.jobId, ctx.buffer, USER),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(
      results
        .filter((r) => r.status === 'rejected')
        .every((r) => r.reason instanceof ConflictException),
    ).toBe(true);
    await waitFor(() => ctx.store.records.get(ctx.jobId)?.status === 'QUEUED');
    expect(ctx.dataBatchService.createAsync).toHaveBeenCalledTimes(1);
  });

  it('refuses to submit a review that the server marked as not submittable (synchronous conflict)', async () => {
    const ctx = await setup({
      account: { ...ACCOUNT_OK, status: 'INACTIVE', message: 'inactive' },
    });
    await waitFor(() => Boolean(ctx.store.records.get(ctx.jobId)?.batchId));
    await expect(
      ctx.service.submit(ctx.jobId, ctx.buffer, USER),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(ctx.dataBatchService.createAsync).toHaveBeenCalledTimes(1);
  });

  it('refuses a changed file: the job returns to PREVIEWED with a message and no batch is created', async () => {
    const ctx = await setup();
    const changed = await buildTemplateWorkbook([
      baseRow({
        PaymentSerial: 'PS-1',
        'PaymentNet Total': '999',
        InvoiceNumber: '000061156/YD',
      }),
    ]);
    await ctx.service.submit(ctx.jobId, changed, USER);
    await waitFor(
      () =>
        ctx.store.records.get(ctx.jobId)?.status === 'PREVIEWED' &&
        ctx.store.records.get(ctx.jobId)?.lastError !== null,
    );
    expect(ctx.store.records.get(ctx.jobId)?.lastError).toMatch(
      /changed since review/,
    );
    expect(ctx.dataBatchService.createAsync).toHaveBeenCalledTimes(1);
  });

  it('refuses a change in D365 metadata after review (the payload hash covers resolved values)', async () => {
    const ctx = await setup();
    ctx.state.lookup = (inv) => {
      const ok = FOUND(inv);
      return ok.status === 'FOUND'
        ? {
            status: 'FOUND',
            metadata: { ...ok.metadata, financialTagDisplayValue: 'TAG-B' },
          }
        : ok;
    };
    await ctx.service.submit(ctx.jobId, ctx.buffer, USER);
    await waitFor(() => ctx.store.records.get(ctx.jobId)?.lastError !== null);
    expect(ctx.dataBatchService.createAsync).toHaveBeenCalledTimes(1);
    expect(ctx.store.records.get(ctx.jobId)?.status).toBe('PREVIEWED');
  });

  it('keeps the job reviewable and records processor line errors on the batch as errors', async () => {
    const ctx = await setup({
      processorErrors: [
        'AccountDisplayValue: customer ACCOUNTDISPLAYVALUE is required.',
      ],
    });
    expect(ctx.store.records.get(ctx.jobId)?.batchId).toBeTruthy();
    expect(ctx.store.records.get(ctx.jobId)?.status).toBe('PREVIEWED');
    expect(ctx.store.records.get(ctx.jobId)?.lastError).toBeNull();
    expect(ctx.dataBatchService.createAsync).toHaveBeenCalledTimes(1);
    expect(ctx.commandBus.execute).not.toHaveBeenCalled();
  });

  it('puts each error on its own line, with its file rows, when the processor reorders lines', async () => {
    const ctx = await setup({
      reorderLines: true,
      rows: [
        baseRow({ PaymentSerial: 'PS-1', InvoiceNumber: '000061156/YD' }),
        // File rows 3 and 4: one invoice whose rows disagree on the safe.
        baseRow({ PaymentSerial: 'PS-2', InvoiceNumber: '000061157/YD' }),
        baseRow({
          PaymentSerial: 'PS-3',
          InvoiceNumber: '000061157/YD',
          SAFE_BankAccount: 'Safe B',
        }),
        baseRow({ PaymentSerial: 'PS-4', InvoiceNumber: '000061158/YD' }),
      ],
    });

    const calls = ctx.dataBatchService.createAsync.mock
      .calls as unknown as unknown[][];
    const lines = calls[0][5] as {
      INVOICE: string;
      UploadFileRows?: string[];
      GetErrors: () => string[];
    }[];
    const withErrors = lines.filter((line) => line.GetErrors().length > 0);

    expect(withErrors.map((line) => line.INVOICE)).toEqual(['000061157/YD']);
    expect(withErrors[0].UploadFileRows).toEqual(['3', '4']);
    expect(withErrors[0].GetErrors().join(' ')).toContain(
      'different SAFE_BankAccount: row 3 = "Safe A"; row 4 = "Safe B"',
    );
    expect(
      lines.filter((line) => line.UploadFileRows !== undefined),
    ).toHaveLength(1);
  });

  it('ShipLink: posts the full cash received for an overpaid invoice, one line per payment and no adjustment line', async () => {
    const ctx = await setup({
      flow: 'SHIPLINK',
      openBalance: '11.40',
      rows: [
        baseRow({
          PaymentSerial: 'PS-1',
          'PaymentNet Total': '12',
          InvoiceNumber: '000014564/Inv-SH',
        }),
      ],
    });
    const job = ctx.store.records.get(ctx.jobId)!;
    expect(job).toMatchObject({ status: 'PREVIEWED', canSubmit: true });

    const calls = ctx.dataBatchService.createAsync.mock
      .calls as unknown as unknown[][];
    const rows = calls[0][4] as Record<string, unknown>[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      INVOICE: '000014564/Inv-SH',
      CREDITAMOUNT: 12,
      DEBITAMOUNT: 0,
      CURRENCYCODE: 'EGP',
      ACCOUNTTYPE: 'Cust',
    });
    const lines = calls[0][5] as { GetErrors: () => string[] }[];
    expect(lines.flatMap((line) => line.GetErrors())).toEqual([]);
  });

  it('ShipLink: 1568.00 received for 1567.50 open is previewed as 1567.50 applied and 0.50 left on the receipt', async () => {
    const ctx = await setup({
      flow: 'SHIPLINK',
      openBalance: '1567.50',
      rows: [
        baseRow({
          PaymentSerial: 'PS-1',
          'PaymentNet Total': '1568.00',
          InvoiceNumber: '000018330/Inv-SH',
        }),
      ],
    });
    expect(ctx.store.records.get(ctx.jobId)).toMatchObject({
      status: 'PREVIEWED',
      canSubmit: true,
      batchId: 'batch-1',
    });
    const page = await ctx.service.getLinesByBatch('batch-1', USER, 1, 50);
    expect(page.items[0].settlement).toMatchObject({
      kind: 'OVERPAYMENT',
      paymentCurrency: 'EGP',
      paymentTotal: '1568.00',
      openBalance: '1567.50',
      applied: '1567.50',
      invoiceRemaining: '0.00',
      receiptExcess: '0.50',
      rate: null,
    });
    expect(batchRows(ctx)[0]).toMatchObject({
      CREDITAMOUNT: 1568,
      CURRENCYCODE: 'EGP',
      EXCHANGERATE: 0,
    });
  });

  it('ShipLink: a USD receipt for a USD invoice carries the D365 payment-date rate instead of a defaulted one', async () => {
    const ctx = await setup({
      flow: 'SHIPLINK',
      invoiceCurrency: 'USD',
      openBalance: '11.40',
      rows: [
        baseRow({
          PaymentSerial: 'PS-1',
          'PaymentNet Total': '12',
          PaymentCurrency: 'USD',
          InvoiceNumber: '000016074/Inv-SH',
        }),
      ],
    });
    expect(ctx.store.records.get(ctx.jobId)).toMatchObject({ canSubmit: true });
    expect(batchRows(ctx)[0]).toMatchObject({
      CREDITAMOUNT: 12,
      CURRENCYCODE: 'USD',
      EXCHANGERATE: 4875,
    });
    expect(ctx.rates.resolve).toHaveBeenCalledWith('m-p', [
      {
        invoiceNumber: '000016074/Inv-SH',
        paymentCurrency: 'USD',
        invoiceCurrency: 'USD',
        date: '2026-07-15',
      },
    ]);
  });

  it('ShipLink: a USD receipt is blocked, not posted at 1:1, when D365 has no USD rate for the payment date', async () => {
    const ctx = await setup({
      flow: 'SHIPLINK',
      invoiceCurrency: 'USD',
      openBalance: '12',
      rates: [],
      rows: [
        baseRow({
          PaymentSerial: 'PS-1',
          'PaymentNet Total': '12',
          PaymentCurrency: 'USD',
          InvoiceNumber: '000016074/Inv-SH',
        }),
      ],
    });
    expect(ctx.store.records.get(ctx.jobId)).toMatchObject({
      canSubmit: false,
    });
    const page = await ctx.service.getLinesByBatch('batch-1', USER, 1, 50);
    expect(page.items[0].errors).toContain(
      'exchange rate: D365 has no Default exchange rate between USD and EGP valid on 2026-07-15',
    );
  });

  describe('ShipLink cross-currency receipts', () => {
    const previous = process.env.SHIPLINK_CROSS_CURRENCY_ENABLED;
    afterEach(() => {
      if (previous === undefined)
        delete process.env.SHIPLINK_CROSS_CURRENCY_ENABLED;
      else process.env.SHIPLINK_CROSS_CURRENCY_ENABLED = previous;
    });
    const egpForUsd = (amount: string) => ({
      flow: 'SHIPLINK' as const,
      invoiceCurrency: 'USD',
      openBalance: '10',
      rows: [
        baseRow({
          PaymentSerial: 'PS-1',
          'PaymentNet Total': amount,
          PaymentCurrency: 'EGP',
          InvoiceNumber: '000013639/Inv-SH',
        }),
      ],
    });

    it('are blocked while SHIPLINK_CROSS_CURRENCY_ENABLED is off', async () => {
      delete process.env.SHIPLINK_CROSS_CURRENCY_ENABLED;
      const ctx = await setup(egpForUsd('520'));
      expect(ctx.store.records.get(ctx.jobId)).toMatchObject({
        canSubmit: false,
      });
      const page = await ctx.service.getLinesByBatch('batch-1', USER, 1, 50);
      expect(page.items[0].errors.join(' ')).toMatch(
        /payment currency EGP differs from invoice currency USD/,
      );
    });

    it('post the cash received in EGP and preview USD 10 applied with EGP 32.50 left on the receipt', async () => {
      process.env.SHIPLINK_CROSS_CURRENCY_ENABLED = 'true';
      const ctx = await setup(egpForUsd('520'));
      expect(ctx.store.records.get(ctx.jobId)).toMatchObject({
        canSubmit: true,
      });
      expect(batchRows(ctx)).toEqual([
        expect.objectContaining({
          INVOICE: '000013639/Inv-SH',
          CREDITAMOUNT: 520,
          DEBITAMOUNT: 0,
          CURRENCYCODE: 'EGP',
          EXCHANGERATE: 0,
          ACCOUNTTYPE: 'Cust',
        }),
      ]);
      const page = await ctx.service.getLinesByBatch('batch-1', USER, 1, 50);
      expect(page.items[0].settlement).toMatchObject({
        kind: 'OVERPAYMENT',
        paymentTotal: '520.00',
        paymentCurrency: 'EGP',
        invoiceCurrency: 'USD',
        openBalance: '10.00',
        paymentInInvoiceCurrency: '10.67',
        applied: '10.00',
        invoiceRemaining: '0.00',
        receiptExcess: '32.50',
        rate: { crossRate: '0.0205128205', effectiveDate: '2026-07-15' },
      });
    });

    it('preview a cross-currency partial payment with the remainder open on the invoice', async () => {
      process.env.SHIPLINK_CROSS_CURRENCY_ENABLED = 'true';
      const ctx = await setup(egpForUsd('300'));
      const page = await ctx.service.getLinesByBatch('batch-1', USER, 1, 50);
      expect(page.items[0].settlement).toMatchObject({
        kind: 'PARTIAL',
        applied: '6.15',
        invoiceRemaining: '3.85',
        receiptExcess: '0.00',
      });
    });

    it('refuse to submit when the rate changed in D365 after review', async () => {
      process.env.SHIPLINK_CROSS_CURRENCY_ENABLED = 'true';
      const ctx = await setup(egpForUsd('300'));
      ctx.rates.resolve.mockImplementation(((
        _c: string,
        requests: {
          paymentCurrency: string;
          invoiceCurrency: string;
          date: string;
        }[],
      ) =>
        Promise.resolve(
          new Map(
            requests.map((r) => [
              conversionKey(r.paymentCurrency, r.invoiceCurrency, r.date),
              buildConversion({
                ...r,
                accountingCurrency: 'EGP',
                rateType: 'Default',
                rows: [{ ...JULY_RATES[0], Rate: 49 }],
              }),
            ]),
          ),
        )) as never);
      await ctx.service.submit(ctx.jobId, ctx.buffer, USER);
      await waitFor(
        () => ctx.store.records.get(ctx.jobId)?.status === 'PREVIEWED',
      );
      expect(ctx.store.records.get(ctx.jobId)?.lastError).toMatch(
        /changed since review/,
      );
      expect(ctx.commandBus.execute).not.toHaveBeenCalled();
    });
  });

  describe('ShipLink EUR receipt for a USD invoice', () => {
    const previous = process.env.SHIPLINK_CROSS_CURRENCY_ENABLED;
    beforeEach(() => {
      process.env.SHIPLINK_CROSS_CURRENCY_ENABLED = 'true';
    });
    afterEach(() => {
      if (previous === undefined)
        delete process.env.SHIPLINK_CROSS_CURRENCY_ENABLED;
      else process.env.SHIPLINK_CROSS_CURRENCY_ENABLED = previous;
    });
    /** July 2026 Default rates: 1 EUR = 55 EGP, 1 USD = 50 EGP (1 EUR = 1.10 USD). */
    const EUR_USD_RATES: D365RateRow[] = [
      { ...JULY_RATES[0], FromCurrency: 'EUR', Rate: 55 },
      { ...JULY_RATES[0], FromCurrency: 'USD', Rate: 50 },
    ];
    const eurForUsd = (eur: string, amountMst = '5280') => ({
      flow: 'SHIPLINK' as const,
      invoiceCurrency: 'USD',
      openBalance: '110',
      rates: EUR_USD_RATES,
      booking: { amountCur: '110', amountMst },
      rows: [
        baseRow({
          PaymentSerial: 'PS-1',
          'PaymentNet Total': eur,
          PaymentCurrency: 'EUR',
          InvoiceNumber: '000020001/OF-SH',
        }),
      ],
    });
    const preview = async (ctx: Awaited<ReturnType<typeof setup>>) =>
      (await ctx.service.getLinesByBatch('batch-1', USER, 1, 50)).items[0];

    it.each([
      ['100', 'EXACT', '110.00', '0.00', '0.00', '220.00'],
      ['90', 'PARTIAL', '99.00', '11.00', '0.00', '198.00'],
      ['110', 'OVERPAYMENT', '110.00', '0.00', '10.00', '220.00'],
    ])(
      'EUR %s: one EUR receipt line at 55.00, previewed as %s (USD %s applied, USD %s open, EUR %s on the receipt, EGP %s gain)',
      async (eur, kind, applied, remaining, excess, fx) => {
        const ctx = await setup(eurForUsd(eur));
        expect(ctx.store.records.get(ctx.jobId)).toMatchObject({
          canSubmit: true,
        });
        // The outgoing payload is the receipt only: the EUR received, at the
        // EUR payment-date rate, against the USD invoice. No intermediate line.
        expect(batchRows(ctx)).toEqual([
          expect.objectContaining({
            INVOICE: '000020001/OF-SH',
            ACCOUNTTYPE: 'Cust',
            CREDITAMOUNT: Number(eur),
            DEBITAMOUNT: 0,
            CURRENCYCODE: 'EUR',
            EXCHANGERATE: 5500,
          }),
        ]);
        const line = await preview(ctx);
        expect(line.settlement).toMatchObject({
          kind,
          paymentCurrency: 'EUR',
          paymentTotal: Number(eur).toFixed(2),
          invoiceCurrency: 'USD',
          openBalance: '110.00',
          applied,
          invoiceRemaining: remaining,
          receiptExcess: excess,
          rate: {
            crossRate: '1.1',
            paymentToAccounting: '55',
            invoiceToAccounting: '50',
            accountingCurrency: 'EGP',
            rateType: 'Default',
            effectiveDate: '2026-07-15',
          },
          accounting: { realizedFx: fx, direction: 'GAIN' },
        });
        expect(line.warnings.join(' ')).toMatch(
          new RegExp(
            `realized exchange gain of ${fx} EGP .* the upload carries no exchange-difference line`,
          ),
        );
      },
    );

    it('previews an EGP 220 loss for an invoice booked at 52.00', async () => {
      const ctx = await setup(eurForUsd('100', '5720'));
      expect((await preview(ctx)).settlement?.accounting).toMatchObject({
        appliedAtPaymentRate: '5500.00',
        appliedAtBookedRate: '5720.00',
        realizedFx: '-220.00',
        direction: 'LOSS',
      });
    });

    it('blocks the row, naming the missing rate, when D365 has no EUR rate for the payment date', async () => {
      const ctx = await setup({
        ...eurForUsd('100'),
        rates: [EUR_USD_RATES[1]],
      });
      expect(ctx.store.records.get(ctx.jobId)).toMatchObject({
        canSubmit: false,
      });
      expect((await preview(ctx)).errors).toContain(
        'exchange rate: D365 has no Default exchange rate between EUR and EGP valid on 2026-07-15',
      );
    });

    it('refuses to submit when the open balance changed in D365 after review', async () => {
      const ctx = await setup(eurForUsd('100'));
      const lookup = ctx.state.lookup;
      ctx.state.lookup = (invoice) => {
        const result = lookup(invoice);
        if (result.status === 'FOUND') {
          result.metadata.openBalance = parseDecimalToMicro('60');
        }
        return result;
      };
      await ctx.service.submit(ctx.jobId, ctx.buffer, USER);
      await waitFor(
        () => ctx.store.records.get(ctx.jobId)?.status === 'PREVIEWED',
      );
      expect(ctx.store.records.get(ctx.jobId)?.lastError).toMatch(
        /changed since review/,
      );
      expect(ctx.commandBus.execute).not.toHaveBeenCalled();
    });
  });

  it('Yard: the same overpaid invoice stays blocked', async () => {
    const ctx = await setup({
      openBalance: '11.40',
      rows: [
        baseRow({
          PaymentSerial: 'PS-1',
          'PaymentNet Total': '12',
          InvoiceNumber: '000014564/Inv-SH',
        }),
      ],
    });
    expect(ctx.store.records.get(ctx.jobId)).toMatchObject({
      canSubmit: false,
    });
  });

  it('marks SUBMIT_FAILED when queueing fails, and a retry re-queues the same batch', async () => {
    const ctx = await setup();
    ctx.commandBus.execute.mockImplementationOnce(() =>
      Promise.reject(new Error('queue unavailable')),
    );
    await ctx.service.submit(ctx.jobId, ctx.buffer, USER);
    await waitFor(
      () => ctx.store.records.get(ctx.jobId)?.status === 'SUBMIT_FAILED',
    );
    expect(ctx.store.records.get(ctx.jobId)?.batchId).toBe('batch-1');

    await ctx.service.submit(ctx.jobId, ctx.buffer, USER);
    await waitFor(() => ctx.store.records.get(ctx.jobId)?.status === 'QUEUED');
    expect(ctx.dataBatchService.createAsync).toHaveBeenCalledTimes(1);
    expect(ctx.commandBus.execute).toHaveBeenCalledTimes(2);
    expect(
      (ctx.commandBus.execute.mock.calls[1][0] as PostCashBatchToDFOCommand)
        .batchId,
    ).toBe('batch-1');
  });

  it('re-queues a batch left in BATCH_CREATED by an interrupted submit, without creating another batch', async () => {
    const ctx = await setup();
    ctx.store.records.get(ctx.jobId)!.status = 'BATCH_CREATED';
    ctx.store.records.get(ctx.jobId)!.batchId = 'batch-1';
    await ctx.service.submit(ctx.jobId, ctx.buffer, USER);
    await waitFor(() => ctx.store.records.get(ctx.jobId)?.status === 'QUEUED');
    expect(ctx.dataBatchService.createAsync).toHaveBeenCalledTimes(1);
    expect(ctx.commandBus.execute).toHaveBeenCalledTimes(1);
  });

  it('reports RECONCILE_REQUIRED for a submit stuck in SUBMITTING with no batch, and refuses to submit it', async () => {
    const ctx = await setup();
    const record = ctx.store.records.get(ctx.jobId)!;
    record.status = 'SUBMITTING';
    record.batchId = null;
    record.updatedAt = new Date(Date.now() - YARD_INVOICE_STALE_MS - 60_000);
    expect((await ctx.service.getJob(ctx.jobId, USER)).status).toBe(
      'RECONCILE_REQUIRED',
    );
    await expect(
      ctx.service.submit(ctx.jobId, ctx.buffer, USER),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(ctx.dataBatchService.createAsync).toHaveBeenCalledTimes(1);
  });

  it('shows POSTED per invoice only when the batch reports Posted with no errors, and never settlement', async () => {
    const ctx = await setup({ pollBatchStatus: DataBatchStatus.Posted });
    await ctx.service.submit(ctx.jobId, ctx.buffer, USER);
    await waitFor(() => ctx.store.records.get(ctx.jobId)?.status === 'QUEUED');
    const page = await ctx.service.getLines(ctx.jobId, USER, 1, 10);
    expect(page.items.every((item) => item.outcome === 'POSTED')).toBe(true);
    const job = await ctx.service.getJob(ctx.jobId, USER);
    expect(job).toMatchObject({
      batchStatus: 'Posted',
      settlement: 'NOT_SETTLED_UNMARKED',
    });
  });

  it('enforces ownership: another user is forbidden, an administrator is allowed', async () => {
    const ctx = await setup();
    await expect(
      ctx.service.getJob(ctx.jobId, { id: 'someone-else', role: 'user' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      ctx.service.getJob(ctx.jobId, { id: 'admin-9', role: 'ADMIN' }),
    ).resolves.toMatchObject({ jobId: ctx.jobId });
    await expect(
      ctx.service.submit(ctx.jobId, ctx.buffer, {
        id: 'someone-else',
        role: 'user',
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(ctx.dataBatchService.createAsync).toHaveBeenCalledTimes(1);
  });

  it('returns NotFound for an unknown job', async () => {
    const ctx = await setup();
    await expect(ctx.service.getJob('missing', USER)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});
