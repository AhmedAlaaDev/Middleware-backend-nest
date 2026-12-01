import { existsSync, readFileSync } from 'fs';

/**
 * MAS (D365 company "mas", ALMAS) profile of the AR Yard upload.
 *
 * The AR Yard processor was written for the other yard business: its shipping lines,
 * locations, charges, revenue accounts, tax groups and posting profile are constants.
 * None of them exist in MAS. For company "mas" the processor reads this configuration
 * instead. Nothing here has a default that guesses: an unset value is `null` or absent,
 * and it blocks the row with a named error. Values come from verified D365 metadata or
 * a finance decision, never from the source file.
 */

export const MAS_AR_YARD_COMPANY_ID = 'mas';

/** Environment variable that names the configuration file. */
export const MAS_AR_YARD_CONFIG_PATH_ENV = 'MAS_AR_YARD_CONFIG_PATH';

/** What one source charge ("Description of charges") posts to. */
export interface MasArYardChargeMapping {
  /**
   * Exact description of the ChargeType dimension value, also used as the invoice
   * line text (for example "Lift on"). The processor checks it exists.
   */
  item: string;
  /** Revenue main account id (for example 415701). */
  revenueAccount: string;
  /** Cost center dimension (finance example: 2401). */
  costCenter: string;
  /** Billing code in BillingCodes for the shipping line's billing classification. */
  billingCode: string;
  /** Set true only after someone checked this mapping in MAS. */
  verified: boolean;
}

export interface MasArYardShippingLineMapping {
  /** Group label, used in messages and in the financial tag. */
  group: string;
  /** Billing classification in D365 for this shipping line. */
  billingClassification: string;
}

export interface MasArYardTaxSetting {
  salesTaxGroup: string;
  salesTaxItemGroup: string;
}

export interface MasArYardDimensions {
  activityName: string | null;
  businessUnit: string | null;
  salesMan: string | null;
  coordinatorMan: string | null;
  freightType: string | null;
  direction: string | null;
}

/** Defaults used when the missing customers of a MAS batch are created in bulk. */
export interface MasArYardCustomerDefaults {
  customerGroupId: string | null;
  salesTaxGroup: string | null;
  paymentTerms: string | null;
  partyType: 'Organization' | 'Personal';
  isSalesTaxIncludedInPrices: 'Yes' | 'No';
  addressCountryRegionId: string | null;
  salesCurrencyCode: string | null;
  /** Customer account = prefix + the customer's tax number. */
  accountPrefix: string;
}

export interface MasArYardConfig {
  companyId: string;
  /** Normalized source "source" value (the treasury or yard) to the Location dimension. */
  locationBySource: Record<string, string>;
  dimensions: MasArYardDimensions;
  /** Keyed by the normalized "Description of charges". */
  charges: Record<string, MasArYardChargeMapping>;
  /** Keyed by the normalized "Shipping Line". */
  shippingLines: Record<string, MasArYardShippingLineMapping>;
  /**
   * Billing code of one charge on one shipping line, when that line uses its own code
   * (for example Habag Lloyd). Keyed "<shipping line>|<charge>" (see masLineBillingKey).
   * Takes precedence over the charge's billingCode for that line.
   */
  lineBillingCodes?: Record<string, string>;
  /** Used when the row carries VAT. */
  taxable: MasArYardTaxSetting | null;
  /** Used when the row carries no VAT. */
  nonTaxable: MasArYardTaxSetting | null;
  postingProfile: string | null;
  /** Used when the billing classification carries no terms of payment. */
  termsOfPayment: string | null;
  /** Ledger account debited by credit notes. */
  creditNoteAccount: string | null;
  /** Free text number is nine digits, "/" and this suffix (for example YD). */
  invoiceSuffix: string | null;
  /** Suffix of credit note numbers (for example YD-CN). */
  creditNoteSuffix: string | null;
  customerDefaults: MasArYardCustomerDefaults;
}

export class MasArYardConfigError extends Error {}

/**
 * Charge and shipping line mappings that travel with one upload (the Charges and
 * Shipping Lines sheets of the MAS invoices template). They replace the configuration
 * file's entry for the same key for that upload only. Entries may be incomplete: the
 * resolver reports each missing part by name.
 */
export interface MasArYardOverlay {
  charges: Record<string, MasArYardChargeMapping>;
  shippingLines: Record<string, MasArYardShippingLineMapping>;
  /** Billing code of one charge on one shipping line, keyed by masLineBillingKey. */
  lineBillingCodes?: Record<string, string>;
}

/**
 * Key of a line-specific billing code: the normalized shipping line and charge, joined.
 * Used for the Line Billing Codes sheet and the optional config key lineBillingCodes.
 */
export function masLineBillingKey(
  shippingLine: unknown,
  charge: unknown,
): string {
  return `${normalizeMasArKey(shippingLine)}|${normalizeMasArKey(charge)}`;
}

export function applyMasArYardOverlay(
  config: MasArYardConfig,
  overlay: MasArYardOverlay,
): MasArYardConfig {
  return {
    ...config,
    charges: { ...config.charges, ...overlay.charges },
    shippingLines: { ...config.shippingLines, ...overlay.shippingLines },
    lineBillingCodes: {
      ...(config.lineBillingCodes ?? {}),
      ...(overlay.lineBillingCodes ?? {}),
    },
  };
}

/** The same normalization is applied to config keys and to source values. */
export function normalizeMasArKey(value: unknown): string {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  return String(value)
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase();
}

/** Configuration used when no file is supplied: every gate is closed. */
export function emptyMasArYardConfig(): MasArYardConfig {
  return {
    companyId: MAS_AR_YARD_COMPANY_ID,
    locationBySource: {},
    dimensions: {
      activityName: null,
      businessUnit: null,
      salesMan: null,
      coordinatorMan: null,
      freightType: null,
      direction: null,
    },
    charges: {},
    shippingLines: {},
    taxable: null,
    nonTaxable: null,
    postingProfile: null,
    termsOfPayment: null,
    creditNoteAccount: null,
    invoiceSuffix: null,
    creditNoteSuffix: null,
    customerDefaults: {
      customerGroupId: null,
      salesTaxGroup: null,
      paymentTerms: null,
      partyType: 'Organization',
      isSalesTaxIncludedInPrices: 'No',
      addressCountryRegionId: null,
      salesCurrencyCode: null,
      accountPrefix: '',
    },
  };
}

/**
 * Loads the configuration from the JSON file named by MAS_AR_YARD_CONFIG_PATH. A
 * missing or unreadable path returns the closed configuration, so rows are blocked
 * rather than guessed. A file that exists but is malformed is an error.
 */
export function loadMasArYardConfig(env: NodeJS.ProcessEnv = process.env): {
  config: MasArYardConfig;
  source: string | null;
} {
  const path = env[MAS_AR_YARD_CONFIG_PATH_ENV]?.trim();
  if (!path || !existsSync(path)) {
    return { config: emptyMasArYardConfig(), source: null };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new MasArYardConfigError(
      `MAS AR Yard configuration at ${MAS_AR_YARD_CONFIG_PATH_ENV} is not valid JSON`,
    );
  }
  return { config: parseMasArYardConfig(parsed), source: path };
}

type Raw = Record<string, unknown>;

function isObject(value: unknown): value is Raw {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function objectOf(value: unknown, key: string): Raw {
  if (value === undefined || value === null) return {};
  if (!isObject(value)) {
    throw new MasArYardConfigError(
      `MAS AR Yard configuration "${key}" must be an object`,
    );
  }
  return value;
}

function textOrNull(value: unknown, key: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new MasArYardConfigError(
      `MAS AR Yard configuration "${key}" must be a string`,
    );
  }
  const text = value.trim();
  return text === '' ? null : text;
}

function requiredText(value: unknown, key: string): string {
  const text = textOrNull(value, key);
  if (text === null) {
    throw new MasArYardConfigError(
      `MAS AR Yard configuration "${key}" must be a non-empty string`,
    );
  }
  return text;
}

/** lineBillingCodes: "<shipping line>|<charge>" to billing code. Keys are normalized. */
function parseLineBillingCodes(value: unknown): Record<string, string> {
  const raw = objectOf(value, 'lineBillingCodes');
  const result: Record<string, string> = {};
  for (const [key, code] of Object.entries(raw)) {
    const parts = key.split('|');
    if (parts.length !== 2 || !parts[0].trim() || !parts[1].trim()) {
      throw new MasArYardConfigError(
        `MAS AR Yard configuration "lineBillingCodes.${key}" must be "<shipping line>|<charge>"`,
      );
    }
    result[masLineBillingKey(parts[0], parts[1])] = requiredText(
      code,
      `lineBillingCodes.${key}`,
    );
  }
  return result;
}

function taxSetting(value: unknown, key: string): MasArYardTaxSetting | null {
  if (value === undefined || value === null) return null;
  const raw = objectOf(value, key);
  return {
    salesTaxGroup: requiredText(raw.salesTaxGroup, `${key}.salesTaxGroup`),
    salesTaxItemGroup: requiredText(
      raw.salesTaxItemGroup,
      `${key}.salesTaxItemGroup`,
    ),
  };
}

/** Accepts only the documented shape. Known keys must have the right type. */
export function parseMasArYardConfig(input: unknown): MasArYardConfig {
  if (!isObject(input)) {
    throw new MasArYardConfigError(
      'MAS AR Yard configuration must be a JSON object',
    );
  }
  const base = emptyMasArYardConfig();

  const locations = objectOf(input.locationBySource, 'locationBySource');
  const dims = objectOf(input.dimensions, 'dimensions');
  const charges = objectOf(input.charges, 'charges');
  const lines = objectOf(input.shippingLines, 'shippingLines');
  const customer = objectOf(input.customerDefaults, 'customerDefaults');

  const partyType = customer.partyType ?? base.customerDefaults.partyType;
  if (partyType !== 'Organization' && partyType !== 'Personal') {
    throw new MasArYardConfigError(
      'MAS AR Yard configuration "customerDefaults.partyType" must be Organization or Personal',
    );
  }
  const included =
    customer.isSalesTaxIncludedInPrices ??
    base.customerDefaults.isSalesTaxIncludedInPrices;
  if (included !== 'Yes' && included !== 'No') {
    throw new MasArYardConfigError(
      'MAS AR Yard configuration "customerDefaults.isSalesTaxIncludedInPrices" must be Yes or No',
    );
  }
  if (
    customer.accountPrefix !== undefined &&
    typeof customer.accountPrefix !== 'string'
  ) {
    throw new MasArYardConfigError(
      'MAS AR Yard configuration "customerDefaults.accountPrefix" must be a string',
    );
  }

  return {
    companyId: textOrNull(input.companyId, 'companyId') ?? base.companyId,
    lineBillingCodes: parseLineBillingCodes(input.lineBillingCodes),
    locationBySource: Object.fromEntries(
      Object.entries(locations).map(([source, location]) => [
        normalizeMasArKey(source),
        requiredText(location, `locationBySource.${source}`),
      ]),
    ),
    dimensions: {
      activityName: textOrNull(dims.activityName, 'dimensions.activityName'),
      businessUnit: textOrNull(dims.businessUnit, 'dimensions.businessUnit'),
      salesMan: textOrNull(dims.salesMan, 'dimensions.salesMan'),
      coordinatorMan: textOrNull(
        dims.coordinatorMan,
        'dimensions.coordinatorMan',
      ),
      freightType: textOrNull(dims.freightType, 'dimensions.freightType'),
      direction: textOrNull(dims.direction, 'dimensions.direction'),
    },
    charges: Object.fromEntries(
      Object.entries(charges).map(([name, value]) => {
        const raw = objectOf(value, `charges.${name}`);
        const mapping: MasArYardChargeMapping = {
          item: requiredText(raw.item, `charges.${name}.item`),
          revenueAccount: requiredText(
            raw.revenueAccount,
            `charges.${name}.revenueAccount`,
          ),
          costCenter: requiredText(
            raw.costCenter,
            `charges.${name}.costCenter`,
          ),
          billingCode: requiredText(
            raw.billingCode,
            `charges.${name}.billingCode`,
          ),
          verified: raw.verified === true,
        };
        if (raw.verified !== undefined && typeof raw.verified !== 'boolean') {
          throw new MasArYardConfigError(
            `MAS AR Yard configuration "charges.${name}.verified" must be true or false`,
          );
        }
        return [normalizeMasArKey(name), mapping];
      }),
    ),
    shippingLines: Object.fromEntries(
      Object.entries(lines).map(([name, value]) => {
        const raw = objectOf(value, `shippingLines.${name}`);
        const mapping: MasArYardShippingLineMapping = {
          group: requiredText(raw.group, `shippingLines.${name}.group`),
          billingClassification: requiredText(
            raw.billingClassification,
            `shippingLines.${name}.billingClassification`,
          ),
        };
        return [normalizeMasArKey(name), mapping];
      }),
    ),
    taxable: taxSetting(input.taxable, 'taxable'),
    nonTaxable: taxSetting(input.nonTaxable, 'nonTaxable'),
    postingProfile: textOrNull(input.postingProfile, 'postingProfile'),
    termsOfPayment: textOrNull(input.termsOfPayment, 'termsOfPayment'),
    creditNoteAccount: textOrNull(input.creditNoteAccount, 'creditNoteAccount'),
    invoiceSuffix: textOrNull(input.invoiceSuffix, 'invoiceSuffix'),
    creditNoteSuffix: textOrNull(input.creditNoteSuffix, 'creditNoteSuffix'),
    customerDefaults: {
      customerGroupId: textOrNull(
        customer.customerGroupId,
        'customerDefaults.customerGroupId',
      ),
      salesTaxGroup: textOrNull(
        customer.salesTaxGroup,
        'customerDefaults.salesTaxGroup',
      ),
      paymentTerms: textOrNull(
        customer.paymentTerms,
        'customerDefaults.paymentTerms',
      ),
      partyType,
      isSalesTaxIncludedInPrices: included,
      addressCountryRegionId: textOrNull(
        customer.addressCountryRegionId,
        'customerDefaults.addressCountryRegionId',
      ),
      salesCurrencyCode: textOrNull(
        customer.salesCurrencyCode,
        'customerDefaults.salesCurrencyCode',
      ),
      accountPrefix:
        typeof customer.accountPrefix === 'string'
          ? customer.accountPrefix.trim()
          : base.customerDefaults.accountPrefix,
    },
  };
}
