import {
  buildUploadFileRowErrorRows,
  hasUploadFileRows,
} from './upload-file-row-error-report';

import { IDataBatchError } from '@/modules/data-batch/interfaces/data-batch-error.interface';

function error(
  fileRows: string[],
  data: Record<string, unknown> = {},
): IDataBatchError {
  return {
    id: fileRows.join('-'),
    batchId: 'batch-1',
    sourceRecordIds: ['1'],
    errorMessages: [
      'Yard: total 12.00 exceeds the eligible balance 11.40 (tolerance 0.01)',
    ],
    enhancedRecordIds: ['1'],
    enhancedData: { UploadFileRows: fileRows, ...data },
    validationRunId: 'run-1',
  } as IDataBatchError;
}

describe('upload file row error report', () => {
  it('names the file rows and their values, ordered as the file is read', () => {
    const rows = buildUploadFileRowErrorRows([
      error(['216']),
      error(['7', '8'], {
        Invoice: '000001603/OF-SH',
        PaymentId: '18441',
        PaymentReference: 'TT26211VKNDZ',
        CreditAmount: 713,
        DebitAmount: 0,
        CurrencyCode: 'USD',
        OffsetAccountDisplayValue: 'CIB-US-CA1',
      }),
    ]);

    expect(rows.map((row) => row['File Row'])).toEqual(['7, 8', '216']);
    expect(rows[0]).toEqual({
      'File Row': '7, 8',
      InvoiceNumber: '000001603/OF-SH',
      PaymentSerial: '18441',
      PaymentReference: 'TT26211VKNDZ',
      Amount: '713.00',
      PaymentCurrency: 'USD',
      SAFE_BankAccount: 'CIB-US-CA1',
      Error: 'total 12.00 exceeds the eligible balance 11.40 (tolerance 0.01)',
    });
  });

  it('applies only to errors that recorded file rows', () => {
    expect(hasUploadFileRows(error(['2']))).toBe(true);
    expect(hasUploadFileRows(error([]))).toBe(false);
  });
});
