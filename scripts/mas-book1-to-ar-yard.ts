/* eslint-disable no-console */
/**
 * Converts the MAS yard invoice register ("Book1.xlsx") into the source layout of the
 * AR Yard upload (POST DataMigration/AccountReceivable/Yard-Document, companyId "mas").
 *
 * The invoices become customer free-text invoices in D365, so revenue and VAT are
 * recognised at invoice. The money is collected later with Cash In (customer payment
 * against the invoice). Do not also upload the direct cash receipts workbooks made by
 * mas-book1-to-receipts.ts: revenue would be counted twice.
 *
 * Output (in --out, default output/mas-book1/ar):
 *   MAS-AR-Yard-Invoices.xlsx            sheet "Invoices_Report", the upload file
 *   MAS-AR-Customers-to-create.xlsx      one row per tax number, with the name used
 *   MAS-AR-Held-and-reconciliation.xlsx  lines kept out, and the reconciliation
 *
 * Credit notes stay in the file as credit rows (Document type "credit"); each names the
 * invoice it reverses when one can be paired by amount and container. Lines of a
 * container billed twice for the same event are held unless --include-suspects is given.
 * Nothing is sent anywhere.
 *
 * Run from the backend folder:
 *   npx ts-node --transpile-only -r tsconfig-paths/register scripts/mas-book1-to-ar-yard.ts \
 *     [--in <Book1.xlsx>] [--out <dir>] [--account-prefix <text>] [--include-suspects]
 */
import { mkdirSync } from 'fs';
import { join, resolve } from 'path';

import ExcelJS from 'exceljs';

import {
  canonicalCustomerNames,
  findInvalid,
  findSuspectDuplicates,
  fmt,
  isCreditRow,
  isoDay,
  money,
  pairCreditNote,
  readBook1,
  type Held,
  type HeldReason,
  type SourceRow,
} from './lib/mas-book1-source';

/** Headers of AccountReceivableYardFileModel, in the order the IST yard export uses. */
const AR_HEADERS = [
  'source',
  'Document type',
  'invoice type',
  'MovementType',
  'Invoice No.',
  'Crdt No.',
  'IssueDate',
  'Due Date',
  'Printed at ',
  'Payment Date',
  'Customer No',
  'Bill to Party',
  'Tax No',
  'Container No',
  'Booking No.',
  'Size/Type',
  'Truck No.',
  'Bill Number',
  'Description of charges',
  'Amount',
  'VAT',
  'TOTAL',
  'Curr',
  'Rate',
  'created By',
  'Payment By',
  'Shipping Line',
  'Book1 Row',
] as const;

const CURRENCY = 'EGP';

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function main(): Promise<void> {
  const input = resolve(
    arg('in') ?? 'E:\\OneDrive - MESCO\\Desktop\\mas\\Book1.xlsx',
  );
  const out = resolve(
    arg('out') ?? join(__dirname, '..', '..', 'output', 'mas-book1', 'ar'),
  );
  const accountPrefix = arg('account-prefix') ?? '';
  const includeSuspects = process.argv.includes('--include-suspects');
  mkdirSync(out, { recursive: true });

  const { rows, skipped, sheet } = await readBook1(input);

  // Lines kept out: those that cannot be posted as written, then double-billed containers.
  const held: Held[] = [];
  const heldRows = new Set<number>();
  const isHeld = (r: SourceRow): boolean => heldRows.has(r.row);
  const hold = (h: Held): void => {
    if (heldRows.has(h.source.row)) return;
    heldRows.add(h.source.row);
    held.push(h);
  };
  findInvalid(rows).forEach(hold);

  // Each credit note names the invoice it reverses when it can be paired. The pair is
  // left out of the double-billing check below: a credit is not a second billing.
  const reverses = new Map<number, { invoice: string; candidates: number }>();
  const reversedRows = new Set<number>();
  const unpaired: SourceRow[] = [];
  for (const credit of rows.filter((r) => !isHeld(r) && isCreditRow(r))) {
    const { target, candidates } = pairCreditNote(credit, rows, isHeld);
    if (target) {
      reverses.set(credit.row, { invoice: target.invoice, candidates });
      reversedRows.add(target.row);
    } else unpaired.push(credit);
  }

  if (!includeSuspects) {
    findSuspectDuplicates(
      rows,
      (r) => isHeld(r) || isCreditRow(r) || reversedRows.has(r.row),
    ).forEach(hold);
  }
  const kept = rows.filter((r) => !isHeld(r));

  // One name per tax number, so a customer is created once with a stable name.
  const customers = canonicalCustomerNames(kept);

  // An invoice number may appear once as an invoice and once as a credit, never twice
  // in the same kind: the free text number is built from it.
  const seen = new Map<string, number>();
  for (const r of kept) {
    const key = `${isCreditRow(r) ? 'CN' : 'INV'}|${r.invoice}`;
    if (seen.has(key)) {
      throw new Error(
        `${key} is on Book1 rows ${seen.get(key)} and ${r.row}; resolve it before converting`,
      );
    }
    seen.set(key, r.row);
  }

  // ---- the upload workbook
  const upload = new ExcelJS.Workbook();
  const ws = upload.addWorksheet('Invoices_Report');
  ws.addRow([...AR_HEADERS]);
  for (const r of kept) {
    const credit = isCreditRow(r);
    const movement = ['IN', 'OUT'].includes(r.levelB.toUpperCase())
      ? r.levelB
      : '';
    const sign = credit ? -1 : 1;
    ws.addRow([
      r.treasury,
      credit ? 'credit' : 'invoice',
      'Service',
      movement,
      credit ? (reverses.get(r.row)?.invoice ?? '') : r.invoice,
      credit ? r.invoice : '0',
      r.date,
      r.date,
      r.date,
      r.date,
      '',
      customers.get(r.taxCard)?.name ?? r.customer,
      r.taxCard,
      r.container,
      r.bl,
      r.type,
      '',
      r.permit,
      r.levelB,
      money(r.valueMinor * sign),
      money(r.vatMinor * sign),
      money(r.totalMinor * sign),
      CURRENCY,
      1,
      r.user,
      r.user,
      r.seaLine,
      r.row,
    ]);
  }
  ws.getRow(1).font = { bold: true };
  for (const name of ['IssueDate', 'Due Date', 'Printed at ', 'Payment Date']) {
    ws.getColumn(
      AR_HEADERS.indexOf(name as (typeof AR_HEADERS)[number]) + 1,
    ).numFmt = 'yyyy-mm-dd';
  }
  for (const name of ['Tax No', 'Invoice No.', 'Crdt No.']) {
    ws.getColumn(
      AR_HEADERS.indexOf(name as (typeof AR_HEADERS)[number]) + 1,
    ).numFmt = '@';
  }
  const fUpload = join(out, 'MAS-AR-Yard-Invoices.xlsx');
  await upload.xlsx.writeFile(fUpload);

  // ---- customers
  const custBook = new ExcelJS.Workbook();
  const cs = custBook.addWorksheet('Customers');
  cs.columns = [
    { header: 'Tax No', key: 'tax', width: 14 },
    { header: 'Customer account', key: 'account', width: 18 },
    { header: 'Name used', key: 'name', width: 46 },
    { header: 'Lines', key: 'lines', width: 8 },
    { header: 'Total incl. VAT', key: 'total', width: 16 },
    { header: 'Name variants in Book1', key: 'variants', width: 70 },
    { header: 'Check', key: 'check', width: 50 },
  ];
  const custList = [...customers.entries()].sort(
    (a, b) => b[1].totalMinor - a[1].totalMinor,
  );
  let nonStandardTax = 0;
  let multiName = 0;
  for (const [tax, c] of custList) {
    const checks: string[] = [];
    if (!/^\d{9}$/.test(tax)) {
      checks.push('tax number is not 9 digits');
      nonStandardTax += 1;
    }
    if (c.variants.length > 1) {
      checks.push(`${c.variants.length} name variants; confirm the name`);
      multiName += 1;
    }
    if (c.name.length > 100) checks.push('name is longer than 100 characters');
    cs.addRow({
      tax,
      account: `${accountPrefix}${tax}`,
      name: c.name,
      lines: c.lines,
      total: money(c.totalMinor),
      variants: c.variants.join('  |  '),
      check: checks.join('; '),
    });
  }
  cs.getRow(1).font = { bold: true };
  cs.getColumn('total').numFmt = '#,##0.00';
  cs.getColumn('tax').numFmt = '@';
  const fCustomers = join(out, 'MAS-AR-Customers-to-create.xlsx');
  await custBook.xlsx.writeFile(fCustomers);

  // ---- reconciliation
  const sum = (
    list: SourceRow[],
    key: 'valueMinor' | 'vatMinor' | 'totalMinor',
  ) => list.reduce((acc, r) => acc + r[key], 0);
  const heldList = held.map((h) => h.source);
  const credits = kept.filter(isCreditRow);
  const invoices = kept.filter((r) => !isCreditRow(r));
  if (
    sum(rows, 'totalMinor') !==
    sum(kept, 'totalMinor') + sum(heldList, 'totalMinor')
  ) {
    throw new Error('reconciliation failed: upload + held != Book1');
  }
  if (rows.length !== kept.length + held.length) {
    throw new Error('reconciliation failed: line counts differ');
  }
  const rec = new ExcelJS.Workbook();
  const sm = rec.addWorksheet('Reconciliation');
  sm.columns = [
    { header: 'Item', key: 'item', width: 56 },
    { header: 'Lines', key: 'lines', width: 8 },
    { header: 'Value', key: 'value', width: 16 },
    { header: 'VAT', key: 'vat', width: 14 },
    { header: 'Total', key: 'total', width: 16 },
  ];
  const add = (item: string, list: SourceRow[]) =>
    sm.addRow({
      item,
      lines: list.length,
      value: money(sum(list, 'valueMinor')),
      vat: money(sum(list, 'vatMinor')),
      total: money(sum(list, 'totalMinor')),
    });
  add(`Book1 real lines (${skipped} placeholder rows ignored)`, rows);
  add('Upload file: invoices', invoices);
  add('Upload file: credit notes (negative)', credits);
  add('Held (not in the upload file)', heldList);
  for (const reason of ['SUSPECT_DUPLICATE', 'INVALID'] as HeldReason[]) {
    add(
      `   held: ${reason}`,
      held.filter((h) => h.reason === reason).map((h) => h.source),
    );
  }
  sm.getRow(1).font = { bold: true };
  for (const c of ['value', 'vat', 'total'])
    sm.getColumn(c).numFmt = '#,##0.00';

  const hs = rec.addWorksheet('Held lines');
  hs.columns = [
    { header: 'Book1 row', key: 'row', width: 10 },
    { header: 'Reason', key: 'reason', width: 20 },
    { header: 'Detail', key: 'detail', width: 90 },
    { header: 'Invoice', key: 'invoice', width: 10 },
    { header: 'Date', key: 'date', width: 12 },
    { header: 'Customer', key: 'customer', width: 36 },
    { header: 'Charge', key: 'type', width: 14 },
    { header: 'Container', key: 'container', width: 24 },
    { header: 'Total', key: 'total', width: 12 },
  ];
  for (const h of [...held].sort((a, b) => a.source.row - b.source.row)) {
    hs.addRow({
      row: h.source.row,
      reason: h.reason,
      detail: h.detail,
      invoice: h.source.invoice,
      date: isoDay(h.source.date),
      customer: h.source.customer,
      type: h.source.levelB,
      container: h.source.container,
      total: money(h.source.totalMinor),
    });
  }
  hs.getRow(1).font = { bold: true };

  const cn = rec.addWorksheet('Credit notes');
  cn.columns = [
    { header: 'Book1 row', key: 'row', width: 10 },
    { header: 'Credit No.', key: 'credit', width: 12 },
    { header: 'Reverses invoice', key: 'reverses', width: 18 },
    { header: 'Matches', key: 'matches', width: 10 },
    { header: 'Customer', key: 'customer', width: 40 },
    { header: 'Container', key: 'container', width: 24 },
    { header: 'Total', key: 'total', width: 12 },
  ];
  for (const c of credits) {
    const link = reverses.get(c.row);
    cn.addRow({
      row: c.row,
      credit: c.invoice,
      reverses: link?.invoice ?? '(none found)',
      matches: link?.candidates ?? 0,
      customer: c.customer,
      container: c.container,
      total: money(c.totalMinor),
    });
  }
  cn.getRow(1).font = { bold: true };
  const fRec = join(out, 'MAS-AR-Held-and-reconciliation.xlsx');
  await rec.xlsx.writeFile(fRec);

  const byCharge: Record<string, number> = {};
  for (const r of kept) byCharge[r.levelB] = (byCharge[r.levelB] ?? 0) + 1;
  const sources = [...new Set(kept.map((r) => r.treasury))];
  const lines = [...new Set(kept.map((r) => r.seaLine))];
  console.log(
    JSON.stringify(
      {
        source: input,
        sheet,
        placeholderRowsIgnored: skipped,
        uploadLines: kept.length,
        invoices: invoices.length,
        creditNotes: credits.length,
        creditNotesWithoutInvoice: unpaired.map((r) => r.row),
        uploadTotalNet: fmt(sum(kept, 'totalMinor')),
        heldLines: held.length,
        heldTotal: fmt(sum(heldList, 'totalMinor')),
        book1Total: fmt(sum(rows, 'totalMinor')),
        byCharge,
        sourceValues: sources,
        shippingLines: lines,
        customers: custList.length,
        customersWithNonStandardTaxNumber: nonStandardTax,
        customersWithSeveralNames: multiName,
        files: [fUpload, fCustomers, fRec],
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
