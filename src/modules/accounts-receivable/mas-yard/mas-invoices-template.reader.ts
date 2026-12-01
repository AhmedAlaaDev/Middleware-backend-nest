import ExcelJS from 'exceljs';

import {
  masLineBillingKey,
  normalizeMasArKey,
  type MasArYardChargeMapping,
  type MasArYardOverlay,
  type MasArYardShippingLineMapping,
} from './mas-ar-yard.config';
import {
  MAS_CHARGE_FIELDS,
  MAS_CHARGE_HEADERS,
  MAS_CHARGE_REQUIRED_FIELDS,
  MAS_INVOICE_CHARGES_SHEET_NAME,
  MAS_INVOICE_DISPLAY_HEADERS,
  MAS_INVOICE_FIELDS,
  MAS_INVOICE_HEADERS,
  MAS_INVOICE_REQUIRED_FIELDS,
  MAS_INVOICE_SHIPPING_LINES_SHEET_NAME,
  MAS_INVOICES_MAX_HEADER_ROW,
  MAS_INVOICES_MAX_ROWS,
  MAS_INVOICES_SHEET_NAME,
  MAS_LINE_BILLING_FIELDS,
  MAS_LINE_BILLING_HEADERS,
  MAS_LINE_BILLING_REQUIRED_FIELDS,
  MAS_LINE_BILLING_SHEET_NAME,
  type MasLineBillingField,
  MAS_SHIPPING_LINE_FIELDS,
  MAS_SHIPPING_LINE_HEADERS,
  MAS_SHIPPING_LINE_REQUIRED_FIELDS,
  type MasChargeField,
  type MasInvoiceField,
  type MasShippingLineField,
} from './mas-invoices-template.constants';

import type { AccountReceivableYardFileModel } from '@/modules/accounts-receivable/models';

import { loadWorkbook } from '@/modules/cash/mas-revenue/mas-journal-template.parser';
import { MasRevenueError } from '@/modules/cash/mas-revenue/mas-revenue.types';

export interface MasInvoiceIssue {
  sheet: string;
  row: number;
  column: string;
  message: string;
}

export interface MasInvoicesParseResult {
  /** Rows in the layout the AR Yard processor reads. */
  rows: AccountReceivableYardFileModel[];
  /** What the Charges and Shipping Lines sheets say, for this upload only. */
  overlay: MasArYardOverlay;
  issues: MasInvoiceIssue[];
}

const MAX_INVOICE_NUMBER_LENGTH = 60;
const MAX_CUSTOMER_NAME_LENGTH = 100;

/** True when the workbook is the MAS invoices template (both sheets present). */
export async function isMasInvoicesWorkbook(buffer: Buffer): Promise<boolean> {
  const workbook = await loadWorkbook(buffer);
  return (
    workbook.getWorksheet(MAS_INVOICES_SHEET_NAME) !== undefined &&
    workbook.getWorksheet(MAS_INVOICE_CHARGES_SHEET_NAME) !== undefined
  );
}

function isFormula(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    ('formula' in value || 'sharedFormula' in value)
  );
}

/** Text of a cell with no numeric coercion; a formula is read by its cached result. */
function cellText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value.replace(/\s+/g, ' ').trim();
  if (typeof value === 'number' || typeof value === 'bigint') {
    return String(value);
  }
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === 'object') {
    if ('richText' in value && Array.isArray(value.richText)) {
      return cellText(
        (value.richText as Array<{ text: string }>)
          .map((part) => part.text)
          .join(''),
      );
    }
    if ('result' in value) return cellText(value.result);
    if ('text' in value && typeof value.text === 'string') {
      return cellText(value.text);
    }
  }
  return '';
}

function headerKey(value: unknown): string {
  return cellText(value)
    .replace(/\*/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase();
}

interface SheetRow<F extends string> {
  sourceRow: number;
  values: Record<F, unknown>;
}

function readSheet<F extends string>(
  sheet: ExcelJS.Worksheet,
  fields: readonly F[],
  headers: Record<F, readonly string[]>,
  required: readonly F[],
  maxRows: number,
): { headerRow: number; rows: Array<SheetRow<F>> } {
  const scanned = sheet.rowCount;
  let headerRow = 0;
  let columnByField: Partial<Record<F, number>> = {};
  for (let r = 1; r <= Math.min(MAS_INVOICES_MAX_HEADER_ROW, scanned); r += 1) {
    const texts = new Map<number, string>();
    sheet.getRow(r).eachCell({ includeEmpty: false }, (cell, column) => {
      const text = headerKey(cell.value);
      if (text !== '') texts.set(column, text);
    });
    const found: Partial<Record<F, number>> = {};
    for (const field of fields) {
      const accepted = new Set<string>(headers[field]);
      const columns = [...texts.entries()]
        .filter(([, text]) => accepted.has(text))
        .map(([column]) => column);
      if (columns.length > 1) {
        throw new MasRevenueError(
          `sheet "${sheet.name}": column "${headers[field][0]}" appears ${columns.length} times`,
        );
      }
      if (columns.length === 1) found[field] = columns[0];
    }
    if (required.every((field) => found[field] !== undefined)) {
      headerRow = r;
      columnByField = found;
      break;
    }
  }
  if (headerRow === 0) {
    throw new MasRevenueError(
      `sheet "${sheet.name}": the header row was not found; it needs ${required
        .map((field) => `"${headers[field][0]}"`)
        .join(', ')}`,
    );
  }

  const rows: Array<SheetRow<F>> = [];
  for (let r = headerRow + 1; r <= scanned; r += 1) {
    const row = sheet.getRow(r);
    const values = {} as Record<F, unknown>;
    let any = false;
    for (const field of fields) {
      const column = columnByField[field];
      const value = column === undefined ? null : row.getCell(column).value;
      values[field] = value;
      if (cellText(value) !== '') any = true;
    }
    if (!any) continue;
    rows.push({ sourceRow: r, values });
    if (rows.length > maxRows) {
      throw new MasRevenueError(
        `sheet "${sheet.name}" has more than ${maxRows} rows with data`,
      );
    }
  }
  return { headerRow, rows };
}

function parseDate(value: unknown): Date | null {
  const make = (y: number, m: number, d: number): Date | null => {
    if (y < 2000 || y > 2100) return null;
    const date = new Date(Date.UTC(y, m - 1, d));
    return date.getUTCFullYear() === y &&
      date.getUTCMonth() === m - 1 &&
      date.getUTCDate() === d
      ? date
      : null;
  };
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    return make(
      value.getUTCFullYear(),
      value.getUTCMonth() + 1,
      value.getUTCDate(),
    );
  }
  if (typeof value === 'object' && value !== null && 'result' in value) {
    return parseDate((value as { result: unknown }).result);
  }
  const text = cellText(value);
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (iso) return make(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  const dmy = /^(\d{2})-(\d{2})-(\d{4})$/.exec(text);
  if (dmy) return make(Number(dmy[3]), Number(dmy[2]), Number(dmy[1]));
  return null;
}

/** An amount in minor units, at most two decimals, or an explanation. */
function parseMinor(
  value: unknown,
): { ok: true; minor: number } | { ok: false; message: string } {
  const raw =
    typeof value === 'object' && value !== null && 'result' in value
      ? (value as { result: unknown }).result
      : value;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return { ok: false, message: 'not a number' };
    const scaled = raw * 100;
    if (Math.abs(scaled - Math.round(scaled)) > 1e-6) {
      return { ok: false, message: 'more than 2 decimals' };
    }
    return { ok: true, minor: Math.round(scaled) };
  }
  const text = cellText(raw).replace(/,/g, '');
  if (!/^-?\d+(\.\d{1,2})?$/.test(text)) {
    return {
      ok: false,
      message: `"${cellText(raw)}" is not a number with at most 2 decimals`,
    };
  }
  return { ok: true, minor: Math.round(Number(text) * 100) };
}

const APPROVED = new Set(['YES', 'Y', 'TRUE', '1', 'APPROVED']);

/** Fields a formula must not supply: they decide the accounting and the identity. */
const CRITICAL_FORMULA_FIELDS: MasInvoiceField[] = [
  'date',
  'invoiceNumber',
  'taxNo',
  'charge',
  'value',
  'vat',
];

/**
 * Reads the MAS invoices template into the layout the AR Yard processor reads, plus the
 * charge and shipping line mappings of this upload. Only the shape is checked here:
 * whether accounts, customers, billing data and tax groups exist is checked afterwards,
 * line by line, against D365 master data. Nothing is defaulted.
 */
export async function parseMasInvoicesWorkbook(
  buffer: Buffer,
): Promise<MasInvoicesParseResult> {
  const workbook = await loadWorkbook(buffer);
  const invoicesSheet = workbook.getWorksheet(MAS_INVOICES_SHEET_NAME);
  const chargesSheet = workbook.getWorksheet(MAS_INVOICE_CHARGES_SHEET_NAME);
  if (!invoicesSheet || !chargesSheet) {
    throw new MasRevenueError(
      `expected sheets named "${MAS_INVOICES_SHEET_NAME}" and "${MAS_INVOICE_CHARGES_SHEET_NAME}"`,
    );
  }
  const linesSheet = workbook.getWorksheet(
    MAS_INVOICE_SHIPPING_LINES_SHEET_NAME,
  );

  const issues: MasInvoiceIssue[] = [];
  const overlay: MasArYardOverlay = {
    charges: {},
    shippingLines: {},
    lineBillingCodes: {},
  };

  // --- Charges sheet ------------------------------------------------------
  const chargeRows = readSheet<MasChargeField>(
    chargesSheet,
    MAS_CHARGE_FIELDS,
    MAS_CHARGE_HEADERS,
    MAS_CHARGE_REQUIRED_FIELDS,
    1000,
  ).rows;
  for (const row of chargeRows) {
    const name = cellText(row.values.charge);
    if (!name) {
      issues.push({
        sheet: MAS_INVOICE_CHARGES_SHEET_NAME,
        row: row.sourceRow,
        column: 'Charge',
        message: 'the charge name is empty',
      });
      continue;
    }
    const key = normalizeMasArKey(name);
    if (overlay.charges[key]) {
      issues.push({
        sheet: MAS_INVOICE_CHARGES_SHEET_NAME,
        row: row.sourceRow,
        column: 'Charge',
        message: `charge "${name}" is listed more than once; keep one row`,
      });
      continue;
    }
    const mapping: MasArYardChargeMapping = {
      item: cellText(row.values.chargeType),
      revenueAccount: cellText(row.values.revenueAccount),
      costCenter: cellText(row.values.costCenter),
      billingCode: cellText(row.values.billingCode),
      verified: APPROVED.has(cellText(row.values.approved).toUpperCase()),
    };
    overlay.charges[key] = mapping;
  }

  // --- Shipping Lines sheet -----------------------------------------------
  if (linesSheet) {
    const lineRows = readSheet<MasShippingLineField>(
      linesSheet,
      MAS_SHIPPING_LINE_FIELDS,
      MAS_SHIPPING_LINE_HEADERS,
      MAS_SHIPPING_LINE_REQUIRED_FIELDS,
      1000,
    ).rows;
    for (const row of lineRows) {
      const name = cellText(row.values.shippingLine);
      const key = normalizeMasArKey(name);
      if (!name) continue;
      if (overlay.shippingLines[key]) {
        issues.push({
          sheet: MAS_INVOICE_SHIPPING_LINES_SHEET_NAME,
          row: row.sourceRow,
          column: 'Shipping Line',
          message: `shipping line "${name}" is listed more than once; keep one row`,
        });
        continue;
      }
      const mapping: MasArYardShippingLineMapping = {
        group: cellText(row.values.group),
        billingClassification: cellText(row.values.billingClassification),
      };
      overlay.shippingLines[key] = mapping;
    }
  }

  // --- Line Billing Codes sheet (optional) ------------------------------------
  const lineBillingSheet = workbook.getWorksheet(MAS_LINE_BILLING_SHEET_NAME);
  if (lineBillingSheet) {
    const lineRows = readSheet<MasLineBillingField>(
      lineBillingSheet,
      MAS_LINE_BILLING_FIELDS,
      MAS_LINE_BILLING_HEADERS,
      MAS_LINE_BILLING_REQUIRED_FIELDS,
      1000,
    ).rows;
    for (const row of lineRows) {
      const line = cellText(row.values.shippingLine);
      const charge = cellText(row.values.charge);
      const code = cellText(row.values.billingCode);
      if (!line && !charge && !code) continue;
      if (!line || !charge || !code) {
        issues.push({
          sheet: MAS_LINE_BILLING_SHEET_NAME,
          row: row.sourceRow,
          column: 'Billing Code',
          message: 'shipping line, charge and billing code are all required',
        });
        continue;
      }
      const key = masLineBillingKey(line, charge);
      if (overlay.lineBillingCodes?.[key]) {
        issues.push({
          sheet: MAS_LINE_BILLING_SHEET_NAME,
          row: row.sourceRow,
          column: 'Shipping Line',
          message: `"${line}" with charge "${charge}" is listed more than once; keep one row`,
        });
        continue;
      }
      overlay.lineBillingCodes = { ...overlay.lineBillingCodes, [key]: code };
    }
  }

  // --- Invoices sheet -----------------------------------------------------
  const invoiceRows = readSheet<MasInvoiceField>(
    invoicesSheet,
    MAS_INVOICE_FIELDS,
    MAS_INVOICE_HEADERS,
    MAS_INVOICE_REQUIRED_FIELDS,
    MAS_INVOICES_MAX_ROWS,
  ).rows;

  const seen = new Map<string, number>();
  const rows: AccountReceivableYardFileModel[] = [];
  for (const row of invoiceRows) {
    const v = row.values;
    const problems: MasInvoiceIssue[] = [];
    const fail = (field: MasInvoiceField, message: string): void => {
      problems.push({
        sheet: MAS_INVOICES_SHEET_NAME,
        row: row.sourceRow,
        column: MAS_INVOICE_DISPLAY_HEADERS[field],
        message,
      });
    };

    for (const field of CRITICAL_FORMULA_FIELDS) {
      if (isFormula(v[field])) {
        fail(field, 'this cell is a formula; enter the value itself');
      }
    }

    for (const field of MAS_INVOICE_REQUIRED_FIELDS) {
      if (cellText(v[field]) === '') fail(field, 'a value is required');
    }

    const date = parseDate(v.date);
    if (cellText(v.date) !== '' && !date) {
      fail('date', 'use a real date (yyyy-mm-dd or dd-mm-yyyy)');
    }
    const due = cellText(v.dueDate) === '' ? null : parseDate(v.dueDate);
    if (cellText(v.dueDate) !== '' && !due) {
      fail('dueDate', 'use a real date (yyyy-mm-dd or dd-mm-yyyy)');
    }
    const paid =
      cellText(v.paymentDate) === '' ? null : parseDate(v.paymentDate);
    if (cellText(v.paymentDate) !== '' && !paid) {
      fail('paymentDate', 'use a real date (yyyy-mm-dd or dd-mm-yyyy)');
    }

    const typeText = cellText(v.documentType).toUpperCase();
    let credit = false;
    if (typeText === '' || typeText === 'INVOICE') credit = false;
    else if (typeText === 'CREDIT NOTE' || typeText === 'CREDIT') credit = true;
    else {
      fail('documentType', 'use Invoice or Credit note');
    }

    const invoice = cellText(v.invoiceNumber);
    if (invoice.length > MAX_INVOICE_NUMBER_LENGTH) {
      fail(
        'invoiceNumber',
        `longer than ${MAX_INVOICE_NUMBER_LENGTH} characters`,
      );
    }
    if (invoice && !/\d/.test(invoice)) {
      fail('invoiceNumber', 'the invoice number needs at least one digit');
    }
    if (invoice) {
      const key = `${credit ? 'CN' : 'INV'}|${invoice}`;
      const first = seen.get(key);
      if (first !== undefined) {
        fail(
          'invoiceNumber',
          `${credit ? 'credit note' : 'invoice'} ${invoice} is already on row ${first}; keep one`,
        );
      } else {
        seen.set(key, row.sourceRow);
      }
    }

    const customer = cellText(v.customer);
    if (customer.length > MAX_CUSTOMER_NAME_LENGTH) {
      fail('customer', `longer than ${MAX_CUSTOMER_NAME_LENGTH} characters`);
    }

    const currency = cellText(v.currency).toUpperCase();
    if (currency !== '' && !/^[A-Z]{3}$/.test(currency)) {
      fail('currency', 'use a 3-letter currency code');
    }

    const value = parseMinor(v.value);
    const vat = parseMinor(v.vat);
    const total = parseMinor(v.total);
    for (const [field, amount] of [
      ['value', value],
      ['vat', vat],
      ['total', total],
    ] as const) {
      if (cellText(v[field]) === '') continue;
      if (!amount.ok) fail(field, amount.message);
      else if (amount.minor < 0) {
        fail(
          field,
          'must not be negative; enter credit notes as positive amounts with Document Type "Credit note"',
        );
      }
    }
    if (value.ok && vat.ok && total.ok) {
      if (total.minor <= 0) fail('total', 'must be greater than zero');
      if (value.minor + vat.minor !== total.minor) {
        fail(
          'total',
          `Value + VAT is ${((value.minor + vat.minor) / 100).toFixed(2)}, but Total is ${(total.minor / 100).toFixed(2)}`,
        );
      }
    }

    if (problems.length > 0) {
      issues.push(...problems);
      continue;
    }

    const charge = cellText(v.charge);
    const original = cellText(v.originalInvoice);
    const movement = ['IN', 'OUT'].includes(charge.toUpperCase()) ? charge : '';
    rows.push({
      source: cellText(v.yard),
      'Document type': credit ? 'credit' : 'invoice',
      'invoice type': 'Service',
      MovementType: movement,
      'Invoice No.': credit ? original : invoice,
      'Crdt No.': credit ? invoice : '0',
      IssueDate: date as Date,
      'Due Date': (due ?? date) as Date,
      'Payment Date': paid ?? undefined,
      'Bill to Party': customer,
      'Tax No': cellText(v.taxNo),
      'Container No': cellText(v.containerNo),
      'Booking No.': cellText(v.billOfLading),
      'Size/Type': cellText(v.containerType),
      'Bill Number': cellText(v.permitNo),
      'Description of charges': charge,
      Amount: (value as { minor: number }).minor / 100,
      VAT: (vat as { minor: number }).minor / 100,
      TOTAL: (total as { minor: number }).minor / 100,
      Curr: currency,
      'created By': cellText(v.enteredBy),
      'Payment By': cellText(v.enteredBy),
      'Shipping Line': cellText(v.shippingLine),
      UniqueId: row.sourceRow,
    });
  }

  return { rows, overlay, issues };
}
