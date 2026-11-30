import { Command } from '@nestjs/cqrs';

export interface CreateMasCustomersForBatchResult {
  batchId: string;
  dryRun: boolean;
  /** Missing customers still open before this call. */
  openBefore: number;
  attempted: number;
  created: number;
  /** Records that could not be planned or created, with the reason. */
  failed: Array<{ taxNumber: string; reason: string }>;
  /** Dry run only: what would be created. */
  planned: Array<{ taxNumber: string; customerAccount: string; name: string }>;
  /** Open records not attempted in this call because of maxCount. */
  remaining: number;
}

/**
 * Creates the missing customers of a MAS batch using the verified MAS defaults. It
 * reuses the single-customer creation command for every record, so VAT-number setup,
 * conflict checks, local cache update and reprocess state are the same as in the UI.
 */
export class CreateMasCustomersForBatchCommand extends Command<CreateMasCustomersForBatchResult> {
  constructor(
    public readonly batchId: string,
    public readonly maxCount: number,
    public readonly dryRun: boolean,
  ) {
    super();
  }
}
