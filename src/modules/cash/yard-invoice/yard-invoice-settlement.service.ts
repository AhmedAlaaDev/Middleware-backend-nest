import { Injectable, Logger, Optional } from '@nestjs/common';

import {
  conversionKey,
  convertMicro,
  ratioToText,
  YardConversionResult,
} from './yard-invoice-currency';
import { microToString, parseDecimalToMicro } from './yard-invoice-decimal';
import {
  CREDIT_NOTE_PREFIXES,
  InvoiceSettlementRule,
  RECEIPT_PREFIXES,
} from './yard-invoice-flow';
import { YardInvoiceRateResolver } from './yard-invoice-rate.resolver';

import { getCurrencyDecimals } from '@/modules/cash/processors/outbound/vendor-payment/utils/money.util';
import { D365FOClientService } from '@/modules/d365fo/services/d365fo-client.service';
import { ODataQueryBuilderService } from '@/modules/d365fo/services/odata-query-builder.service';

/**
 * Settles the Yard receipts of a posted customer payment journal to their open
 * invoices. Runs only when YARD_INVOICE_SETTLEMENT_ENABLED is 'true'.
 *
 * Safety rules:
 * - Every receipt must match exactly one open invoice (same customer, currency
 *   and amount). If any receipt does not, nothing is settled.
 * - With the SETTLE_AVAILABLE settlement rule (ShipLink), the receipts of an
 *   invoice settle min(received, open) in journal line order. An excess stays
 *   open on the receipt; a shortfall stays open on the invoice.
 * - A receipt in another currency (ShipLink, only when cross-currency is
 *   enabled) is converted at the D365 payment-date rates of both currencies.
 *   The receipt line's own posted rate must equal the D365 rate, or nothing is
 *   settled. The marking sends the amount in the invoice currency and leaves
 *   InvoiceToPaymentCrossRate at 0 for D365 to fill; the stored cross rate is
 *   read back and reported.
 * - D365 posts any exchange difference itself when it settles; nothing here
 *   creates an adjustment line.
 * - Lines that are already settled are skipped, so a retried job is safe.
 * - Writes are sent one at a time with no client retries. Three failures in a
 *   row stop the run.
 * - The result is read back and reported as a count and a total.
 */
export const YARD_INVOICE_SETTLEMENT_FLAG = 'YARD_INVOICE_SETTLEMENT_ENABLED';

const CHUNK_SIZE = 40;
const MAX_CONSECUTIVE_FAILURES = 3;
const AMOUNT_TOLERANCE = 0.005;
const MAX_REPORTED_PROBLEMS = 20;

export function isYardInvoiceSettlementEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env[YARD_INVOICE_SETTLEMENT_FLAG] === 'true';
}

export interface YardJournalLine {
  LineNumber: number;
  TransactionText: string;
  AccountDisplayValue: string;
  CreditAmount: number;
  DebitAmount: number;
  CurrencyCode: string;
  /** Journal rate x100, as posted on the receipt line. */
  ExchangeRate?: number;
  TransactionDate?: string;
}

/**
 * Receipt amount in the invoice currency, or a reason it cannot be converted.
 * Called only when the receipt and invoice currencies differ.
 */
export type YardReceiptConverter = (
  line: YardJournalLine,
  amount: number,
  invoice: YardOpenInvoice,
) => { amount: number } | { problem: string };

export interface YardOpenInvoice {
  Invoice: string;
  AccountNum: string;
  CurrencyCode: string;
  AmountCur: number;
  SettleAmountCur: number;
  Voucher: string;
  Closed?: string | null;
  DueDate: string;
}

export interface YardSettlementItem {
  journalLineNumber: number;
  invoiceNumber: string;
  amount: number;
  dueDate: string;
}

export interface YardSettlementOptions {
  /** Default BLOCK. */
  settlementRule?: InvoiceSettlementRule;
  /**
   * SETTLE_AVAILABLE only: amount already marked by this journal per invoice,
   * so a retried run does not allocate the same open balance twice.
   */
  alreadyMarkedByInvoice?: Map<string, number>;
  /**
   * SETTLE_AVAILABLE only: converts a receipt in another currency. Without it a
   * currency difference stops the run.
   */
  convert?: YardReceiptConverter;
}

function toCents(amount: number): number {
  return Math.round(amount * 100);
}

export interface YardSettlementReport {
  journalBatchNumber: string;
  company: string;
  yardLines: number;
  alreadySettled: number;
  toSettle: number;
  settled: number;
  failed: number;
  stoppedEarly: boolean;
  problems: string[];
  verifiedRows: number;
  verifiedTotal: number;
  /**
   * Cross-currency markings read back from D365: the amount marked in the
   * invoice currency, the cross rate D365 stored and the rate expected here.
   */
  crossCurrencyMarkings: {
    journalLineNumber: number;
    invoiceNumber: string;
    settlementAmountInInvoiceCurrency: number;
    invoiceToPaymentCrossRate: number;
    expectedCrossRate: string;
  }[];
}

/** Yard receipt invoice number from the journal line text. */
export function yardInvoiceOf(line: YardJournalLine): string {
  const text = line.TransactionText ?? '';
  const prefix =
    [...RECEIPT_PREFIXES, ...CREDIT_NOTE_PREFIXES].find((p) =>
      text.startsWith(p),
    ) ?? '';
  return text.slice(prefix.length).trim();
}

export function isYardReceiptLine(line: YardJournalLine): boolean {
  const text = line.TransactionText ?? '';
  return [...RECEIPT_PREFIXES, ...CREDIT_NOTE_PREFIXES].some((p) =>
    text.startsWith(p),
  );
}

/** A Yard credit note line: a customer debit settled to the credit note. */
export function isYardCreditNoteLine(line: YardJournalLine): boolean {
  const text = line.TransactionText ?? '';
  return CREDIT_NOTE_PREFIXES.some((p) => text.startsWith(p));
}

/**
 * Pure matching step. Each receipt needs exactly one open invoice row with the
 * same customer, currency and amount. Returns the settlement plan only when
 * every receipt matches; otherwise returns the problems and no plan items.
 */
export function planYardSettlements(
  lines: YardJournalLine[],
  openByInvoice: Map<string, YardOpenInvoice[]>,
  options: YardSettlementOptions = {},
): { plan: YardSettlementItem[]; problems: string[] } {
  const leaveExcess = options.settlementRule === 'SETTLE_AVAILABLE';
  const plan: YardSettlementItem[] = [];
  const problems: string[] = [];

  // A customer may pay one invoice in several receipts (separate transfers, each
  // with its own reference). Receipts are matched per invoice: together they must
  // equal the open balance, and each receipt is settled for its own amount.
  const linesByInvoice = new Map<string, YardJournalLine[]>();
  for (const line of lines) {
    const invoice = yardInvoiceOf(line);
    const list = linesByInvoice.get(invoice) ?? [];
    list.push(line);
    linesByInvoice.set(invoice, list);
  }

  for (const [invoice, invoiceLines] of linesByInvoice) {
    const creditNote = isYardCreditNoteLine(invoiceLines[0]);
    if (
      invoiceLines.some((line) => isYardCreditNoteLine(line) !== creditNote)
    ) {
      problems.push(
        `${invoice}: receipts and credit notes are mixed on one invoice`,
      );
      continue;
    }
    const candidates = (openByInvoice.get(invoice) ?? []).filter(
      creditNote ? isOpenCreditNote : isOpenInvoice,
    );
    if (candidates.length === 0) {
      problems.push(`${invoice}: no open invoice in D365`);
      continue;
    }
    if (candidates.length > 1) {
      problems.push(
        `${invoice}: ${candidates.length} open invoice rows (ambiguous)`,
      );
      continue;
    }
    const invoiceRow = candidates[0];
    const openAmount = creditNote
      ? Math.abs(Number(invoiceRow.AmountCur)) -
        Math.abs(Number(invoiceRow.SettleAmountCur ?? 0))
      : Number(invoiceRow.AmountCur) - Number(invoiceRow.SettleAmountCur ?? 0);

    const receiptAmounts = invoiceLines.map((line) =>
      Math.abs(Number(line.CreditAmount ?? 0) - Number(line.DebitAmount ?? 0)),
    );
    const invoiceProblems: string[] = [];
    // ShipLink: receipts settle what is available; the rest stays open on the
    // receipt or the invoice. Credit notes keep the exact rule.
    const settleAvailable = leaveExcess && !creditNote;
    // Amount of each receipt in the invoice currency.
    const amounts = invoiceLines.map((line, index) => {
      const sameCurrency =
        String(invoiceRow.CurrencyCode ?? '').trim() ===
        String(line.CurrencyCode ?? '').trim();
      if (sameCurrency || !settleAvailable || !options.convert) {
        return receiptAmounts[index];
      }
      const converted = options.convert(
        line,
        receiptAmounts[index],
        invoiceRow,
      );
      if ('problem' in converted) {
        invoiceProblems.push(
          `${invoice} (line ${line.LineNumber}): ${converted.problem}`,
        );
        return 0;
      }
      return converted.amount;
    });
    const openCents =
      toCents(openAmount) -
      toCents(options.alreadyMarkedByInvoice?.get(invoice) ?? 0);
    for (const line of invoiceLines) {
      const issues: string[] = [];
      if (invoiceRow.AccountNum !== line.AccountDisplayValue) {
        issues.push(
          `customer ${line.AccountDisplayValue} vs invoice ${invoiceRow.AccountNum}`,
        );
      }
      if (
        String(invoiceRow.CurrencyCode ?? '').trim() !==
          String(line.CurrencyCode ?? '').trim() &&
        !(settleAvailable && options.convert)
      ) {
        issues.push(
          `currency ${line.CurrencyCode} vs ${invoiceRow.CurrencyCode}`,
        );
      }
      if (invoiceLines.length === 1 && !settleAvailable) {
        const amount = amounts[0];
        if (Math.abs(openAmount - amount) > AMOUNT_TOLERANCE) {
          issues.push(`receipt ${amount} vs open ${openAmount}`);
        }
      }
      if (issues.length > 0) {
        invoiceProblems.push(
          `${invoice} (line ${line.LineNumber}): ${issues.join('; ')}`,
        );
      }
    }
    if (settleAvailable) {
      // A shortfall is applied as a partial settlement; nothing open is a problem
      // only when this journal has not marked the invoice already.
      if (openCents <= 0 && !options.alreadyMarkedByInvoice?.get(invoice)) {
        invoiceProblems.push(`${invoice}: nothing is open on the invoice`);
      }
    } else if (invoiceLines.length > 1) {
      const total = amounts.reduce((sum, amount) => sum + amount, 0);
      if (Math.abs(openAmount - total) > AMOUNT_TOLERANCE) {
        invoiceProblems.push(
          `${invoice}: ${invoiceLines.length} receipts total ${total} vs open ${openAmount}`,
        );
      }
    }
    if (invoiceProblems.length > 0) {
      problems.push(...invoiceProblems);
      continue;
    }
    if (settleAvailable) {
      // Settle up to the open balance in journal line order; a receipt keeps what
      // it does not settle as open customer credit, and a shortfall stays open on
      // the invoice.
      let remainingCents = openCents;
      invoiceLines
        .map((line, index) => ({ line, cents: toCents(amounts[index]) }))
        .sort((a, b) => Number(a.line.LineNumber) - Number(b.line.LineNumber))
        .forEach(({ line, cents }) => {
          const settleCents = Math.min(cents, remainingCents);
          if (settleCents <= 0) return;
          remainingCents -= settleCents;
          plan.push({
            journalLineNumber: Number(line.LineNumber),
            invoiceNumber: invoice,
            amount: settleCents / 100,
            dueDate: invoiceRow.DueDate,
          });
        });
      continue;
    }
    invoiceLines.forEach((line, index) => {
      const amount = amounts[index];
      plan.push({
        journalLineNumber: Number(line.LineNumber),
        invoiceNumber: invoice,
        // A credit note is marked with a negative settlement amount.
        amount: creditNote ? -amount : amount,
        dueDate: invoiceRow.DueDate,
      });
    });
  }

  // All or nothing: a single unmatched receipt means no settlement plan at all.
  if (problems.length > 0) return { plan: [], problems };
  plan.sort((a, b) => a.journalLineNumber - b.journalLineNumber);
  return { plan, problems };
}

function isOpenCreditNote(row: YardOpenInvoice): boolean {
  if (!(Number(row.AmountCur) < 0) || !String(row.Voucher ?? '').trim()) {
    return false;
  }
  return !row.Closed || String(row.Closed).startsWith('1900');
}

function isOpenInvoice(row: YardOpenInvoice): boolean {
  if (!(Number(row.AmountCur) > 0) || !String(row.Voucher ?? '').trim()) {
    return false;
  }
  return !row.Closed || String(row.Closed).startsWith('1900');
}

function escapeOData(value: string): string {
  return value.replace(/'/g, "''");
}

@Injectable()
export class YardInvoiceSettlementService {
  private readonly logger = new Logger(YardInvoiceSettlementService.name);

  constructor(
    private readonly d365: D365FOClientService,
    private readonly query: ODataQueryBuilderService,
    @Optional() private readonly rates?: YardInvoiceRateResolver,
  ) {}

  async settleJournal(input: {
    company: string;
    journalBatchNumber: string;
    settlementRule?: InvoiceSettlementRule;
    /** SETTLE_AVAILABLE: settle receipts in a currency other than the invoice's. */
    crossCurrencyEnabled?: boolean;
  }): Promise<YardSettlementReport> {
    const { company, journalBatchNumber } = input;
    const settlementRule = input.settlementRule ?? 'EXACT';
    const journal = escapeOData(journalBatchNumber);
    const report: YardSettlementReport = {
      journalBatchNumber,
      company,
      yardLines: 0,
      alreadySettled: 0,
      toSettle: 0,
      settled: 0,
      failed: 0,
      stoppedEarly: false,
      problems: [],
      verifiedRows: 0,
      verifiedTotal: 0,
      crossCurrencyMarkings: [],
    };

    const lines = (
      await this.readAll<YardJournalLine>(
        this.query.buildQuery('/data/CustomerPaymentJournalLines', {
          filter: `dataAreaId eq '${escapeOData(company)}' and JournalBatchNumber eq '${journal}'`,
          select: [
            'LineNumber',
            'TransactionText',
            'AccountDisplayValue',
            'CreditAmount',
            'DebitAmount',
            'CurrencyCode',
            'ExchangeRate',
            'TransactionDate',
          ],
          top: 5000,
          crossCompany: true,
        }),
      )
    ).filter(isYardReceiptLine);
    report.yardLines = lines.length;

    const settledRows = await this.readSettled(
      company,
      journal,
      settlementRule === 'SETTLE_AVAILABLE',
    );
    const settledLines = new Set(
      settledRows.map((row) => Number(row.JournalLineNumber)),
    );
    const todo = lines.filter(
      (line) => !settledLines.has(Number(line.LineNumber)),
    );
    report.alreadySettled = lines.length - todo.length;
    report.toSettle = todo.length;
    if (todo.length === 0) {
      return this.verify(report, company, journal);
    }

    const openByInvoice = await this.readOpenInvoices(company, [
      ...new Set(todo.map(yardInvoiceOf)),
    ]);
    const alreadyMarkedByInvoice = new Map<string, number>();
    if (settlementRule === 'SETTLE_AVAILABLE') {
      for (const row of settledRows) {
        const invoice = String(row.InvoiceNumber ?? '').trim();
        alreadyMarkedByInvoice.set(
          invoice,
          (alreadyMarkedByInvoice.get(invoice) ?? 0) +
            Math.abs(Number(row.SettlementAmountInInvoiceCurrency ?? 0)),
        );
      }
    }
    const crossCurrency =
      settlementRule === 'SETTLE_AVAILABLE'
        ? await this.crossCurrencyConverter(
            company,
            todo,
            openByInvoice,
            input.crossCurrencyEnabled === true,
          )
        : undefined;
    const { plan, problems } = planYardSettlements(todo, openByInvoice, {
      settlementRule,
      alreadyMarkedByInvoice,
      convert: crossCurrency?.convert,
    });
    if (problems.length > 0) {
      report.problems = problems.slice(0, MAX_REPORTED_PROBLEMS);
      report.toSettle = 0;
      this.logger.warn(
        `Yard settlement for ${journalBatchNumber} stopped before writing: ${problems.length} receipt(s) do not match`,
      );
      return this.verify(report, company, journal);
    }

    const endpoint = this.query.buildQuery(
      '/data/PaymentJournalLineSettledInvoices',
      {
        crossCompany: true,
      },
    );
    let consecutiveFailures = 0;
    for (const item of plan) {
      const body = {
        JournalLineCompany: company,
        JournalBatchNumber: journalBatchNumber,
        JournalLineNumber: item.journalLineNumber,
        InvoiceNumber: item.invoiceNumber,
        InvoiceCompany: company,
        InvoiceDueDate: item.dueDate,
        InvoiceToPaymentCrossRate: 0,
        SettlementAmountInInvoiceCurrency: item.amount,
        CashDiscountToTakeInInvoiceCurrency: 0,
      };
      try {
        // retries: 0 so a timed-out write is never sent twice.
        await this.d365.post(endpoint, body, { retries: 0 });
        report.settled += 1;
        consecutiveFailures = 0;
      } catch (error) {
        report.failed += 1;
        consecutiveFailures += 1;
        report.problems.push(
          `line ${item.journalLineNumber} ${item.invoiceNumber}: write failed (${error instanceof Error ? error.name : 'error'})`,
        );
        if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
          report.stoppedEarly = true;
          break;
        }
      }
    }
    return this.verify(report, company, journal, crossCurrency?.expected);
  }

  /**
   * Converter for receipts whose currency differs from their invoice's. The
   * D365 rates of both currencies on the receipt date give the cross rate. The
   * receipt line must have been posted at the same payment-currency rate.
   */
  private async crossCurrencyConverter(
    company: string,
    lines: YardJournalLine[],
    openByInvoice: Map<string, YardOpenInvoice[]>,
    enabled: boolean,
  ): Promise<
    { convert: YardReceiptConverter; expected: Map<number, string> } | undefined
  > {
    const invoiceCurrency = (line: YardJournalLine) =>
      String(
        (openByInvoice.get(yardInvoiceOf(line)) ?? []).find(isOpenInvoice)
          ?.CurrencyCode ?? '',
      ).trim();
    const crossLines = lines.filter((line) => {
      const target = invoiceCurrency(line);
      return target !== '' && target !== String(line.CurrencyCode ?? '').trim();
    });
    if (crossLines.length === 0) return undefined;

    const expected = new Map<number, string>();
    const date = (line: YardJournalLine) =>
      String(line.TransactionDate ?? '').slice(0, 10);
    let conversions = new Map<string, YardConversionResult>();
    if (enabled && this.rates) {
      conversions = await this.rates.resolve(
        company,
        crossLines.map((line) => ({
          paymentCurrency: String(line.CurrencyCode ?? ''),
          invoiceCurrency: invoiceCurrency(line),
          date: date(line),
        })),
      );
    }
    const convert: YardReceiptConverter = (line, amount, invoice) => {
      if (!enabled) {
        return {
          problem: `receipt in ${line.CurrencyCode} for an invoice in ${invoice.CurrencyCode}; cross-currency settlement is not enabled`,
        };
      }
      const result = conversions.get(
        conversionKey(
          String(line.CurrencyCode ?? ''),
          String(invoice.CurrencyCode ?? ''),
          date(line),
        ),
      );
      if (!result || result.status !== 'OK') {
        return {
          problem: `no D365 rate to convert ${line.CurrencyCode} to ${invoice.CurrencyCode} on ${date(line)}${result?.status === 'ERROR' ? ` (${result.message})` : ''}`,
        };
      }
      const conversion = result.conversion;
      const posted = Number(line.ExchangeRate ?? 0);
      if (
        conversion.receiptExchangeRate > 0 &&
        Math.abs(posted - conversion.receiptExchangeRate) > 1e-6
      ) {
        return {
          problem: `the receipt was posted at rate ${posted} but D365's ${conversion.rateType} rate on ${date(line)} is ${conversion.receiptExchangeRate}; settle it in D365`,
        };
      }
      const decimals = getCurrencyDecimals(String(invoice.CurrencyCode ?? ''));
      const inInvoice = convertMicro(
        parseDecimalToMicro(amount.toFixed(6)),
        conversion.crossRate,
        decimals,
      );
      expected.set(Number(line.LineNumber), ratioToText(conversion.crossRate));
      return { amount: Number(microToString(inInvoice)) };
    };
    return { convert, expected };
  }

  private async verify(
    report: YardSettlementReport,
    company: string,
    journal: string,
    expectedCrossRates?: Map<number, string>,
  ): Promise<YardSettlementReport> {
    const rows = await this.readSettled(company, journal, true);
    report.verifiedRows = rows.length;
    report.verifiedTotal = rows.reduce(
      (sum, row) => sum + Number(row.SettlementAmountInInvoiceCurrency ?? 0),
      0,
    );
    if (expectedCrossRates && expectedCrossRates.size > 0) {
      report.crossCurrencyMarkings = rows
        .filter((row) => expectedCrossRates.has(Number(row.JournalLineNumber)))
        .slice(0, MAX_REPORTED_PROBLEMS)
        .map((row) => ({
          journalLineNumber: Number(row.JournalLineNumber),
          invoiceNumber: String(row.InvoiceNumber ?? ''),
          settlementAmountInInvoiceCurrency: Number(
            row.SettlementAmountInInvoiceCurrency ?? 0,
          ),
          invoiceToPaymentCrossRate: Number(row.InvoiceToPaymentCrossRate ?? 0),
          expectedCrossRate:
            expectedCrossRates.get(Number(row.JournalLineNumber)) ?? '',
        }));
    }
    report.problems = report.problems.slice(0, MAX_REPORTED_PROBLEMS);
    return report;
  }

  /**
   * Settled rows for this journal batch of this company only. The journal batch
   * number is not unique across legal entities, so company is part of the filter.
   */
  private async readSettled(
    company: string,
    journal: string,
    withAmount = false,
  ): Promise<
    Array<{
      JournalLineNumber: number;
      SettlementAmountInInvoiceCurrency?: number;
      InvoiceNumber?: string;
      InvoiceToPaymentCrossRate?: number;
    }>
  > {
    return this.readAll(
      this.query.buildQuery('/data/PaymentJournalLineSettledInvoices', {
        filter: `JournalLineCompany eq '${escapeOData(company)}' and JournalBatchNumber eq '${journal}'`,
        select: withAmount
          ? [
              'JournalLineNumber',
              'InvoiceNumber',
              'SettlementAmountInInvoiceCurrency',
              'InvoiceToPaymentCrossRate',
            ]
          : ['JournalLineNumber'],
        top: 5000,
        crossCompany: true,
      }),
    );
  }

  private async readOpenInvoices(
    company: string,
    invoices: string[],
  ): Promise<Map<string, YardOpenInvoice[]>> {
    const byInvoice = new Map<string, YardOpenInvoice[]>();
    for (let i = 0; i < invoices.length; i += CHUNK_SIZE) {
      const chunk = invoices.slice(i, i + CHUNK_SIZE);
      const rows = await this.readAll<YardOpenInvoice>(
        this.query.buildQuery('/data/CustTransBiEntities', {
          filter: `dataAreaId eq '${escapeOData(company)}' and (${chunk
            .map((invoice) => `Invoice eq '${escapeOData(invoice)}'`)
            .join(' or ')})`,
          select: [
            'Invoice',
            'AccountNum',
            'CurrencyCode',
            'AmountCur',
            'SettleAmountCur',
            'Voucher',
            'Closed',
            'DueDate',
          ],
          top: 5000,
          crossCompany: true,
        }),
      );
      for (const row of rows) {
        const list = byInvoice.get(row.Invoice) ?? [];
        list.push(row);
        byInvoice.set(row.Invoice, list);
      }
    }
    return byInvoice;
  }

  private async readAll<T>(endpoint: string): Promise<T[]> {
    const response = await this.d365.get<T>(endpoint, { useCache: false });
    if (response['@odata.nextLink']) {
      throw new Error(
        'D365 returned a page continuation; the read is too large',
      );
    }
    return response.value ?? [];
  }
}
