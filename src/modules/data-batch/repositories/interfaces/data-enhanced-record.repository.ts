import {
  ICreateDataEnhancedRecord,
  IDataEnhancedRecord,
  IEnhancedRecordPosition,
} from '@/modules/data-batch/interfaces/data-enhanced-record.interface';

export abstract class DataEnhancedRecordRepository {
  public abstract insertMany(
    records: ICreateDataEnhancedRecord[],
  ): Promise<void>;

  public abstract updatePositions(
    positions: IEnhancedRecordPosition[],
  ): Promise<void>;

  public abstract deleteMany(
    batchId: string,
    validationRunId?: string,
  ): Promise<void>;

  public abstract getList(
    batchId?: string,
    validationRunId?: string,
  ): Promise<IDataEnhancedRecord[]>;

  public abstract getListStream(
    batchId?: string,
    validationRunId?: string,
  ): any;
}
