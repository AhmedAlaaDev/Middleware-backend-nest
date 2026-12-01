/**
 * MAS invoices template (version 1): the readable workbook users fill to upload yard
 * invoices to MAS Accounts Receivable. Finance keeps two small sheets beside it: what each
 * charge posts to, and the billing classification of each shipping line. The upload turns
 * every row into a customer free-text invoice line (debit customer, credit revenue).
 */

export const MAS_INVOICES_TEMPLATE_VERSION = 1;
export const MAS_INVOICES_SHEET_NAME = 'Invoices';
export const MAS_INVOICE_CHARGES_SHEET_NAME = 'Charges';
export const MAS_INVOICE_SHIPPING_LINES_SHEET_NAME = 'Shipping Lines';
export const MAS_INVOICES_GUIDE_SHEET_NAME = 'How to use';

/** Rows above the header row are a title band; the header is found by its texts. */
export const MAS_INVOICES_MAX_HEADER_ROW = 10;

/** Most invoice rows read from one upload. */
export const MAS_INVOICES_MAX_ROWS = 5000;

/** Rows the template is formatted and validated for. */
export const MAS_INVOICES_TEMPLATE_ROWS = 1000;
export const MAS_INVOICE_LOOKUP_TEMPLATE_ROWS = 50;

/**
 * Invoice fields. The first text is the one written in the template; the others are
 * accepted so the source register's own wording still reads. Compared in upper case
 * with spaces collapsed and any "*" marker removed.
 */
export const MAS_INVOICE_HEADERS = {
  date: ['DATE', 'ISSUE DATE'],
  invoiceNumber: ['INVOICE NO', 'INVOICE NUMBER'],
  customer: ['CUSTOMER', 'BILL TO PARTY', 'DESCRIPTION'],
  taxNo: ['CUSTOMER TAX NO', 'TAX NO', 'VAT CARD NO'],
  charge: ['CHARGE', 'LEVEL B', 'DESCRIPTION OF CHARGES'],
  shippingLine: ['SHIPPING LINE', 'SEA LINE'],
  value: ['VALUE (EXCL. VAT)', 'VALUE', 'AMOUNT'],
  vat: ['VAT'],
  total: ['TOTAL'],
  currency: ['CURRENCY', 'CURR'],
  yard: ['YARD', 'TREASURY', 'SOURCE'],
  documentType: ['DOCUMENT TYPE'],
  originalInvoice: ['ORIGINAL INVOICE'],
  dueDate: ['DUE DATE'],
  paymentDate: ['PAYMENT DATE'],
  containerNo: ['CONTAINER NO', 'CONTAINER NUMBER'],
  billOfLading: ['B/L', 'BOOKING NO', 'BILL OF LADING'],
  containerType: ['CONTAINER TYPE', 'TYPE', 'SIZE/TYPE'],
  permitNo: ['PERMIT NO', 'BILL NUMBER'],
  enteredBy: ['ENTERED BY', 'USER'],
} as const;

export type MasInvoiceField = keyof typeof MAS_INVOICE_HEADERS;

export const MAS_INVOICE_FIELDS = Object.keys(
  MAS_INVOICE_HEADERS,
) as MasInvoiceField[];

export const MAS_INVOICE_REQUIRED_FIELDS: MasInvoiceField[] = [
  'date',
  'invoiceNumber',
  'customer',
  'taxNo',
  'charge',
  'shippingLine',
  'value',
  'vat',
  'total',
  'currency',
  'yard',
];

export const MAS_INVOICE_DISPLAY_HEADERS: Record<MasInvoiceField, string> = {
  date: 'Date',
  invoiceNumber: 'Invoice No',
  customer: 'Customer',
  taxNo: 'Customer Tax No',
  charge: 'Charge',
  shippingLine: 'Shipping Line',
  value: 'Value (excl. VAT)',
  vat: 'VAT',
  total: 'Total',
  currency: 'Currency',
  yard: 'Yard',
  documentType: 'Document Type',
  originalInvoice: 'Original Invoice',
  dueDate: 'Due Date',
  paymentDate: 'Payment Date',
  containerNo: 'Container No',
  billOfLading: 'B/L',
  containerType: 'Container Type',
  permitNo: 'Permit No',
  enteredBy: 'Entered By',
};

/** Document types. The credit note amounts are entered as positive numbers. */
export const MAS_INVOICE_DOCUMENT_TYPES = ['Invoice', 'Credit note'] as const;

/** Charges sheet (finance). */
export const MAS_CHARGE_HEADERS = {
  charge: ['CHARGE'],
  chargeType: ['REVENUE TYPE', 'CHARGE TYPE', 'CHARGETYPE'],
  revenueAccount: ['REVENUE ACCOUNT'],
  costCenter: ['COST CENTER', 'COST CENTRE'],
  billingCode: ['BILLING CODE'],
  approved: ['APPROVED BY FINANCE', 'APPROVED'],
  notes: ['NOTES', 'DESCRIPTION'],
} as const;

export type MasChargeField = keyof typeof MAS_CHARGE_HEADERS;

export const MAS_CHARGE_FIELDS = Object.keys(
  MAS_CHARGE_HEADERS,
) as MasChargeField[];

export const MAS_CHARGE_REQUIRED_FIELDS: MasChargeField[] = ['charge'];

export const MAS_CHARGE_DISPLAY_HEADERS: Record<MasChargeField, string> = {
  charge: 'Charge',
  chargeType: 'Revenue Type',
  revenueAccount: 'Revenue Account',
  costCenter: 'Cost Center',
  billingCode: 'Billing Code',
  approved: 'Approved by Finance',
  notes: 'Notes',
};

/** Shipping Lines sheet (finance). */
export const MAS_SHIPPING_LINE_HEADERS = {
  shippingLine: ['SHIPPING LINE'],
  group: ['GROUP'],
  billingClassification: ['BILLING CLASSIFICATION'],
} as const;

export type MasShippingLineField = keyof typeof MAS_SHIPPING_LINE_HEADERS;

export const MAS_SHIPPING_LINE_FIELDS = Object.keys(
  MAS_SHIPPING_LINE_HEADERS,
) as MasShippingLineField[];

export const MAS_SHIPPING_LINE_REQUIRED_FIELDS: MasShippingLineField[] = [
  'shippingLine',
];

export const MAS_SHIPPING_LINE_DISPLAY_HEADERS: Record<
  MasShippingLineField,
  string
> = {
  shippingLine: 'Shipping Line',
  group: 'Group',
  billingClassification: 'Billing Classification',
};

/**
 * Line Billing Codes sheet (optional, finance): the billing code of one charge on one
 * shipping line when that line bills the charge with its own code. Without a row the
 * charge's code on the Charges sheet applies to every line.
 */
export const MAS_LINE_BILLING_SHEET_NAME = 'Line Billing Codes';

export const MAS_LINE_BILLING_HEADERS = {
  shippingLine: ['SHIPPING LINE'],
  charge: ['CHARGE'],
  billingCode: ['BILLING CODE'],
} as const;

export type MasLineBillingField = keyof typeof MAS_LINE_BILLING_HEADERS;

export const MAS_LINE_BILLING_FIELDS = Object.keys(
  MAS_LINE_BILLING_HEADERS,
) as MasLineBillingField[];

export const MAS_LINE_BILLING_REQUIRED_FIELDS: MasLineBillingField[] = [
  'shippingLine',
  'charge',
  'billingCode',
];

export const MAS_LINE_BILLING_DISPLAY_HEADERS: Record<
  MasLineBillingField,
  string
> = {
  shippingLine: 'Shipping Line',
  charge: 'Charge',
  billingCode: 'Billing Code',
};
