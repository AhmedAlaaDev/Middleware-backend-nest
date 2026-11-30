import type { MasArYardCustomerDefaults } from '@/modules/accounts-receivable/mas-yard/mas-ar-yard.config';
import type { CreateCustomerDto } from '@/modules/master-data/dtos/create-customer.dto';

/** The part of a missing-master-data record the plan needs. */
export interface MasMissingCustomerRecord {
  missingField: 'CustomerAccount' | 'TaxExemptNumber';
  missingValue: string;
  formDefaults?: Record<string, unknown>;
}

export type MasCustomerPlan =
  | { ok: true; dto: CreateCustomerDto }
  | { ok: false; reason: string };

/** D365 limits: customer account 20 characters, party name 100. */
export const MAS_CUSTOMER_ACCOUNT_MAX = 20;
export const MAS_CUSTOMER_NAME_MAX = 100;

/**
 * Plans the customer for one missing tax number: the account is the configured prefix
 * plus the tax number, the name comes from the source row, and everything else from the
 * configured defaults. A missing default is named, never replaced by a guess.
 */
export function planMasCustomer(
  record: MasMissingCustomerRecord,
  defaults: MasArYardCustomerDefaults,
): MasCustomerPlan {
  if (record.missingField !== 'TaxExemptNumber') {
    return {
      ok: false,
      reason: `only missing tax numbers are created in bulk (this record is missing ${record.missingField})`,
    };
  }
  const taxNumber = record.missingValue.trim();
  if (!taxNumber) return { ok: false, reason: 'the tax number is empty' };

  const nameValue = record.formDefaults?.Name ?? record.formDefaults?.name;
  const name =
    typeof nameValue === 'string' ? nameValue.replace(/\s+/g, ' ').trim() : '';
  if (!name) {
    return {
      ok: false,
      reason: `no customer name came with tax number ${taxNumber}`,
    };
  }
  if (name.length > MAS_CUSTOMER_NAME_MAX) {
    return {
      ok: false,
      reason: `the customer name is longer than ${MAS_CUSTOMER_NAME_MAX} characters`,
    };
  }

  const missing = (
    [
      ['customerGroupId', defaults.customerGroupId],
      ['salesTaxGroup', defaults.salesTaxGroup],
      ['paymentTerms', defaults.paymentTerms],
      ['addressCountryRegionId', defaults.addressCountryRegionId],
      ['salesCurrencyCode', defaults.salesCurrencyCode],
    ] as Array<[string, string | null]>
  )
    .filter(([, value]) => !value)
    .map(([key]) => `customerDefaults.${key}`);
  if (missing.length > 0) {
    return { ok: false, reason: `not configured: ${missing.join(', ')}` };
  }

  const customerAccount = `${defaults.accountPrefix}${taxNumber}`;
  if (customerAccount.length > MAS_CUSTOMER_ACCOUNT_MAX) {
    return {
      ok: false,
      reason: `customer account "${customerAccount}" is longer than ${MAS_CUSTOMER_ACCOUNT_MAX} characters`,
    };
  }

  return {
    ok: true,
    dto: {
      customerAccount,
      name,
      customerGroupId: defaults.customerGroupId as string,
      salesTaxGroup: defaults.salesTaxGroup as string,
      paymentTerms: defaults.paymentTerms as string,
      partyType: defaults.partyType,
      isSalesTaxIncludedInPrices: defaults.isSalesTaxIncludedInPrices,
      addressCountryRegionId: defaults.addressCountryRegionId as string,
      salesCurrencyCode: defaults.salesCurrencyCode as string,
      taxExemptNumber: taxNumber,
    },
  };
}
