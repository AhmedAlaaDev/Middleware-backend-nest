import { Injectable } from '@nestjs/common';

import {
  buildConversion,
  conversionKey,
  D365RateRow,
  YardConversionResult,
} from './yard-invoice-currency';

import { D365FOClientService } from '@/modules/d365fo/services/d365fo-client.service';
import { ExchangeRateService } from '@/modules/d365fo/services/exchange-rate.service';
import { ODataQueryBuilderService } from '@/modules/d365fo/services/odata-query-builder.service';

export interface YardConversionRequest {
  paymentCurrency: string;
  invoiceCurrency: string;
  /** Payment date, YYYY-MM-DD. */
  date: string;
}

/**
 * Reads the company's accounting currency, its exchange-rate type and the
 * ExchangeRates rows a set of receipts needs, all live from D365 (read-only),
 * and builds one conversion per payment currency, invoice currency and date.
 * A failed read blocks the affected receipts; nothing falls back to a rate of 1.
 */
@Injectable()
export class YardInvoiceRateResolver {
  constructor(
    private readonly d365: D365FOClientService,
    private readonly query: ODataQueryBuilderService,
    private readonly rates: ExchangeRateService,
  ) {}

  public async resolve(
    company: string,
    requests: YardConversionRequest[],
  ): Promise<Map<string, YardConversionResult>> {
    const results = new Map<string, YardConversionResult>();
    if (requests.length === 0) return results;
    const fail = (message: string) => {
      for (const r of requests) {
        results.set(
          conversionKey(r.paymentCurrency, r.invoiceCurrency, r.date),
          { status: 'ERROR', message },
        );
      }
      return results;
    };

    let ledger: { accountingCurrency: string; rateType: string };
    try {
      ledger = await this.readLedger(company);
    } catch (error) {
      return fail(
        `the company's accounting currency and exchange-rate type could not be read from D365 (${errorText(error)})`,
      );
    }

    const dates = requests
      .map((r) => r.date)
      .filter(Boolean)
      .sort();
    const foreign = [
      ...new Set(
        requests
          .flatMap((r) => [r.paymentCurrency, r.invoiceCurrency])
          .map((c) => c.trim().toUpperCase())
          .filter((c) => c && c !== ledger.accountingCurrency),
      ),
    ].sort();

    let rows: D365RateRow[] = [];
    if (foreign.length > 0 && dates.length > 0) {
      try {
        const reads = await Promise.all(
          foreign.flatMap((currency) =>
            [
              [currency, ledger.accountingCurrency],
              [ledger.accountingCurrency, currency],
            ].map(([fromCurrency, toCurrency]) =>
              this.rates.getExchangeRatesForCurrencyRange(company, {
                rateType: ledger.rateType,
                fromCurrency,
                toCurrency,
                startDate: dates[0],
                endDate: dates[dates.length - 1],
                useCache: false,
              }),
            ),
          ),
        );
        rows = reads.flat() as unknown as D365RateRow[];
      } catch (error) {
        return fail(
          `exchange rates could not be read from D365 (${errorText(error)})`,
        );
      }
    }

    for (const r of requests) {
      const key = conversionKey(r.paymentCurrency, r.invoiceCurrency, r.date);
      if (results.has(key)) continue;
      results.set(
        key,
        /^\d{4}-\d{2}-\d{2}$/.test(r.date)
          ? buildConversion({
              paymentCurrency: r.paymentCurrency,
              invoiceCurrency: r.invoiceCurrency,
              accountingCurrency: ledger.accountingCurrency,
              rateType: ledger.rateType,
              date: r.date,
              rows,
            })
          : {
              status: 'ERROR',
              message: `payment date "${r.date}" is not a valid date`,
            },
      );
    }
    return results;
  }

  private async readLedger(
    company: string,
  ): Promise<{ accountingCurrency: string; rateType: string }> {
    const response = await this.d365.get<{
      AccountingCurrency?: string;
      ExchangeRateType?: string;
    }>(
      this.query.buildQuery('/data/Ledgers', {
        filter: this.query.eq('LegalEntityId', company.toUpperCase()),
        select: ['AccountingCurrency', 'ExchangeRateType'],
        top: 2,
        crossCompany: true,
      }),
      { useCache: false },
    );
    const rows = response.value ?? [];
    if (rows.length !== 1) {
      throw new Error(`${rows.length} ledger rows for ${company}`);
    }
    const accountingCurrency = String(rows[0].AccountingCurrency ?? '')
      .trim()
      .toUpperCase();
    const rateType = String(rows[0].ExchangeRateType ?? '').trim();
    if (!accountingCurrency || !rateType) {
      throw new Error('the ledger has no accounting currency or rate type');
    }
    return { accountingCurrency, rateType };
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 200) : 'read failed';
}
