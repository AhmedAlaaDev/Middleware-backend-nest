import {
  masLineBillingKey,
  normalizeMasArKey,
  type MasArYardConfig,
  type MasArYardDimensions,
} from './mas-ar-yard.config';

/** The source values the MAS profile needs from one AR Yard row. */
export interface MasArYardRowInput {
  source: string;
  isCredit: boolean;
  invoiceNumber: string;
  creditNumber: string;
  shippingLine: string;
  charge: string;
  /** VAT amount of the row. Zero selects the non-taxable setting. */
  vat: number;
}

export interface MasArYardRowError {
  field: string;
  message: string;
}

/** What the configuration says about one row. Empty strings mean "not resolved". */
export interface MasArYardResolution {
  freeTextNumber: string;
  location: string;
  shippingLineGroup: string;
  billingClassification: string;
  item: string;
  /** Revenue account of the charge, or the credit note account for a credit row. */
  account: string;
  costCenter: string;
  billingCode: string;
  salesTaxGroup: string;
  salesTaxItemGroup: string;
  postingProfile: string;
  termsOfPayment: string;
  dimensions: MasArYardDimensions;
  errors: MasArYardRowError[];
}

/**
 * Source number to the free text number: the last dash-separated token, digits only,
 * the last nine digits, left-padded with zeros, then "/" and the suffix. This is the
 * rule the AR Yard flow already uses, so the Cash In yard upload finds the invoice by
 * the same text.
 */
export function buildMasFreeTextNumber(
  sourceNumber: string,
  suffix: string,
): string | null {
  const token = sourceNumber.split('/')[0]?.trim() ?? '';
  const lastDash = token.lastIndexOf('-');
  const sequenceSource =
    lastDash >= 0 ? token.slice(lastDash + 1).trim() : token;
  const digits = sequenceSource.replace(/\D/g, '').slice(-9);
  if (!digits) return null;
  return `${digits.padStart(9, '0')}/${suffix}`;
}

/**
 * Resolves one row against the MAS configuration. Pure: it reads no master data. Every
 * missing or unverified value is reported with the field it belongs to, so the review
 * shows what to configure. Nothing is defaulted.
 */
export function resolveMasArYardRow(
  input: MasArYardRowInput,
  config: MasArYardConfig,
): MasArYardResolution {
  const errors: MasArYardRowError[] = [];
  const fail = (field: string, message: string): void => {
    errors.push({ field, message });
  };

  const location = config.locationBySource[normalizeMasArKey(input.source)];
  if (!location) {
    fail(
      'Location',
      `No MAS location mapping for source "${input.source}" (locationBySource)`,
    );
  }

  const shippingLine =
    config.shippingLines[normalizeMasArKey(input.shippingLine)];
  if (!shippingLine) {
    fail(
      'ShippingLine',
      `No MAS shipping line mapping for "${input.shippingLine}" (Shipping Lines sheet or shippingLines)`,
    );
  } else {
    if (!shippingLine.group) {
      fail(
        'ShippingLine',
        `Shipping line "${input.shippingLine}" has no group`,
      );
    }
    if (!shippingLine.billingClassification) {
      fail(
        'BillingClassification',
        `Shipping line "${input.shippingLine}" has no billing classification`,
      );
    }
  }

  // A shipping line can bill a charge with its own code (for example Habag Lloyd).
  const lineCode =
    config.lineBillingCodes?.[
      masLineBillingKey(input.shippingLine, input.charge)
    ] ?? '';

  const charge = config.charges[normalizeMasArKey(input.charge)];
  if (!charge) {
    fail(
      'DescriptionOfCharges',
      `No MAS charge mapping for "${input.charge}" (Charges sheet or charges)`,
    );
  } else {
    const gaps: Array<[string, string]> = [
      [charge.item, 'revenue type'],
      [charge.revenueAccount, 'revenue account'],
      [charge.costCenter, 'cost center'],
      [lineCode || charge.billingCode, 'billing code'],
    ];
    for (const [value, label] of gaps) {
      if (!value) {
        fail(
          'DescriptionOfCharges',
          `MAS charge "${input.charge}" has no ${label}`,
        );
      }
    }
    if (!charge.verified) {
      fail(
        'DescriptionOfCharges',
        `MAS charge "${input.charge}" is mapped to account ${charge.revenueAccount || '(none)'} but has not been approved by finance`,
      );
    }
  }

  let account = '';
  if (input.isCredit) {
    if (config.creditNoteAccount) account = config.creditNoteAccount;
    else {
      fail(
        'LedgerDimensionDisplayValue',
        'No MAS credit note account is configured (creditNoteAccount)',
      );
    }
  } else if (charge) {
    account = charge.revenueAccount;
  }

  const tax = input.vat === 0 ? config.nonTaxable : config.taxable;
  if (!tax) {
    fail(
      'SalesTaxGroup',
      input.vat === 0
        ? 'No MAS tax setting for rows without VAT (nonTaxable)'
        : 'No MAS tax setting for rows with VAT (taxable)',
    );
  }

  if (!config.postingProfile) {
    fail('PostingProfile', 'No MAS customer posting profile is configured');
  }

  const dimensionNames: Array<[keyof MasArYardDimensions, string]> = [
    ['activityName', 'Activity'],
    ['businessUnit', 'BusinessUnit'],
    ['salesMan', 'SalesMan'],
    ['coordinatorMan', 'CoordinatorMan'],
    ['freightType', 'FreightType'],
    ['direction', 'Direction'],
  ];
  for (const [key, label] of dimensionNames) {
    if (!config.dimensions[key]) {
      fail(
        label,
        `No MAS ${label} dimension value is configured (dimensions.${key})`,
      );
    }
  }

  const suffix = input.isCredit
    ? config.creditNoteSuffix
    : config.invoiceSuffix;
  const sourceNumber = input.isCredit
    ? input.creditNumber
    : input.invoiceNumber;
  let freeTextNumber = '';
  if (!suffix) {
    fail(
      'FreeTextNumber',
      input.isCredit
        ? 'No MAS credit note number suffix is configured (creditNoteSuffix)'
        : 'No MAS invoice number suffix is configured (invoiceSuffix)',
    );
  } else {
    const built = buildMasFreeTextNumber(sourceNumber, suffix);
    if (!built) {
      fail(
        'FreeTextNumber',
        `No ${input.isCredit ? 'credit' : 'invoice'} number found`,
      );
    } else {
      freeTextNumber = built;
    }
  }

  return {
    freeTextNumber,
    location: location ?? '',
    shippingLineGroup: shippingLine?.group ?? '',
    billingClassification: shippingLine?.billingClassification ?? '',
    item: charge?.item ?? '',
    account,
    costCenter: charge?.costCenter ?? '',
    billingCode: lineCode || (charge?.billingCode ?? ''),
    salesTaxGroup: tax?.salesTaxGroup ?? '',
    salesTaxItemGroup: tax?.salesTaxItemGroup ?? '',
    postingProfile: config.postingProfile ?? '',
    termsOfPayment: config.termsOfPayment ?? '',
    dimensions: config.dimensions,
    errors,
  };
}
