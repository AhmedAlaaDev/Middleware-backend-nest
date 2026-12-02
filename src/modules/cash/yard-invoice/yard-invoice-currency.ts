import { Micro, MICRO_SCALE, microToString } from './yard-invoice-decimal';

import { getCurrencyDecimals } from '@/modules/cash/processors/outbound/vendor-payment/utils/money.util';

/**
 * Currency conversion for invoice-driven receipts (ShipLink).
 *
 * Rate basis, verified read-only against D365 (company M-P, 2026-12-02):
 * - Ledgers: AccountingCurrency EGP, ExchangeRateType "Default".
 * - ExchangeRates rows are monthly periods with ConversionFactor "One"; Rate is
 *   the number of accounting-currency units for one unit of FromCurrency
 *   (USD -> EGP 48.75 for March 2026).
 * - Journal lines carry ExchangeRate scaled by 100 (5250 = 52.50).
 * - Invoice 000013639/Inv-SH (USD 10 booked at 47.20) was settled by EGP receipt
 *   CPay-000110162 on 2026-03-05 for EGP 487.50, which is USD 10 at that month's
 *   48.75. D365 posted the 15.50 difference itself as a realized exchange gain.
 *
 * So the amount applied to an invoice is the payment converted at the
 * payment-date rates of both currencies, never at the invoice's booked rate.
 * Every rate is an exact ratio; nothing is defaulted to 1.
 */

/** Exact positive ratio num / den. */
export interface Ratio {
  num: bigint;
  den: bigint;
}

const RATE_PATTERN = /^(\d+)(?:\.(\d+))?$/;

/** Parses a D365 rate (number or decimal text) into an exact ratio; null when not positive. */
export function parseRate(value: unknown): Ratio | null {
  let text: string;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null;
    text = String(value);
    if (/e/i.test(text)) text = value.toFixed(12);
  } else if (typeof value === 'string') {
    text = value.trim();
  } else {
    return null;
  }
  const match = RATE_PATTERN.exec(text);
  if (!match) return null;
  const [, whole, fraction = ''] = match;
  const num = BigInt(whole + fraction);
  if (num <= 0n) return null;
  return reduce({ num, den: 10n ** BigInt(fraction.length) });
}

function gcd(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y > 0n) [x, y] = [y, x % y];
  return x;
}

function reduce(r: Ratio): Ratio {
  const d = gcd(r.num, r.den);
  return d > 1n ? { num: r.num / d, den: r.den / d } : r;
}

export function invertRatio(r: Ratio): Ratio {
  return { num: r.den, den: r.num };
}

export function divideRatio(a: Ratio, b: Ratio): Ratio {
  return reduce({ num: a.num * b.den, den: a.den * b.num });
}

const ONE: Ratio = { num: 1n, den: 1n };

function divideRounded(numerator: bigint, denominator: bigint): bigint {
  const negative = numerator < 0n !== denominator < 0n;
  const n = numerator < 0n ? -numerator : numerator;
  const d = denominator < 0n ? -denominator : denominator;
  const q = (n * 2n + d) / (2n * d);
  return negative ? -q : q;
}

/** Decimal text of a ratio, half away from zero, trailing zeros trimmed. */
export function ratioToText(r: Ratio, decimals = 10): string {
  const scaled = divideRounded(r.num * 10n ** BigInt(decimals), r.den);
  const whole = scaled / 10n ** BigInt(decimals);
  const fraction = (scaled % 10n ** BigInt(decimals))
    .toString()
    .padStart(decimals, '0')
    .replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

/** amount x ratio, rounded half away from zero to the currency's minor unit. */
export function convertMicro(
  amount: Micro,
  ratio: Ratio,
  decimals: number,
): Micro {
  const unit = 10n ** BigInt(MICRO_SCALE - decimals);
  return divideRounded(amount * ratio.num, ratio.den * unit) * unit;
}

/** One ExchangeRates row as D365 returns it. */
export interface D365RateRow {
  FromCurrency?: string;
  ToCurrency?: string;
  RateTypeName?: string;
  StartDate?: string;
  EndDate?: string;
  Rate?: number | string;
  ConversionFactor?: string;
}

export type AccountingRateQuote =
  | {
      status: 'OK';
      currency: string;
      /** Accounting-currency units for one unit of `currency`. */
      toAccounting: Ratio;
      direction: 'ACCOUNTING_CURRENCY' | 'DIRECT' | 'INVERSE';
      /** The D365 row the rate came from, for audit. */
      source: string;
    }
  | {
      status: 'MISSING' | 'AMBIGUOUS' | 'UNSUPPORTED_SCALE';
      currency: string;
      message: string;
    };

function dateOnly(value: unknown): string {
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(
    typeof value === 'string' ? value : '',
  );
  return match ? match[1] : '';
}

function upper(value: unknown): string {
  return (typeof value === 'string' ? value : '').trim().toUpperCase();
}

/**
 * Rate of `currency` to the accounting currency on `date`, from D365
 * ExchangeRates rows of the ledger's rate type. A direct row (currency ->
 * accounting) wins; otherwise an inverse row (accounting -> currency) is
 * inverted exactly. Two different rates valid on the date, or a conversion
 * factor other than One, are reported instead of guessed.
 */
export function selectAccountingRate(
  rows: readonly D365RateRow[],
  currency: string,
  accountingCurrency: string,
  rateType: string,
  date: string,
): AccountingRateQuote {
  const from = upper(currency);
  const accounting = upper(accountingCurrency);
  if (!from) {
    return { status: 'MISSING', currency: from, message: 'currency is empty' };
  }
  if (from === accounting) {
    return {
      status: 'OK',
      currency: from,
      toAccounting: ONE,
      direction: 'ACCOUNTING_CURRENCY',
      source: `${from} is the accounting currency`,
    };
  }
  const valid = (f: string, t: string) =>
    rows.filter(
      (row) =>
        upper(row.FromCurrency) === f &&
        upper(row.ToCurrency) === t &&
        upper(row.RateTypeName || rateType) === upper(rateType) &&
        dateOnly(row.StartDate) !== '' &&
        dateOnly(row.StartDate) <= date &&
        (dateOnly(row.EndDate) === '' || dateOnly(row.EndDate) >= date),
    );

  for (const [f, t, direction] of [
    [from, accounting, 'DIRECT'],
    [accounting, from, 'INVERSE'],
  ] as const) {
    const matches = valid(f, t);
    if (matches.length === 0) continue;
    const scaled = matches.find(
      (row) => row.ConversionFactor && row.ConversionFactor !== 'One',
    );
    if (scaled) {
      return {
        status: 'UNSUPPORTED_SCALE',
        currency: from,
        message: `the D365 ${rateType} rate ${f} to ${t} on ${date} has conversion factor ${scaled.ConversionFactor}; only One is verified`,
      };
    }
    const ratios = matches.map((row) => parseRate(row.Rate));
    if (ratios.some((r) => r === null)) {
      return {
        status: 'MISSING',
        currency: from,
        message: `the D365 ${rateType} rate ${f} to ${t} on ${date} is not a positive number`,
      };
    }
    const distinct = [
      ...new Set((ratios as Ratio[]).map((r) => ratioToText(r, 12))),
    ];
    if (distinct.length > 1) {
      return {
        status: 'AMBIGUOUS',
        currency: from,
        message: `D365 has ${distinct.length} different ${rateType} rates ${f} to ${t} valid on ${date} (${distinct.join(', ')}); the rate is not guessed`,
      };
    }
    const rate = (ratios as Ratio[])[0];
    const row = matches[0];
    return {
      status: 'OK',
      currency: from,
      toAccounting: direction === 'DIRECT' ? rate : invertRatio(rate),
      direction,
      source: `D365 ExchangeRates ${rateType} ${f} to ${t} ${ratioToText(rate)} (${dateOnly(row.StartDate)} to ${dateOnly(row.EndDate) || 'open'})${direction === 'INVERSE' ? ', inverted' : ''}`,
    };
  }
  return {
    status: 'MISSING',
    currency: from,
    message: `D365 has no ${rateType} exchange rate between ${from} and ${accounting} valid on ${date}`,
  };
}

/** Rates used for one receipt: its accounting rate and the rate applied to the invoice. */
export interface YardCurrencyConversion {
  paymentCurrency: string;
  invoiceCurrency: string;
  accountingCurrency: string;
  rateType: string;
  /** Payment date; both rates are the ones valid on this date. */
  effectiveDate: string;
  /** Accounting units per payment-currency unit (the receipt's accounting rate). */
  paymentToAccounting: Ratio;
  /** Accounting units per invoice-currency unit on the payment date (not the booked rate). */
  invoiceToAccounting: Ratio;
  /** Invoice-currency units per payment-currency unit. */
  crossRate: Ratio;
  /** Journal ExchangeRate for the receipt line (x100); 0 for the accounting currency. */
  receiptExchangeRate: number;
  sources: string[];
}

export type YardConversionResult =
  | { status: 'OK'; conversion: YardCurrencyConversion }
  | { status: 'ERROR'; message: string };

export function buildConversion(input: {
  paymentCurrency: string;
  invoiceCurrency: string;
  accountingCurrency: string;
  rateType: string;
  date: string;
  rows: readonly D365RateRow[];
}): YardConversionResult {
  const payment = selectAccountingRate(
    input.rows,
    input.paymentCurrency,
    input.accountingCurrency,
    input.rateType,
    input.date,
  );
  if (payment.status !== 'OK') {
    return { status: 'ERROR', message: payment.message };
  }
  const invoice = selectAccountingRate(
    input.rows,
    input.invoiceCurrency,
    input.accountingCurrency,
    input.rateType,
    input.date,
  );
  if (invoice.status !== 'OK') {
    return { status: 'ERROR', message: invoice.message };
  }
  return {
    status: 'OK',
    conversion: {
      paymentCurrency: upper(input.paymentCurrency),
      invoiceCurrency: upper(input.invoiceCurrency),
      accountingCurrency: upper(input.accountingCurrency),
      rateType: input.rateType,
      effectiveDate: input.date,
      paymentToAccounting: payment.toAccounting,
      invoiceToAccounting: invoice.toAccounting,
      crossRate: divideRatio(payment.toAccounting, invoice.toAccounting),
      receiptExchangeRate:
        payment.direction === 'ACCOUNTING_CURRENCY'
          ? 0
          : Number(
              ratioToText(
                {
                  num: payment.toAccounting.num * 100n,
                  den: payment.toAccounting.den,
                },
                8,
              ),
            ),
      sources: [
        ...new Set(
          [payment, invoice]
            .filter((q) => q.direction !== 'ACCOUNTING_CURRENCY')
            .map((q) => q.source),
        ),
      ],
    },
  };
}

export function conversionKey(
  paymentCurrency: string,
  invoiceCurrency: string,
  date: string,
): string {
  return `${upper(paymentCurrency)}|${upper(invoiceCurrency)}|${date}`;
}

export type YardSettlementKind = 'EXACT' | 'PARTIAL' | 'OVERPAYMENT';

/** How one payment of an invoice is applied. Amounts are decimal text. */
export interface YardPaymentAllocation {
  paymentReference: string;
  /** Received, in the payment currency (the receipt line amount). */
  amount: string;
  /** The received amount in the invoice currency at the cross rate. */
  inInvoiceCurrency: string;
  /** Applied to the invoice, in the invoice currency. */
  applied: string;
  /** Left open on the receipt, in the payment currency. */
  excess: string;
}

/** Proposed settlement of one invoice, shown in the preview and re-derived at settlement. */
export interface YardSettlementProposal {
  kind: YardSettlementKind;
  paymentCurrency: string;
  paymentTotal: string;
  invoiceCurrency: string;
  openBalance: string;
  paymentInInvoiceCurrency: string;
  /** Applied to the invoice, in the invoice currency. */
  applied: string;
  /** Still open on the invoice after settlement, in the invoice currency. */
  invoiceRemaining: string;
  /** Left on the receipts as customer credit, in the payment currency. */
  receiptExcess: string;
  /** Null when payment and invoice share a currency. */
  rate: {
    crossRate: string;
    paymentToAccounting: string;
    invoiceToAccounting: string;
    accountingCurrency: string;
    rateType: string;
    effectiveDate: string;
    sources: string[];
  } | null;
  /**
   * Accounting-currency view of the applied (matched) portion only. Null when
   * the invoice is in the accounting currency or its booking was not read.
   */
  accounting: YardSettlementAccounting | null;
  allocations: YardPaymentAllocation[];
}

/**
 * What D365 records when it settles the applied portion. Verified against
 * D365 M-P settlement M-P-80107941 (EUR 5,007.64 receipt CPay-000062200 for
 * USD 5,862.85 of 000030784/Invoice booked at 49.00, rates 56.90 / 48.60):
 * settled at 284,934.51 EGP, realized exchange adjustment -2,345.14 EGP.
 * D365 posts this itself; Middleware sends no exchange-difference line.
 */
export interface YardSettlementAccounting {
  accountingCurrency: string;
  /** Applied invoice amount at the invoice currency's payment-date rate. */
  appliedAtPaymentRate: string;
  /** The same invoice amount at the invoice's booked rate (AmountMST / AmountCur). */
  appliedAtBookedRate: string;
  bookedRate: string;
  /** appliedAtPaymentRate - appliedAtBookedRate: positive is a gain, negative a loss. */
  realizedFx: string;
  direction: 'GAIN' | 'LOSS' | 'NONE';
}

/** Expected realized exchange difference on the applied portion of an invoice. */
export function previewAccounting(input: {
  applied: Micro;
  invoiceCurrency: string;
  conversion: YardCurrencyConversion | null;
  booking: { amountCur: Micro; amountMst: Micro } | null | undefined;
}): YardSettlementAccounting | null {
  const { conversion, booking } = input;
  if (!conversion || !booking || booking.amountCur === 0n) return null;
  if (upper(input.invoiceCurrency) === conversion.accountingCurrency)
    return null;
  const decimals = getCurrencyDecimals(conversion.accountingCurrency);
  const abs = (v: bigint) => (v < 0n ? -v : v);
  const booked = reduce({
    num: abs(booking.amountMst),
    den: abs(booking.amountCur),
  });
  const atPayment = convertMicro(
    input.applied,
    conversion.invoiceToAccounting,
    decimals,
  );
  const atBooked = convertMicro(input.applied, booked, decimals);
  const fx = atPayment - atBooked;
  return {
    accountingCurrency: conversion.accountingCurrency,
    appliedAtPaymentRate: microToString(atPayment),
    appliedAtBookedRate: microToString(atBooked),
    bookedRate: ratioToText(booked),
    realizedFx: microToString(fx),
    direction: fx > 0n ? 'GAIN' : fx < 0n ? 'LOSS' : 'NONE',
  };
}

/**
 * Applies the payments of one invoice, in order, up to its open balance.
 * Nothing is written off: a shortfall stays open on the invoice and an excess
 * stays open on the receipt. A rounding difference is reported like any other
 * difference.
 */
export function proposeSettlement(input: {
  payments: { paymentReference: string; amount: Micro }[];
  paymentCurrency: string;
  invoiceCurrency: string;
  openBalance: Micro;
  conversion: YardCurrencyConversion | null;
  /** Payment-date rates for the accounting view; defaults to `conversion`. */
  accountingConversion?: YardCurrencyConversion | null;
  booking?: { amountCur: Micro; amountMst: Micro } | null;
}): YardSettlementProposal {
  const paymentDecimals = getCurrencyDecimals(input.paymentCurrency);
  const invoiceDecimals = getCurrencyDecimals(input.invoiceCurrency);
  const cross = input.conversion?.crossRate ?? ONE;
  const crossCurrency =
    upper(input.paymentCurrency) !== upper(input.invoiceCurrency);
  if (crossCurrency && !input.conversion) {
    throw new Error('a cross-currency proposal needs a conversion');
  }

  let remaining = input.openBalance > 0n ? input.openBalance : 0n;
  let paymentTotal = 0n;
  let inInvoiceTotal = 0n;
  let appliedTotal = 0n;
  let excessTotal = 0n;
  const allocations: YardPaymentAllocation[] = [];
  for (const payment of input.payments) {
    const inInvoice = crossCurrency
      ? convertMicro(payment.amount, cross, invoiceDecimals)
      : payment.amount;
    const applied = inInvoice < remaining ? inInvoice : remaining;
    remaining -= applied;
    const excess =
      applied === inInvoice
        ? 0n
        : payment.amount -
          (crossCurrency
            ? convertMicro(applied, invertRatio(cross), paymentDecimals)
            : applied);
    paymentTotal += payment.amount;
    inInvoiceTotal += inInvoice;
    appliedTotal += applied;
    excessTotal += excess;
    allocations.push({
      paymentReference: payment.paymentReference,
      amount: microToString(payment.amount),
      inInvoiceCurrency: microToString(inInvoice),
      applied: microToString(applied),
      excess: microToString(excess),
    });
  }
  const open = input.openBalance > 0n ? input.openBalance : 0n;
  const kind: YardSettlementKind =
    inInvoiceTotal === open
      ? 'EXACT'
      : inInvoiceTotal < open
        ? 'PARTIAL'
        : 'OVERPAYMENT';
  const conversion = input.conversion;
  return {
    kind,
    paymentCurrency: upper(input.paymentCurrency),
    paymentTotal: microToString(paymentTotal),
    invoiceCurrency: upper(input.invoiceCurrency),
    openBalance: microToString(open),
    paymentInInvoiceCurrency: microToString(inInvoiceTotal),
    applied: microToString(appliedTotal),
    invoiceRemaining: microToString(open - appliedTotal),
    receiptExcess: microToString(excessTotal),
    rate:
      crossCurrency && conversion
        ? {
            crossRate: ratioToText(conversion.crossRate),
            paymentToAccounting: ratioToText(conversion.paymentToAccounting),
            invoiceToAccounting: ratioToText(conversion.invoiceToAccounting),
            accountingCurrency: conversion.accountingCurrency,
            rateType: conversion.rateType,
            effectiveDate: conversion.effectiveDate,
            sources: conversion.sources,
          }
        : null,
    accounting: previewAccounting({
      applied: appliedTotal,
      invoiceCurrency: input.invoiceCurrency,
      conversion: input.accountingConversion ?? conversion,
      booking: input.booking,
    }),
    allocations,
  };
}
