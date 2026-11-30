import { planMasCustomer } from './mas-customer-plan';

import type { MasArYardCustomerDefaults } from '@/modules/accounts-receivable/mas-yard/mas-ar-yard.config';

const DEFAULTS: MasArYardCustomerDefaults = {
  customerGroupId: 'DomesticC',
  salesTaxGroup: 'TAX',
  paymentTerms: 'Cash',
  partyType: 'Organization',
  isSalesTaxIncludedInPrices: 'No',
  addressCountryRegionId: 'EGY',
  salesCurrencyCode: 'EGP',
  accountPrefix: '',
};

const RECORD = {
  missingField: 'TaxExemptNumber' as const,
  missingValue: '100497772',
  formDefaults: { TaxExemptNumber: '100497772', Name: '  GIVAUDAN   EGYPT ' },
};

describe('planMasCustomer', () => {
  it('builds the customer from the tax number, the source name and the defaults', () => {
    const plan = planMasCustomer(RECORD, DEFAULTS);
    expect(plan).toEqual({
      ok: true,
      dto: {
        customerAccount: '100497772',
        name: 'GIVAUDAN EGYPT',
        customerGroupId: 'DomesticC',
        salesTaxGroup: 'TAX',
        paymentTerms: 'Cash',
        partyType: 'Organization',
        isSalesTaxIncludedInPrices: 'No',
        addressCountryRegionId: 'EGY',
        salesCurrencyCode: 'EGP',
        taxExemptNumber: '100497772',
      },
    });
  });

  it('adds the configured account prefix', () => {
    const plan = planMasCustomer(RECORD, { ...DEFAULTS, accountPrefix: 'C-' });
    expect(plan.ok && plan.dto.customerAccount).toBe('C-100497772');
  });

  it('names every default that is not configured', () => {
    const plan = planMasCustomer(RECORD, {
      ...DEFAULTS,
      customerGroupId: null,
      paymentTerms: null,
    });
    expect(plan).toEqual({
      ok: false,
      reason:
        'not configured: customerDefaults.customerGroupId, customerDefaults.paymentTerms',
    });
  });

  it('refuses a record without a name', () => {
    const plan = planMasCustomer({ ...RECORD, formDefaults: {} }, DEFAULTS);
    expect(plan.ok).toBe(false);
    expect(!plan.ok && plan.reason).toMatch(/no customer name/);
  });

  it('refuses a name or account that D365 would reject', () => {
    const longName = planMasCustomer(
      { ...RECORD, formDefaults: { Name: 'x'.repeat(101) } },
      DEFAULTS,
    );
    expect(!longName.ok && longName.reason).toMatch(/longer than 100/);
    const longAccount = planMasCustomer(RECORD, {
      ...DEFAULTS,
      accountPrefix: 'P'.repeat(15),
    });
    expect(!longAccount.ok && longAccount.reason).toMatch(/longer than 20/);
  });

  it('creates only records that are missing a tax number', () => {
    const plan = planMasCustomer(
      { ...RECORD, missingField: 'CustomerAccount' },
      DEFAULTS,
    );
    expect(plan.ok).toBe(false);
  });
});
