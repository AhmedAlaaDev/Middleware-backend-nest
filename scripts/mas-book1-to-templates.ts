/* eslint-disable no-console */
/**
 * Makes the two MAS templates from the yard invoice register (Book1.xlsx):
 *
 *   1. MAS Invoices template   customer invoices for Accounts Receivable (debit customer,
 *                              credit revenue). Upload: Yard-Document, company "mas".
 *   2. Collections template    the money received against those invoices (debit cash,
 *                              credit customer). Upload: Cash In, invoice-driven Yard upload,
 *                              after finance has posted the invoices in D365.
 *
 * Output (in --out, default output/mas-book1/templates):
 *   MAS-Invoices-Template-BLANK.xlsx      the empty template users start from
 *   MAS-Invoices-Book1.xlsx               the Book1 invoices; finance fills the yellow cells
 *   MAS-Collections-Template-BLANK.xlsx   the empty collections template
 *   MAS-Collections-Book1.xlsx            one collection line per collectable invoice
 *   MAS-Book1-templates-reconciliation.xlsx
 *   MAS-Invoices-Guide.md, MAS-Collections-Guide.md
 *
 * Each filled file is read back with the same reader the upload uses, and the script stops
 * if that reader finds a problem. Nothing is sent anywhere.
 *
 * Run from the backend folder:
 *   npx ts-node --transpile-only -r tsconfig-paths/register scripts/mas-book1-to-templates.ts \
 *     [--in <Book1.xlsx>] [--out <dir>] [--safe <petty cash ID>] [--suffix YD] [--include-suspects]
 */
import { mkdirSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';

import ExcelJS from 'exceljs';

import { buildMasFreeTextNumber } from '../src/modules/accounts-receivable/mas-yard/mas-ar-yard.resolver';
import {
  buildMasInvoicesGuide,
  buildMasInvoicesTemplate,
  MAS_INVOICES_FIRST_DATA_ROW,
  MAS_INVOICES_HEADER_ROW,
} from '../src/modules/accounts-receivable/mas-yard/mas-invoices-template';
import {
  MAS_INVOICE_CHARGES_SHEET_NAME,
  MAS_INVOICE_SHIPPING_LINES_SHEET_NAME,
  MAS_INVOICES_SHEET_NAME,
} from '../src/modules/accounts-receivable/mas-yard/mas-invoices-template.constants';
import { parseMasInvoicesWorkbook } from '../src/modules/accounts-receivable/mas-yard/mas-invoices-template.reader';
import {
  buildYardInvoiceCollectionsGuide,
  buildYardInvoiceCollectionsTemplate,
} from '../src/modules/cash/yard-invoice/yard-invoice-collections-template';
import { parseYardInvoiceTemplate } from '../src/modules/cash/yard-invoice/yard-invoice-template.parser';
import { YARD_INVOICE_LIMITS } from '../src/modules/cash/yard-invoice/yard-invoice.constants';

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
  type SourceRow,
} from './lib/mas-book1-source';

const CURRENCY = 'EGP';
const NEEDS_FINANCE = 'FFFFF2CC';

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function load(buffer: Buffer): Promise<ExcelJS.Workbook> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(
    buffer as unknown as Parameters<typeof workbook.xlsx.load>[0],
  );
  return workbook;
}

/** Header text (without the "*" marker) to column number, on the template header row. */
function headerColumns(sheet: ExcelJS.Worksheet): Map<string, number> {
  const columns = new Map<string, number>();
  sheet.getRow(MAS_INVOICES_HEADER_ROW).eachCell((cell, column) => {
    const text = typeof cell.value === 'string' ? cell.value : '';
    columns.set(text.replace(' *', ''), column);
  });
  return columns;
}

function paint(cell: ExcelJS.Cell): void {
  cell.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: NEEDS_FINANCE },
  };
}

async function main(): Promise<void> {
  const input = resolve(
    arg('in') ?? 'E:\\OneDrive - MESCO\\Desktop\\mas\\Book1.xlsx',
  );
  const out = resolve(
    arg('out') ??
      join(__dirname, '..', '..', 'output', 'mas-book1', 'templates'),
  );
  const suffix = arg('suffix') ?? 'YD';
  const includeSuspects = process.argv.includes('--include-suspects');
  mkdirSync(out, { recursive: true });

  const { rows, skipped, sheet: sourceSheet } = await readBook1(input);
  const treasuries = [...new Set(rows.map((r) => r.treasury))];
  const safe = arg('safe') ?? (treasuries.length === 1 ? treasuries[0] : '');
  const safeIsPlaceholder = arg('safe') === undefined;
  if (!safe) {
    throw new Error(
      `the source has ${treasuries.length} treasuries (${treasuries.join(', ')}); pass --safe <petty cash ID>`,
    );
  }

  // ---- what is invoiced -------------------------------------------------------
  const held: Held[] = [];
  const heldRows = new Set<number>();
  const isHeld = (r: SourceRow): boolean => heldRows.has(r.row);
  const hold = (h: Held): void => {
    if (heldRows.has(h.source.row)) return;
    heldRows.add(h.source.row);
    held.push(h);
  };
  findInvalid(rows).forEach(hold);

  const reverses = new Map<number, string>(); // credit row -> invoice it reverses
  const reversedRows = new Set<number>();
  for (const credit of rows.filter((r) => !isHeld(r) && isCreditRow(r))) {
    const { target } = pairCreditNote(credit, rows, isHeld);
    if (target) {
      reverses.set(credit.row, target.invoice);
      reversedRows.add(target.row);
    }
  }
  if (!includeSuspects) {
    findSuspectDuplicates(
      rows,
      (r) => isHeld(r) || isCreditRow(r) || reversedRows.has(r.row),
    ).forEach(hold);
  }
  const kept = rows.filter((r) => !isHeld(r));
  const invoices = kept.filter((r) => !isCreditRow(r));
  const credits = kept.filter(isCreditRow);

  // The free text number is built from the invoice number: one per kind.
  const seen = new Set<string>();
  for (const r of kept) {
    const key = `${isCreditRow(r) ? 'CN' : 'INV'}|${r.invoice}`;
    if (seen.has(key)) {
      throw new Error(
        `${key} appears twice (Book1 row ${r.row}); resolve it first`,
      );
    }
    seen.add(key);
  }

  // ---- what is collected: invoices that are not cancelled by a credit note -------
  const collectable = invoices.filter((r) => !reversedRows.has(r.row));
  const notCollected = kept.filter(
    (r) => isCreditRow(r) || reversedRows.has(r.row),
  );

  const customers = canonicalCustomerNames(kept);

  // ================= template 1: invoices =================
  const blankInvoices = await buildMasInvoicesTemplate();
  const fInvoicesBlank = join(out, 'MAS-Invoices-Template-BLANK.xlsx');
  writeFileSync(fInvoicesBlank, blankInvoices);

  const invWorkbook = await load(blankInvoices);
  const invSheet = invWorkbook.getWorksheet(MAS_INVOICES_SHEET_NAME)!;
  const cols = headerColumns(invSheet);
  const set = (row: number, header: string, value: unknown): void => {
    const column = cols.get(header);
    if (!column) throw new Error(`the template has no column "${header}"`);
    if (value !== '' && value !== null && value !== undefined) {
      invSheet.getCell(row, column).value = value as ExcelJS.CellValue;
    }
  };
  kept.forEach((r, index) => {
    const row = MAS_INVOICES_FIRST_DATA_ROW + index;
    const credit = isCreditRow(r);
    const sign = credit ? -1 : 1;
    set(row, 'Date', r.date);
    set(row, 'Invoice No', r.invoice);
    set(row, 'Customer', customers.get(r.taxCard)?.name ?? r.customer);
    set(row, 'Customer Tax No', r.taxCard);
    set(row, 'Charge', r.levelB);
    set(row, 'Shipping Line', r.seaLine);
    set(row, 'Value (excl. VAT)', money(r.valueMinor * sign));
    set(row, 'VAT', money(r.vatMinor * sign));
    set(row, 'Total', money(r.totalMinor * sign));
    set(row, 'Currency', CURRENCY);
    set(row, 'Yard', r.treasury);
    set(row, 'Document Type', credit ? 'Credit note' : '');
    set(row, 'Original Invoice', credit ? (reverses.get(r.row) ?? '') : '');
    set(row, 'Payment Date', r.date);
    set(row, 'Container No', r.container);
    set(row, 'B/L', r.bl);
    set(row, 'Container Type', r.type);
    set(row, 'Permit No', r.permit);
    set(row, 'Entered By', r.user);
  });

  // Finance sheets: the names are filled, every posting value is left for finance.
  const chargeNames = [...new Set(kept.map((r) => r.levelB))];
  const chargeSheet = invWorkbook.getWorksheet(MAS_INVOICE_CHARGES_SHEET_NAME)!;
  const chargeCols = headerColumns(chargeSheet);
  chargeNames.forEach((name, index) => {
    const row = MAS_INVOICES_FIRST_DATA_ROW + index;
    chargeSheet.getCell(row, chargeCols.get('Charge')).value = name;
    for (const header of [
      'Revenue Type',
      'Revenue Account',
      'Cost Center',
      'Billing Code',
      'Approved by Finance',
    ]) {
      paint(chargeSheet.getCell(row, chargeCols.get(header)));
    }
    chargeSheet.getCell(row, chargeCols.get('Notes')).value =
      'FINANCE TO FILL. No account is evidenced for this charge.';
  });
  const lineSheet = invWorkbook.getWorksheet(
    MAS_INVOICE_SHIPPING_LINES_SHEET_NAME,
  )!;
  const lineCols = headerColumns(lineSheet);
  [...new Set(kept.map((r) => r.seaLine))].forEach((name, index) => {
    const row = MAS_INVOICES_FIRST_DATA_ROW + index;
    lineSheet.getCell(row, lineCols.get('Shipping Line')).value = name;
    paint(lineSheet.getCell(row, lineCols.get('Group')));
    paint(lineSheet.getCell(row, lineCols.get('Billing Classification')));
  });
  const fInvoices = join(out, 'MAS-Invoices-Book1.xlsx');
  const invBuffer = Buffer.from(await invWorkbook.xlsx.writeBuffer());
  writeFileSync(fInvoices, invBuffer);

  // Read it back with the upload's own reader.
  const readBack = await parseMasInvoicesWorkbook(invBuffer);
  if (readBack.issues.length > 0) {
    throw new Error(
      `the invoices file does not read cleanly: ${JSON.stringify(readBack.issues.slice(0, 5))}`,
    );
  }
  if (readBack.rows.length !== kept.length) {
    throw new Error(
      `the invoices file reads ${readBack.rows.length} rows, expected ${kept.length}`,
    );
  }

  // ================= template 2: collections =================
  const blankCollections = await buildYardInvoiceCollectionsTemplate();
  const fCollectionsBlank = join(out, 'MAS-Collections-Template-BLANK.xlsx');
  writeFileSync(fCollectionsBlank, blankCollections);

  if (collectable.length > YARD_INVOICE_LIMITS.maxDataRows) {
    throw new Error(
      `${collectable.length} collection lines; the upload accepts ${YARD_INVOICE_LIMITS.maxDataRows} per file. Split the file.`,
    );
  }
  const colWorkbook = await load(blankCollections);
  const colSheet = colWorkbook.worksheets[0];
  const serials = new Set<string>();
  collectable.forEach((r, index) => {
    const row = 2 + index;
    const freeText = buildMasFreeTextNumber(r.invoice, suffix);
    if (!freeText)
      throw new Error(`no free text number for invoice ${r.invoice}`);
    const serial = `MAS-${r.invoice.replace(/\D/g, '').padStart(6, '0')}`;
    if (serials.has(serial)) throw new Error(`serial ${serial} is not unique`);
    serials.add(serial);
    const withContainer = `Inv ${r.invoice} ${r.container}`;
    const reference =
      r.container &&
      withContainer.length <= YARD_INVOICE_LIMITS.maxReferenceLength
        ? withContainer
        : `Inv ${r.invoice}`;
    const values: Array<string | number | Date> = [
      serial,
      r.date,
      'Cash',
      money(r.totalMinor),
      CURRENCY,
      reference,
      safe,
      freeText,
    ];
    values.forEach((value, i) => {
      colSheet.getCell(row, i + 1).value = value;
    });
  });
  const fCollections = join(out, 'MAS-Collections-Book1.xlsx');
  const colBuffer = Buffer.from(await colWorkbook.xlsx.writeBuffer());
  writeFileSync(fCollections, colBuffer);

  const colRead = await parseYardInvoiceTemplate(colBuffer);
  if (colRead.issues.length > 0) {
    throw new Error(
      `the collections file does not read cleanly: ${JSON.stringify(colRead.issues.slice(0, 5))}`,
    );
  }
  if (colRead.rows.length !== collectable.length) {
    throw new Error(
      `the collections file reads ${colRead.rows.length} rows, expected ${collectable.length}`,
    );
  }

  // ================= reconciliation =================
  const sum = (list: SourceRow[]): number =>
    list.reduce((acc, r) => acc + r.totalMinor, 0);
  const heldRowsList = held.map((h) => h.source);
  if (sum(rows) !== sum(kept) + sum(heldRowsList)) {
    throw new Error('reconciliation failed: invoices + held != Book1');
  }
  if (
    sum(collectable) !==
    sum(invoices) - sum(rows.filter((r) => reversedRows.has(r.row)))
  ) {
    throw new Error(
      'reconciliation failed: collections != invoices - reversed',
    );
  }

  const rec = new ExcelJS.Workbook();
  const sm = rec.addWorksheet('Reconciliation');
  sm.columns = [
    { header: 'Item', key: 'item', width: 62 },
    { header: 'Lines', key: 'lines', width: 8 },
    { header: 'Total incl. VAT', key: 'total', width: 18 },
  ];
  const add = (item: string, list: SourceRow[]) =>
    sm.addRow({ item, lines: list.length, total: money(sum(list)) });
  add(`Book1 real lines (${skipped} placeholder rows ignored)`, rows);
  add('Invoices file: invoices', invoices);
  add('Invoices file: credit notes (negative)', credits);
  add('Held, not in the invoices file', heldRowsList);
  add('Collections file: invoices to collect', collectable);
  add(
    'Not collected: credit notes and the invoices they reverse (net zero)',
    notCollected,
  );
  sm.getRow(1).font = { bold: true };
  sm.getColumn('total').numFmt = '#,##0.00';

  const hs = rec.addWorksheet('Held lines');
  hs.columns = [
    { header: 'Book1 row', key: 'row', width: 10 },
    { header: 'Reason', key: 'reason', width: 20 },
    { header: 'Detail', key: 'detail', width: 90 },
    { header: 'Invoice', key: 'invoice', width: 10 },
    { header: 'Date', key: 'date', width: 12 },
    { header: 'Customer', key: 'customer', width: 36 },
    { header: 'Charge', key: 'charge', width: 14 },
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
      charge: h.source.levelB,
      container: h.source.container,
      total: money(h.source.totalMinor),
    });
  }
  hs.getRow(1).font = { bold: true };

  const nc = rec.addWorksheet('Not collected');
  nc.columns = [
    { header: 'Book1 row', key: 'row', width: 10 },
    { header: 'Kind', key: 'kind', width: 18 },
    { header: 'Invoice', key: 'invoice', width: 10 },
    { header: 'Reverses / reversed by', key: 'link', width: 26 },
    { header: 'Customer', key: 'customer', width: 40 },
    { header: 'Container', key: 'container', width: 24 },
    { header: 'Total', key: 'total', width: 12 },
  ];
  for (const r of notCollected) {
    const credit = isCreditRow(r);
    const reversedBy = credits.find((c) => reverses.get(c.row) === r.invoice);
    nc.addRow({
      row: r.row,
      kind: credit ? 'Credit note' : 'Reversed invoice',
      invoice: r.invoice,
      link: credit
        ? `reverses invoice ${reverses.get(r.row) ?? '(none found)'}`
        : `reversed by credit note ${reversedBy?.invoice ?? ''}`,
      customer: r.customer,
      container: r.container,
      total: money(r.totalMinor),
    });
  }
  nc.getRow(1).font = { bold: true };
  const fRec = join(out, 'MAS-Book1-templates-reconciliation.xlsx');
  await rec.xlsx.writeFile(fRec);

  writeFileSync(join(out, 'MAS-Invoices-Guide.md'), buildMasInvoicesGuide());
  writeFileSync(
    join(out, 'MAS-Collections-Guide.md'),
    buildYardInvoiceCollectionsGuide(),
  );

  const byCharge: Record<string, number> = {};
  for (const r of kept) byCharge[r.levelB] = (byCharge[r.levelB] ?? 0) + 1;
  console.log(
    JSON.stringify(
      {
        source: input,
        sheet: sourceSheet,
        invoicesFile: {
          rows: kept.length,
          invoices: invoices.length,
          creditNotes: credits.length,
          net: fmt(sum(kept)),
          byCharge,
          readBackIssues: readBack.issues.length,
        },
        collectionsFile: {
          rows: collectable.length,
          total: fmt(sum(collectable)),
          safeAccountWritten: safe,
          safeIsPlaceholder,
          readBackIssues: colRead.issues.length,
          exampleInvoiceNumber: colRead.rows[0]?.invoiceNumber,
        },
        heldLines: held.length,
        heldTotal: fmt(sum(heldRowsList)),
        notCollected: notCollected.length,
        customers: customers.size,
        book1Total: fmt(sum(rows)),
        files: [
          fInvoicesBlank,
          fInvoices,
          fCollectionsBlank,
          fCollections,
          fRec,
        ],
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
