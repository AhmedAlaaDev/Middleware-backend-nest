import { CREDIT_NOTE_SETTLEMENT_SAFE_TYPE } from '@/modules/cash/credit-note-settlement/credit-note-settlement.constants';
import { CashEntryDynDataModel } from '@/modules/cash/models/cash-entry-dyn-data.model';
import {
  IDataEnhancedRecord,
  IEnhancedRecordPosition,
} from '@/modules/data-batch/interfaces/data-enhanced-record.interface';

/**
 * Largest Cash In journal posted as one job group. A group is stored as one MongoDB
 * document, and MongoDB refuses a document over 16 MB, so a larger journal is split.
 * Project rule: at most 1,000 lines per batch.
 */
export const CASH_IN_MAX_LINES_PER_JOURNAL = 1000;

type CashRecord = IDataEnhancedRecord<CashEntryDynDataModel>;

export interface SplitCashInJournals {
  journals: Map<string, CashRecord[]>;
  /** Records whose stored journal number and line number must be rewritten. */
  positions: IEnhancedRecordPosition[];
}

/**
 * Splits every Cash In journal over the line limit into parts, each with its own
 * planned journal number: the Finance journal mapping, the enhanced download and the
 * settlement steps all find a record's journal by that number and line. Each Cash In
 * line carries its own offset account, so it balances alone and no voucher is split.
 * Credit note settlement pairs share one voucher (offset-less), so a journal that
 * contains them is never split.
 */
export function splitCashInJournals(
  journals: Map<string, CashRecord[]>,
  maxLines: number,
): SplitCashInJournals {
  const result = new Map<string, CashRecord[]>();
  const positions: IEnhancedRecordPosition[] = [];
  const takenNumbers = new Set(journals.keys());

  for (const [journalNumber, records] of journals) {
    if (records.length <= maxLines || sharesVoucher(records)) {
      result.set(journalNumber, records);
      continue;
    }

    let suffix = 1;
    for (let start = 0; start < records.length; start += maxLines) {
      let partNumber = journalNumber;
      if (start > 0) {
        do {
          partNumber = `${journalNumber}-P${++suffix}`;
        } while (takenNumbers.has(partNumber));
        takenNumbers.add(partNumber);
      }

      const part = records.slice(start, start + maxLines).map((record, i) => {
        const position = {
          recordId: record.id,
          journalBatchNumber: partNumber,
          lineNumber: i + 1,
        };
        positions.push(position);
        return {
          ...record,
          data: {
            ...record.data,
            JournalBatchNumber: position.journalBatchNumber,
            LineNumber: position.lineNumber,
          } as CashEntryDynDataModel,
        };
      });
      result.set(partNumber, part);
    }
  }

  return { journals: result, positions };
}

function sharesVoucher(records: CashRecord[]): boolean {
  return records.some(
    (record) =>
      String(record.data.SafeType ?? '').trim() ===
      CREDIT_NOTE_SETTLEMENT_SAFE_TYPE,
  );
}

/** Number of Finance journals that posting these Cash In lines will create. */
export function countCashInJournals(lines: CashEntryDynDataModel[]): number {
  const journals = new Map<string, CashRecord[]>();
  for (const data of lines) {
    const journalNumber = String(data.JournalBatchNumber ?? '').trim();
    if (!journalNumber) continue;
    const records = journals.get(journalNumber) ?? [];
    records.push({ data } as CashRecord);
    journals.set(journalNumber, records);
  }
  return splitCashInJournals(journals, CASH_IN_MAX_LINES_PER_JOURNAL).journals
    .size;
}
