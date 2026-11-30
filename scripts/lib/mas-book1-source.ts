/**
 * Shared reader and classification rules for the MAS yard invoice register
 * ("Book1.xlsx", sheet "Sheet1", Arabic headers). Used by the converters in scripts/.
 * The source file is copied before it is read, because Excel may have it open.
 */
import { copyFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import ExcelJS from 'exceljs';

export const MAX_TEXT = 100; // customer + " - " + invoice, the middleware limit

const INPUT_HEADERS = {
  treasury: ['TREASURY'],
  date: ['التاريخ', 'DATE'],
  invoice: ['رقم الفاتورة', 'INVOICE NO'],
  value: ['القيمة', 'VALUE'],
  vat: ['الضريبة', 'VAT'],
  total: ['الاجمالي', 'TOTAL'],
  type: ['TYPE'],
  customer: ['DESCRIPTION', 'CUSTOMER'],
  taxCard: ['رقم البطاقة الضريبية'],
  container: ['رقم الحاوية'],
  bl: ['B/L'],
  permit: ['رقم الاذن'],
  levelB: ['LEVEL B'],
  seaLine: ['الخط الملاحي'],
  user: ['USER'],
} as const;

type Field = keyof typeof INPUT_HEADERS;

export interface SourceRow {
  row: number;
  treasury: string;
  date: Date;
  invoice: string;
  valueMinor: number;
  vatMinor: number;
  totalMinor: number;
  type: string;
  customer: string;
  taxCard: string;
  container: string;
  bl: string;
  permit: string;
  levelB: string;
  seaLine: string;
  user: string;
}

export type HeldReason =
  | 'CREDIT_NOTE'
  | 'CREDIT_NOTE_TARGET'
  | 'SUSPECT_DUPLICATE'
  | 'INVALID';

export interface Held {
  source: SourceRow;
  reason: HeldReason;
  detail: string;
}

export const norm = (value: unknown): string =>
  (typeof value === 'string' || typeof value === 'number' ? String(value) : '')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase();

function cellValue(cell: ExcelJS.Cell): unknown {
  const v = cell.value as unknown;
  if (v && typeof v === 'object' && !(v instanceof Date)) {
    const o = v as { result?: unknown; richText?: Array<{ text: string }> };
    if (o.richText) return o.richText.map((part) => part.text).join('');
    if ('result' in o) return o.result;
  }
  return v;
}

const text = (cell: ExcelJS.Cell): string => {
  const v = cellValue(cell);
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v !== 'string' && typeof v !== 'number') return '';
  return String(v).replace(/\s+/g, ' ').trim();
};

function minor(cell: ExcelJS.Cell): number | null {
  const v = cellValue(cell);
  if (v === null || v === undefined || v === '') return null;
  const n =
    typeof v === 'number'
      ? v
      : typeof v === 'string'
        ? Number(v.replace(/,/g, ''))
        : NaN;
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}

function utcDate(cell: ExcelJS.Cell): Date | null {
  const v = cellValue(cell);
  if (v instanceof Date) {
    return new Date(
      Date.UTC(v.getUTCFullYear(), v.getUTCMonth(), v.getUTCDate()),
    );
  }
  if (typeof v === 'number' && v > 20000) {
    return new Date(Date.UTC(1899, 11, 30) + Math.round(v) * 86_400_000);
  }
  return null;
}

export const money = (minorUnits: number): number => minorUnits / 100;
export const fmt = (minorUnits: number): string =>
  (minorUnits / 100).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
export const isoDay = (d: Date): string => d.toISOString().slice(0, 10);

const containerKey = (c: string): string => norm(c);
const ISO_CONTAINER = /^[A-Z]{4}\d{7}$/;

export async function readBook1(path: string): Promise<{
  rows: SourceRow[];
  skipped: number;
  sheet: string;
}> {
  const copy = join(tmpdir(), `mas-book1-${Date.now()}.xlsx`);
  copyFileSync(path, copy);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(copy);
  const sheet = workbook.getWorksheet('Sheet1') ?? workbook.worksheets[0];
  if (!sheet) throw new Error('the workbook has no sheet');

  const columns = {} as Record<Field, number>;
  sheet.getRow(1).eachCell({ includeEmpty: false }, (cell, column) => {
    const header = norm(text(cell));
    for (const field of Object.keys(INPUT_HEADERS) as Field[]) {
      if ((INPUT_HEADERS[field] as readonly string[]).includes(header)) {
        if (columns[field] !== undefined) {
          throw new Error(`header "${header}" appears more than once`);
        }
        columns[field] = column;
      }
    }
  });
  const missing = (Object.keys(INPUT_HEADERS) as Field[]).filter(
    (field) => columns[field] === undefined,
  );
  if (missing.length > 0) {
    throw new Error(`header(s) not found in row 1: ${missing.join(', ')}`);
  }

  const rows: SourceRow[] = [];
  let skipped = 0;
  for (let r = 2; r <= sheet.rowCount; r += 1) {
    const row = sheet.getRow(r);
    const get = (field: Field) => row.getCell(columns[field]);
    const date = utcDate(get('date'));
    const invoice = text(get('invoice'));
    // A real receipt has a date and an invoice number. Placeholders and stray
    // type-only rows have neither, and are counted but not converted.
    if (!date || !invoice) {
      skipped += 1;
      continue;
    }
    rows.push({
      row: r,
      treasury: text(get('treasury')),
      date,
      invoice,
      valueMinor: minor(get('value')) ?? 0,
      vatMinor: minor(get('vat')) ?? 0,
      totalMinor: minor(get('total')) ?? 0,
      type: text(get('type')),
      customer: text(get('customer')),
      taxCard: text(get('taxCard')),
      container: text(get('container')),
      bl: text(get('bl')),
      permit: text(get('permit')),
      levelB: text(get('levelB')),
      seaLine: text(get('seaLine')),
      user: text(get('user')),
    });
  }
  return { rows, skipped, sheet: sheet.name };
}

/**
 * One name per tax number, so a customer is created once with a stable name. The most
 * frequent spelling wins; a tie keeps the one seen first.
 */
export function canonicalCustomerNames(rows: SourceRow[]): Map<
  string,
  {
    name: string;
    variants: string[];
    lines: number;
    totalMinor: number;
  }
> {
  const byTax = new Map<string, SourceRow[]>();
  for (const r of rows) {
    byTax.set(r.taxCard, [...(byTax.get(r.taxCard) ?? []), r]);
  }
  const result = new Map<
    string,
    { name: string; variants: string[]; lines: number; totalMinor: number }
  >();
  for (const [tax, list] of byTax) {
    const counts = new Map<string, number>();
    for (const r of list) {
      counts.set(r.customer, (counts.get(r.customer) ?? 0) + 1);
    }
    const ordered = [...counts.entries()].sort((a, b) => b[1] - a[1]);
    result.set(tax, {
      name: ordered[0][0],
      variants: ordered.map(([name, n]) => `${name} (${n})`),
      lines: list.length,
      totalMinor: list.reduce((acc, r) => acc + r.totalMinor, 0),
    });
  }
  return result;
}

/** Rows that cannot be posted as written. */
export function findInvalid(rows: SourceRow[]): Held[] {
  const held: Held[] = [];
  for (const r of rows) {
    let detail: string | null = null;
    if (r.valueMinor + r.vatMinor !== r.totalMinor) {
      detail = `Value + VAT is ${fmt(r.valueMinor + r.vatMinor)}, Total is ${fmt(r.totalMinor)}`;
    } else if (!r.customer) detail = 'customer is empty';
    else if (!r.levelB) detail = 'Level B (revenue type) is empty';
    else if (`${r.customer} - ${r.invoice}`.length > MAX_TEXT) {
      detail = `customer + invoice text is longer than ${MAX_TEXT} characters`;
    }
    if (detail) held.push({ source: r, reason: 'INVALID', detail });
  }
  return held;
}

export const isCreditRow = (r: SourceRow): boolean =>
  r.totalMinor < 0 || r.valueMinor < 0;

/**
 * Finds the original line a credit note reverses: same amount and container, preferring
 * the same Level B, then the latest. A rule, not a fact: callers list it for review.
 */
export function pairCreditNote(
  credit: SourceRow,
  rows: SourceRow[],
  isHeld: (row: SourceRow) => boolean,
): { target: SourceRow | null; candidates: number } {
  const candidates = rows
    .filter(
      (r) =>
        !isHeld(r) &&
        !isCreditRow(r) &&
        r.valueMinor === -credit.valueMinor &&
        containerKey(r.container) === containerKey(credit.container),
    )
    .sort(
      (a, b) =>
        Number(norm(b.levelB) === norm(credit.levelB)) -
          Number(norm(a.levelB) === norm(credit.levelB)) ||
        b.date.getTime() - a.date.getTime() ||
        b.row - a.row,
    );
  return { target: candidates[0] ?? null, candidates: candidates.length };
}

/**
 * The same single container billed twice for the same event (two In or two Out). The
 * earliest stays; each later one is returned. Held lines can be uploaded later, while an
 * uploaded invoice number cannot be taken back by uploading it again.
 */
export function findSuspectDuplicates(
  rows: SourceRow[],
  isHeld: (row: SourceRow) => boolean,
): Held[] {
  const groups = new Map<string, SourceRow[]>();
  for (const r of rows) {
    const key = containerKey(r.container);
    const event = norm(r.levelB);
    if (isHeld(r) || !ISO_CONTAINER.test(key)) continue;
    if (event !== 'IN' && event !== 'OUT') continue;
    const id = `${key}|${event}`;
    groups.set(id, [...(groups.get(id) ?? []), r]);
  }
  const held: Held[] = [];
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    group.sort((a, b) => a.date.getTime() - b.date.getTime() || a.row - b.row);
    for (const later of group.slice(1)) {
      held.push({
        source: later,
        reason: 'SUSPECT_DUPLICATE',
        detail:
          `container ${later.container} already has an "${later.levelB}" line on Book1 row ${group[0].row} ` +
          `(${isoDay(group[0].date)}, invoice ${group[0].invoice}); check whether it was billed twice`,
      });
    }
  }
  return held;
}
