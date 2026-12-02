import { IDataBatchError } from '@/modules/data-batch/interfaces/data-batch-error.interface';

/**
 * Error Excel for uploads that consolidate workbook rows (Yard / ShipLink). It
 * names the rows of the uploaded file and the values found there, so the
 * uploader can open the file and correct them. Column names follow the upload
 * template.
 */
export const UPLOAD_FILE_ROW_ERROR_HEADERS = [
  'File Row',
  'InvoiceNumber',
  'PaymentSerial',
  'PaymentReference',
  'Amount',
  'PaymentCurrency',
  'SAFE_BankAccount',
  'Error',
];

export type UploadFileRowErrorExcelRow = Record<string, string>;

function fileRowsOf(error: IDataBatchError): string[] {
  const data = error.enhancedData;
  const rows = data?.UploadFileRows;
  return Array.isArray(rows) ? rows.map(String) : [];
}

export function hasUploadFileRows(error: IDataBatchError): boolean {
  return fileRowsOf(error).length > 0;
}

function toExcelRow(error: IDataBatchError): UploadFileRowErrorExcelRow {
  const data = error.enhancedData ?? {};
  const text = (key: string): string => {
    const value = data[key];
    return typeof value === 'string' || typeof value === 'number'
      ? String(value).trim()
      : '';
  };
  const amount =
    Number(data.CreditAmount ?? 0) || -Number(data.DebitAmount ?? 0);
  return {
    'File Row': fileRowsOf(error).join(', '),
    InvoiceNumber: text('Invoice') || text('MarkedInvoice'),
    PaymentSerial: text('PaymentId'),
    PaymentReference: text('PaymentReference'),
    Amount: amount ? amount.toFixed(2) : '',
    PaymentCurrency: text('CurrencyCode'),
    SAFE_BankAccount: text('OffsetAccountDisplayValue'),
    Error: (error.errorMessages ?? [])
      .map((message) => message.replace(/^(Yard|ShipLink): /, ''))
      .join('\n'),
  };
}

/** Rows ordered as the uploader reads the file: by the first file row. */
export function buildUploadFileRowErrorRows(
  errors: IDataBatchError[],
): UploadFileRowErrorExcelRow[] {
  return errors
    .map(toExcelRow)
    .sort((a, b) =>
      a['File Row'].localeCompare(b['File Row'], undefined, { numeric: true }),
    );
}
