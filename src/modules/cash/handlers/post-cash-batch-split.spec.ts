import { PostCashBatchToDFOHandler } from './post-cash-batch-to-dfo.handler';

import { PostCashBatchToDFOCommand } from '@/modules/cash/commands';
import { CREDIT_NOTE_SETTLEMENT_SAFE_TYPE } from '@/modules/cash/credit-note-settlement/credit-note-settlement.constants';
import { CashJournalRoutingService } from '@/modules/cash/services/cash-journal-routing.service';
import {
  DataBatchStatus,
  EntryProcessorTypes,
} from '@/modules/data-batch/enums/data-batch.enum';
import { DataBatchService } from '@/modules/data-batch/services/data-batch.service';

interface StoredDoc {
  _id: string;
  data: Record<string, unknown>;
}

interface QueuedGroup {
  header: { JournalBatchNumber: string };
  lines: Array<{ LineNumber: number; customLineApiBody: unknown }>;
}

function storedLines(
  count: number,
  options: { safeType?: string; journal?: string; from?: number } = {},
): StoredDoc[] {
  const {
    safeType = 'Customer Collection',
    journal = 'JN-6B08',
    from = 1,
  } = options;
  return Array.from({ length: count }, (_, i) => ({
    _id: `${journal}-${from + i}`,
    data: {
      JournalBatchNumber: journal,
      JournalName: 'Cust-Pay',
      Description: 'Yard receipt',
      LineNumber: from + i,
      SafeType: safeType,
      TransactionDate: '2026-07-01',
      AccountType: 'Cust',
      AccountDisplayValue: '101000172',
      OffsetAccountType: 'Petty cash',
      OffsetAccountDisplayValue: 'Yard Eagle EG',
      CurrencyCode: 'EGP',
      CreditAmount: 10,
      Invoice: `INV-${from + i}`,
    },
  }));
}

/** Runs a post against an in-memory batch and captures what would be queued. */
function setup(docs: StoredDoc[], queueError?: Error) {
  const queued: QueuedGroup[][] = [];
  const statuses: DataBatchStatus[] = [];
  const expectedGroupCounts: number[] = [];
  const dataBatchService = {
    getByIdAsync: () =>
      Promise.resolve({
        id: 'batch-1',
        company: 'm-p',
        status: DataBatchStatus.PendingPosting,
        entryProcessorType: EntryProcessorTypes.CashInYard,
        errorCount: 0,
      }),
    getEnhancedRecordsStream: () =>
      Promise.resolve(
        (async function* () {
          for (const doc of docs) yield await Promise.resolve(doc);
        })(),
      ),
    updateEnhancedRecordPositionsAsync: (
      positions: Array<{
        recordId: string;
        journalBatchNumber: string;
        lineNumber: number;
      }>,
    ) => {
      for (const position of positions) {
        const doc = docs.find((d) => d._id === position.recordId)!;
        doc.data = {
          ...doc.data,
          JournalBatchNumber: position.journalBatchNumber,
          LineNumber: position.lineNumber,
        };
      }
      return Promise.resolve();
    },
    updateStatusAsync: (_id: string, status: DataBatchStatus) => {
      statuses.push(status);
      return Promise.resolve();
    },
    clearDfoPostingErrorsAsync: () => Promise.resolve(),
    updateExpectedGroupCountAsync: (_id: string, count: number) => {
      expectedGroupCounts.push(count);
      return Promise.resolve();
    },
  };
  const queueService = {
    addDurableJob: (
      _queue: string,
      _name: string,
      _payload: unknown,
      groups: QueuedGroup[],
    ) => {
      if (queueError) return Promise.reject(queueError);
      queued.push(groups);
      return Promise.resolve({
        jobId: 'job-1',
        status: 'queued',
        message: 'queued',
      });
    },
  };
  const handler = new PostCashBatchToDFOHandler(
    dataBatchService as never,
    queueService as never,
    new CashJournalRoutingService(),
  );
  // Field validation is covered elsewhere; here only the split is under test.
  jest
    .spyOn(handler as never, 'validateCustomerPaymentJournals' as never)
    .mockImplementation((() => undefined) as never);
  const post = () => handler.execute(new PostCashBatchToDFOCommand('batch-1'));
  return { post, queued, statuses, docs, expectedGroupCounts };
}

const sizes = (groups: QueuedGroup[]) => groups.map((g) => g.lines.length);
const numbers = (groups: QueuedGroup[]) =>
  groups.map((g) => g.header.JournalBatchNumber);

describe('Cash In journal size limit', () => {
  it('splits 1,089 lines into 1,000 and 89 with their own journal numbers', async () => {
    const { post, queued } = setup(storedLines(1089));

    await post();

    expect(sizes(queued[0])).toEqual([1000, 89]);
    expect(numbers(queued[0])).toEqual(['JN-6B08', 'JN-6B08-P2']);
  });

  it('links every stored receipt to the journal and line it is posted on', async () => {
    const { post, queued, docs } = setup(storedLines(1089));

    await post();

    for (const group of queued[0]) {
      const records = docs.filter(
        (d) => d.data.JournalBatchNumber === group.header.JournalBatchNumber,
      );
      expect(records.map((d) => d.data.LineNumber)).toEqual(
        group.lines.map((line) => line.LineNumber),
      );
    }
    expect(docs[1000].data).toMatchObject({
      JournalBatchNumber: 'JN-6B08-P2',
      LineNumber: 1,
      Invoice: 'INV-1001',
    });
    expect(docs.reduce((sum, d) => sum + Number(d.data.CreditAmount), 0)).toBe(
      10890,
    );
  });

  it('shows two journals on a batch stored with a count of one', async () => {
    const { post, expectedGroupCounts } = setup(storedLines(1089));

    await post();

    expect(expectedGroupCounts).toEqual([2]);
  });

  it.each([
    [EntryProcessorTypes.CashInYard, 'Customer Collection', 1089, 2],
    [EntryProcessorTypes.CashInYard, 'Customer Collection', 1000, 1],
    [
      EntryProcessorTypes.CashInCreditNoteSettlement,
      CREDIT_NOTE_SETTLEMENT_SAFE_TYPE,
      1200,
      1,
    ],
    [EntryProcessorTypes.CashOutFreight, 'Vendor Payment', 1089, 1],
  ])(
    'counts the journals at upload for %s / %s with %i lines',
    (type, safeType, lines, expected) => {
      const service = DataBatchService.prototype as unknown as {
        calculateExpectedGroupCount: (...args: unknown[]) => number;
        getExpectedGroupKey: unknown;
      };

      const count = service.calculateExpectedGroupCount.call(
        service,
        type,
        storedLines(lines, { safeType }).map((doc) => doc.data),
      );

      expect(count).toBe(expected);
    },
  );

  it('keeps both Finance journals in the batch record', async () => {
    const { post, queued } = setup(storedLines(1089));
    await post();
    let batch: { dfoJournalMappings?: unknown[] } = {};
    const store = {
      getByIdAsync: () => Promise.resolve(batch),
      dataBatchRepo: {
        updateOne: (_id: string, update: typeof batch) => {
          batch = { ...batch, ...update };
          return Promise.resolve();
        },
      },
    };

    for (const [index, planned] of numbers(queued[0]).entries()) {
      await DataBatchService.prototype.upsertDfoJournalMappingAsync.call(
        store,
        'batch-1',
        {
          plannedJournalBatchNumber: planned,
          financeJournalBatchNumber: `Mesco-${index + 1}`,
        },
      );
    }

    expect(batch.dfoJournalMappings).toHaveLength(2);
  });

  it('does not reuse a journal number the batch already has', async () => {
    const { post, queued } = setup([
      ...storedLines(2001),
      ...storedLines(3, { journal: 'JN-6B08-P2' }),
    ]);

    await post();

    expect(sizes(queued[0])).toEqual([1000, 1000, 1, 3]);
    expect(new Set(numbers(queued[0])).size).toBe(4);
  });

  it('queues the same journals when a failed submission is posted again', async () => {
    const docs = storedLines(1089);
    const failed = setup(docs, new Error('redis down'));
    await expect(failed.post()).rejects.toThrow('redis down');
    expect(failed.statuses.at(-1)).toBe(DataBatchStatus.PendingPosting);

    const retry = setup(docs);
    await retry.post();

    expect(sizes(retry.queued[0])).toEqual([1000, 89]);
    expect(numbers(retry.queued[0])).toEqual(['JN-6B08', 'JN-6B08-P2']);
  });

  it.each([500, 1000])(
    'leaves a journal of %i lines and its records unchanged',
    async (count) => {
      const { post, queued, docs } = setup(storedLines(count));
      const before = docs.map((d) => d.data);

      await post();

      expect(sizes(queued[0])).toEqual([count]);
      expect(numbers(queued[0])).toEqual(['JN-6B08']);
      docs.forEach((d, i) => expect(d.data).toBe(before[i]));
    },
  );

  it('never splits a credit note settlement batch, whose pairs share one voucher', async () => {
    const { post, queued } = setup(
      storedLines(1200, { safeType: CREDIT_NOTE_SETTLEMENT_SAFE_TYPE }),
    );
    // The live D365 recheck for this batch type is not wired in this test.
    await post();

    expect(sizes(queued[0])).toEqual([1200]);
  });
});
