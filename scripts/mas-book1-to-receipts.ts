/* eslint-disable no-console */
/**
 * Converts the MAS yard invoice register ("Book1.xlsx", sheet "Sheet1", Arabic headers)
 * into the MAS cash receipts template version 3 (sheets "Receipts" and "Revenue Types").
 *
 * Use this ONLY for the direct cash revenue flow (Cash In, revenue credited on receipt).
 * If the invoices are uploaded through Accounts Receivable first, do not also upload
 * these receipts: revenue would be counted twice. See mas-book1-to-ar-yard.ts.
 *
 * Output (in --out):
 *   1-MAS-Receipts-IN-stage1.xlsx     Revenue Type "In". Mapping is evidenced (journal 271).
 *   2-MAS-Receipts-OTHER-stage2.xlsx  Every other revenue type. Finance fills the mapping first.
 *   MAS-Book1-held-and-reconciliation.xlsx
 *                                     Rows kept out of both files, why, and the reconciliation.
 *
 * Nothing is sent anywhere.
 *
 * Run from the backend folder:
 *   npx ts-node --transpile-only -r tsconfig-paths/register scripts/mas-book1-to-receipts.ts \
 *     [--in <Book1.xlsx>] [--out <dir>] [--cash <D365 petty-cash ID>] [--include-suspects]
 */
import { mkdirSync } from 'fs';
import { join, resolve } from 'path';

import ExcelJS from 'exceljs';

import { buildMasReceiptsTemplate } from '../src/modules/cash/mas-revenue/mas-receipts-template';
import {
  MAS_RECEIPTS_SHEET_NAME,
  MAS_REVENUE_TYPES_SHEET_NAME,
} from '../src/modules/cash/mas-revenue/mas-receipts-template.constants';

import {
  findInvalid,
  findSuspectDuplicates,
  fmt,
  isCreditRow,
  isoDay,
  money,
  norm,
  pairCreditNote,
  readBook1,
  type Held,
  type HeldReason,
  type SourceRow,
} from './lib/mas-book1-source';

const FIRST_DATA_ROW = 5;

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function classify(rows: SourceRow[], includeSuspects: boolean): Held[] {
  const held: Held[] = [];
  const heldRows = new Set<number>();
  const isHeld = (r: SourceRow): boolean => heldRows.has(r.row);
  const hold = (h: Held): void => {
    if (heldRows.has(h.source.row)) return;
    heldRows.add(h.source.row);
    held.push(h);
  };

  // 1. Rows that cannot be posted as written.
  findInvalid(rows).forEach(hold);

  // 2. Credit notes are not supported by Cash In. Each is held with the original line it
  //    reverses, so the net is zero.
  for (const credit of rows.filter((r) => !isHeld(r) && isCreditRow(r))) {
    hold({
      source: credit,
      reason: 'CREDIT_NOTE',
      detail: 'negative amount; Cash In only takes money received',
    });
    const { target, candidates } = pairCreditNote(credit, rows, isHeld);
    if (target) {
      hold({
        source: target,
        reason: 'CREDIT_NOTE_TARGET',
        detail:
          `reversed by the credit note on Book1 row ${credit.row} (invoice ${credit.invoice}); ` +
          `${candidates} line(s) matched, the latest was taken`,
      });
    }
  }

  // 3. The same container billed twice for the same event.
  if (!includeSuspects) findSuspectDuplicates(rows, isHeld).forEach(hold);
  return held;
}

const COLUMN = {
  date: 1,
  invoice: 2,
  customer: 3,
  revenueType: 4,
  cash: 5,
  value: 6,
  vat: 7,
  total: 8,
  containerType: 9,
  container: 10,
  bl: 11,
  seaLine: 12,
  taxCard: 13,
} as const;

const NEEDS_FINANCE = 'FFFFF2CC';

async function writeReceipts(
  file: string,
  lines: SourceRow[],
  cash: string,
  mapping: 'in' | 'other',
): Promise<void> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(
    (await buildMasReceiptsTemplate()) as unknown as Parameters<
      typeof workbook.xlsx.load
    >[0],
  );
  const sheet = workbook.getWorksheet(MAS_RECEIPTS_SHEET_NAME);
  const types = workbook.getWorksheet(MAS_REVENUE_TYPES_SHEET_NAME);
  if (!sheet || !types) throw new Error('template sheets are missing');
  if (lines.length > 500) {
    throw new Error(
      `${lines.length} lines; the template is formatted for 500 rows. Split the file.`,
    );
  }

  lines.forEach((line, index) => {
    const row = sheet.getRow(FIRST_DATA_ROW + index);
    row.getCell(COLUMN.date).value = line.date;
    row.getCell(COLUMN.invoice).value = line.invoice;
    row.getCell(COLUMN.customer).value = line.customer;
    row.getCell(COLUMN.revenueType).value = line.levelB;
    row.getCell(COLUMN.cash).value = cash;
    row.getCell(COLUMN.value).value = money(line.valueMinor);
    row.getCell(COLUMN.vat).value = money(line.vatMinor);
    row.getCell(COLUMN.total).value = money(line.totalMinor);
    row.getCell(COLUMN.containerType).value = line.type || null;
    row.getCell(COLUMN.container).value = line.container || null;
    row.getCell(COLUMN.bl).value = line.bl || null;
    row.getCell(COLUMN.seaLine).value = line.seaLine || null;
    row.getCell(COLUMN.taxCard).value = line.taxCard || null;
  });

  if (mapping === 'other') {
    // The "In" row the template ships with is not used here. One row per revenue type
    // that appears in the lines; finance fills the yellow cells. Nothing is guessed.
    for (let c = 1; c <= 7; c += 1) {
      types.getRow(FIRST_DATA_ROW).getCell(c).value = null;
    }
    const distinct = [...new Set(lines.map((l) => l.levelB))];
    distinct.forEach((type, index) => {
      const row = types.getRow(FIRST_DATA_ROW + index);
      row.getCell(1).value = type;
      row.getCell(6).value = 'GL Journal';
      row.getCell(7).value =
        type.toUpperCase() === 'OUT'
          ? 'FINANCE TO FILL. Journal 271 (415701, yard gate fees) is a gate-in; confirm whether gate-out uses the same account.'
          : 'FINANCE TO FILL. No revenue account is evidenced for this type.';
      for (const c of [2, 3]) {
        row.getCell(c).fill = {
          type: 'pattern',
          pattern: 'solid',
          fgColor: { argb: NEEDS_FINANCE },
        };
      }
    });
  }
  await workbook.xlsx.writeFile(file);
}

async function writeReport(
  file: string,
  all: SourceRow[],
  skipped: number,
  held: Held[],
  stage1: SourceRow[],
  stage2: SourceRow[],
): Promise<Record<string, number>> {
  const sum = (
    rows: SourceRow[],
    key: 'valueMinor' | 'vatMinor' | 'totalMinor',
  ) => rows.reduce((acc, r) => acc + r[key], 0);
  const heldRows = held.map((h) => h.source);
  const totals = {
    book1Lines: all.length,
    book1Total: sum(all, 'totalMinor'),
    stage1Lines: stage1.length,
    stage1Total: sum(stage1, 'totalMinor'),
    stage2Lines: stage2.length,
    stage2Total: sum(stage2, 'totalMinor'),
    heldLines: held.length,
    heldTotal: sum(heldRows, 'totalMinor'),
  };
  if (
    totals.book1Total !==
    totals.stage1Total + totals.stage2Total + totals.heldTotal
  ) {
    throw new Error('reconciliation failed: stage 1 + stage 2 + held != Book1');
  }
  if (
    totals.book1Lines !==
    totals.stage1Lines + totals.stage2Lines + totals.heldLines
  ) {
    throw new Error('reconciliation failed: line counts differ');
  }

  const workbook = new ExcelJS.Workbook();
  const summary = workbook.addWorksheet('Reconciliation');
  summary.columns = [
    { header: 'Item', key: 'item', width: 48 },
    { header: 'Lines', key: 'lines', width: 10 },
    { header: 'Value', key: 'value', width: 16 },
    { header: 'VAT', key: 'vat', width: 14 },
    { header: 'Total', key: 'total', width: 16 },
  ];
  const addSummary = (item: string, rows: SourceRow[]) =>
    summary.addRow({
      item,
      lines: rows.length,
      value: money(sum(rows, 'valueMinor')),
      vat: money(sum(rows, 'vatMinor')),
      total: money(sum(rows, 'totalMinor')),
    });
  addSummary(`Book1 real lines (${skipped} placeholder rows ignored)`, all);
  addSummary('Stage 1 file: revenue type In', stage1);
  addSummary('Stage 2 file: all other revenue types', stage2);
  addSummary('Held (not in either file), net', heldRows);
  for (const reason of [
    'CREDIT_NOTE',
    'CREDIT_NOTE_TARGET',
    'SUSPECT_DUPLICATE',
    'INVALID',
  ] as HeldReason[]) {
    addSummary(
      `   held: ${reason}`,
      held.filter((h) => h.reason === reason).map((h) => h.source),
    );
  }
  summary.getRow(1).font = { bold: true };
  summary.getColumn('value').numFmt = '#,##0.00';
  summary.getColumn('vat').numFmt = '#,##0.00';
  summary.getColumn('total').numFmt = '#,##0.00';

  const sheet = workbook.addWorksheet('Held lines');
  sheet.columns = [
    { header: 'Book1 row', key: 'row', width: 10 },
    { header: 'Reason', key: 'reason', width: 22 },
    { header: 'Detail', key: 'detail', width: 90 },
    { header: 'Invoice', key: 'invoice', width: 10 },
    { header: 'Date', key: 'date', width: 12 },
    { header: 'Customer', key: 'customer', width: 36 },
    { header: 'Revenue type', key: 'type', width: 14 },
    { header: 'Container', key: 'container', width: 24 },
    { header: 'Value', key: 'value', width: 12 },
    { header: 'VAT', key: 'vat', width: 12 },
    { header: 'Total', key: 'total', width: 12 },
  ];
  for (const h of [...held].sort((a, b) => a.source.row - b.source.row)) {
    sheet.addRow({
      row: h.source.row,
      reason: h.reason,
      detail: h.detail,
      invoice: h.source.invoice,
      date: isoDay(h.source.date),
      customer: h.source.customer,
      type: h.source.levelB,
      container: h.source.container,
      value: money(h.source.valueMinor),
      vat: money(h.source.vatMinor),
      total: money(h.source.totalMinor),
    });
  }
  sheet.getRow(1).font = { bold: true };
  await workbook.xlsx.writeFile(file);
  return totals;
}

async function main(): Promise<void> {
  const input = resolve(
    arg('in') ?? 'E:\\OneDrive - MESCO\\Desktop\\mas\\Book1.xlsx',
  );
  const out = resolve(
    arg('out') ?? join(__dirname, '..', '..', 'output', 'mas-book1'),
  );
  const includeSuspects = process.argv.includes('--include-suspects');
  mkdirSync(out, { recursive: true });

  const { rows, skipped, sheet } = await readBook1(input);
  const treasuries = [...new Set(rows.map((r) => r.treasury))];
  const cash = arg('cash') ?? (treasuries.length === 1 ? treasuries[0] : '');
  if (!cash) {
    throw new Error(
      `the source has ${treasuries.length} treasuries (${treasuries.join(', ')}); pass --cash <D365 petty-cash ID>`,
    );
  }

  const held = classify(rows, includeSuspects);
  const heldRowNumbers = new Set(held.map((h) => h.source.row));
  const kept = rows.filter((r) => !heldRowNumbers.has(r.row));
  const stage1 = kept.filter((r) => norm(r.levelB) === 'IN');
  const stage2 = kept.filter((r) => norm(r.levelB) !== 'IN');

  // The middleware rejects an invoice number that appears twice in a file and one that
  // was submitted before, so every kept invoice number must be unique across both files.
  const seen = new Map<string, number>();
  for (const r of kept) {
    if (seen.has(r.invoice)) {
      throw new Error(
        `invoice ${r.invoice} is on Book1 rows ${seen.get(r.invoice)} and ${r.row}; resolve it before converting`,
      );
    }
    seen.set(r.invoice, r.row);
  }

  const f1 = join(out, '1-MAS-Receipts-IN-stage1.xlsx');
  const f2 = join(out, '2-MAS-Receipts-OTHER-stage2.xlsx');
  const f3 = join(out, 'MAS-Book1-held-and-reconciliation.xlsx');
  await writeReceipts(f1, stage1, cash, 'in');
  await writeReceipts(f2, stage2, cash, 'other');
  const totals = await writeReport(f3, rows, skipped, held, stage1, stage2);

  const byType: Record<string, number> = {};
  for (const r of stage2) byType[r.levelB] = (byType[r.levelB] ?? 0) + 1;
  console.log(
    JSON.stringify(
      {
        source: input,
        sheet,
        cashAccountWritten: cash,
        placeholderRowsIgnored: skipped,
        totals: Object.fromEntries(
          Object.entries(totals).map(([k, v]) => [
            k,
            k.endsWith('Total') ? fmt(v) : v,
          ]),
        ),
        stage2ByRevenueType: byType,
        held: held
          .sort((a, b) => a.source.row - b.source.row)
          .map(
            (h) =>
              `${h.source.row} ${h.reason} inv ${h.source.invoice}: ${h.detail}`,
          ),
        files: [f1, f2, f3],
      },
      null,
      2,
    ),
  );
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
