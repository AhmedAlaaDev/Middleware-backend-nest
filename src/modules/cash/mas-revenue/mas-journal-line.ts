import type { MasJournalLine, MasRevenueReceipt } from './mas-revenue.types';

import {
  CASH_API_DIMENSION_FIELDS,
  normalizeCashCompositeDisplayValue,
} from '@/modules/cash/policies/cash-dimension.policy';

/**
 * Pure helpers for a template version 2 line. Which side holds the petty cash, and
 * whether cash goes in or out, is read from the row. It is never taken from a label.
 */

/** The D365 petty-cash (RCash) ID on the row: the account on whichever side is RCash. */
export function cashAccountIdOf(line: MasJournalLine): string {
  return line.accountType === 'RCash' ? line.account : line.offsetAccount;
}

/** The ledger composite on the row: the account on whichever side is Ledger. */
export function ledgerAccountOf(line: MasJournalLine): string {
  return line.accountType === 'Ledger' ? line.account : line.offsetAccount;
}

/**
 * A default dimension in the form the cash custom API takes: no main-account segment,
 * CostCenter first, every segment present. D365 displays the same value with a leading
 * empty main-account segment ("|2401|024|002|005|||"), which finance and the
 * configuration may use, so that form is converted. Returns '' when the value is blank,
 * has no CostCenter, or has more segments than the API knows.
 */
export function toCashApiDefaultDimension(value: string): string {
  const segments = normalizeCashCompositeDisplayValue(value).split('|');
  if (segments[0] === '') segments.shift();
  const size = CASH_API_DIMENSION_FIELDS.length;
  while (segments.length > size && segments[segments.length - 1] === '') {
    segments.pop();
  }
  if (!segments[0] || segments.length > size) return '';
  while (segments.length < size) segments.push('');
  return segments.join('|');
}

export type MasCashEffect = 'in' | 'out';

/**
 * Whether the line puts cash in or takes it out.
 *
 * The amount sits on the line\u2019s account side. When that side is the cash account, a
 * debit puts cash in and a credit takes it out. When the cash account is the offset,
 * the offset side is the opposite one: a debit on the ledger credits cash (out) and a
 * credit on the ledger debits cash (in). The finance examples follow this: a revenue
 * invoice debits RCash; an expense debits the ledger against an RCash offset; the
 * reversal of that expense credits the ledger.
 */
export function cashEffectOf(line: MasJournalLine): MasCashEffect {
  const cashIsAccount = line.accountType === 'RCash';
  const debit = line.side === 'debit';
  if (cashIsAccount) return debit ? 'in' : 'out';
  return debit ? 'out' : 'in';
}

export function isJournalReceipt(
  receipt: Pick<MasRevenueReceipt, 'journalLine'>,
): receipt is { journalLine: MasJournalLine } {
  return receipt.journalLine !== undefined;
}
