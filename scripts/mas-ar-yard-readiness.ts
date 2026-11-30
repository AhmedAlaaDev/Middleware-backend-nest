/* eslint-disable no-console */
/**
 * Offline readiness check of a MAS AR Yard upload file against the MAS configuration.
 * It runs the same resolver the processor uses for company "mas", over every row, and
 * lists what still blocks the upload, with the number of rows each item affects.
 *
 * It reads no D365 data, so it covers the configuration gates only. The upload still
 * checks customers, charge types, main accounts, billing data and tax item groups
 * against master data.
 *
 * Run from the backend folder:
 *   npx ts-node --transpile-only -r tsconfig-paths/register scripts/mas-ar-yard-readiness.ts \
 *     [--file <upload.xlsx>] [--config <MAS_AR_YARD_CONFIG.json>]
 */
import { readFileSync } from 'fs';
import { join, resolve } from 'path';

import {
  applyMasArYardOverlay,
  emptyMasArYardConfig,
  parseMasArYardConfig,
} from '../src/modules/accounts-receivable/mas-yard/mas-ar-yard.config';
import { resolveMasArYardRow } from '../src/modules/accounts-receivable/mas-yard/mas-ar-yard.resolver';
import {
  isMasInvoicesWorkbook,
  parseMasInvoicesWorkbook,
} from '../src/modules/accounts-receivable/mas-yard/mas-invoices-template.reader';
import { ExcelJsAdapter } from '../src/modules/excel/adapters/exceljs.adapter';

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const clean = (value: unknown): string => {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') {
    return clean((value as { result?: unknown }).result);
  }
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  return String(value).replace(/\s+/g, ' ').trim();
};

const num = (value: unknown): number => {
  const parsed = Number(clean(value).replace(/,/g, ''));
  return Number.isFinite(parsed) ? parsed : 0;
};

async function main(): Promise<void> {
  const file = resolve(
    arg('file') ??
      join(
        __dirname,
        '..',
        '..',
        'output',
        'mas-book1',
        'ar',
        'MAS-AR-Yard-Invoices.xlsx',
      ),
  );
  const configPath = arg('config');
  let config = configPath
    ? parseMasArYardConfig(
        JSON.parse(readFileSync(resolve(configPath), 'utf8')),
      )
    : emptyMasArYardConfig();

  const buffer = readFileSync(file);
  let rows: Array<Record<string, unknown>>;
  let layout: string;
  if (await isMasInvoicesWorkbook(buffer)) {
    // The MAS invoices template carries its own charge and shipping line mappings.
    const parsed = await parseMasInvoicesWorkbook(buffer);
    if (parsed.issues.length > 0) {
      throw new Error(
        `the workbook has ${parsed.issues.length} problem(s) before any mapping is checked: ` +
          parsed.issues
            .slice(0, 5)
            .map((i) => `${i.sheet} row ${i.row} ${i.column}: ${i.message}`)
            .join(' | '),
      );
    }
    config = applyMasArYardOverlay(config, parsed.overlay);
    rows = parsed.rows as Array<Record<string, unknown>>;
    layout = 'MAS invoices template';
  } else {
    rows = await new ExcelJsAdapter().read<Record<string, unknown>>(buffer);
    layout = 'yard source layout';
  }

  const byIssue = new Map<
    string,
    { field: string; message: string; rows: number }
  >();
  let clean_rows = 0;
  let total = 0;
  for (const row of rows) {
    const documentType = clean(row['Document type']).toUpperCase();
    if (!documentType) continue;
    total += 1;
    const credit =
      documentType.includes('CREDIT') || documentType.includes('CRDT');
    const resolution = resolveMasArYardRow(
      {
        source: clean(row.source),
        isCredit: credit,
        invoiceNumber: clean(row['Invoice No.']),
        creditNumber: clean(row['Crdt No.']),
        shippingLine: clean(row['Shipping Line']),
        charge: clean(row['Description of charges']),
        vat: num(row.VAT),
      },
      config,
    );
    if (resolution.errors.length === 0) clean_rows += 1;
    for (const error of resolution.errors) {
      const key = `${error.field}|${error.message}`;
      const entry = byIssue.get(key) ?? { ...error, rows: 0 };
      entry.rows += 1;
      byIssue.set(key, entry);
    }
  }

  const issues = [...byIssue.values()].sort(
    (a, b) => a.field.localeCompare(b.field) || b.rows - a.rows,
  );
  console.log(
    JSON.stringify(
      {
        file,
        layout,
        config: configPath ?? '(none: every gate closed)',
        rows: total,
        rowsWithoutConfigurationIssues: clean_rows,
        issues: issues.map(
          (issue) =>
            `${String(issue.rows).padStart(4)} rows  ${issue.field}: ${issue.message}`,
        ),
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
