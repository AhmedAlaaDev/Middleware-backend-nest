export interface IDataEnhancedRecord<TData = Record<string, unknown>> {
  id: string;
  batchId: string;
  dimensionModel?: Record<string, unknown>;
  sourceIds: string[];
  data: TData;
  dataModelType: string;
  validationRunId: string;
}

export interface ICreateDataEnhancedRecord<TData = Record<string, unknown>> {
  batchId: string;
  dimensionModel?: Record<string, unknown>;
  sourceIds: string[];
  data: TData;
  dataModelType: string;
  validationRunId: string;
}

/** Where an enhanced record is posted: its planned journal and line number. */
export interface IEnhancedRecordPosition {
  recordId: string;
  journalBatchNumber: string;
  lineNumber: number;
}

export type IUpdateDataEnhancedRecord<TData = Record<string, unknown>> =
  Partial<ICreateDataEnhancedRecord<TData>>;
