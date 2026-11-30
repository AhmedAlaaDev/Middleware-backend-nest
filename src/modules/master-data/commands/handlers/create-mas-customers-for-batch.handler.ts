import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { CommandBus, CommandHandler, ICommandHandler } from '@nestjs/cqrs';

import { MAS_AR_YARD_COMPANY_ID } from '@/modules/accounts-receivable/mas-yard/mas-ar-yard.config';
import { MasArYardConfigProvider } from '@/modules/accounts-receivable/mas-yard/mas-ar-yard.config.provider';
import { DataBatchStatus } from '@/modules/data-batch/enums/data-batch.enum';
import { DataBatchMissingMasterDataRepository } from '@/modules/data-batch/repositories/interfaces/data-batch-missing-master-data.repository';
import { DataBatchService } from '@/modules/data-batch/services/data-batch.service';
import {
  CreateCustomerFromMissingDataCommand,
  CreateMasCustomersForBatchCommand,
  type CreateMasCustomersForBatchResult,
} from '@/modules/master-data/commands';
import { planMasCustomer } from '@/modules/master-data/mas-customers/mas-customer-plan';

@CommandHandler(CreateMasCustomersForBatchCommand)
export class CreateMasCustomersForBatchHandler implements ICommandHandler<CreateMasCustomersForBatchCommand> {
  constructor(
    private readonly commandBus: CommandBus,
    private readonly batches: DataBatchService,
    private readonly missingRecords: DataBatchMissingMasterDataRepository,
    private readonly configProvider: MasArYardConfigProvider,
  ) {}

  public async execute(
    command: CreateMasCustomersForBatchCommand,
  ): Promise<CreateMasCustomersForBatchResult> {
    const batch = await this.batches.getByIdAsync(command.batchId);
    if (!batch) {
      throw new NotFoundException(`Batch with ID ${command.batchId} not found`);
    }
    if (batch.company !== MAS_AR_YARD_COMPANY_ID) {
      throw new BadRequestException(
        `This creates MAS customers only; the batch belongs to company "${batch.company}"`,
      );
    }
    if (batch.status !== DataBatchStatus.PendingPosting) {
      throw new ConflictException(
        `Batch must be PendingPosting. Current status is ${batch.status}`,
      );
    }

    const { config } = this.configProvider.current();
    const records = await this.missingRecords.getList(command.batchId, {
      type: 'customer',
    });
    const open = records.filter(
      (record) =>
        record.creationStatus === 'missing' ||
        record.creationStatus === 'create_failed',
    );
    const attempt = open.slice(0, command.maxCount);

    const result: CreateMasCustomersForBatchResult = {
      batchId: command.batchId,
      dryRun: command.dryRun,
      openBefore: open.length,
      attempted: 0,
      created: 0,
      failed: [],
      planned: [],
      remaining: open.length - attempt.length,
    };

    // One record at a time: each creation may add a VAT number and must not race the
    // next one on the same tax number.
    for (const record of attempt) {
      const plan = planMasCustomer(record, config.customerDefaults);
      if (!plan.ok) {
        result.failed.push({
          taxNumber: record.missingValue,
          reason: plan.reason,
        });
        continue;
      }
      if (command.dryRun) {
        result.planned.push({
          taxNumber: record.missingValue,
          customerAccount: plan.dto.customerAccount,
          name: plan.dto.name,
        });
        continue;
      }
      result.attempted += 1;
      try {
        await this.commandBus.execute(
          new CreateCustomerFromMissingDataCommand(record.id, plan.dto),
        );
        result.created += 1;
      } catch (error) {
        result.failed.push({
          taxNumber: record.missingValue,
          reason: describe(error),
        });
      }
    }
    return result;
  }
}

function describe(error: unknown): string {
  if (error && typeof error === 'object' && 'getResponse' in error) {
    const response = (error as { getResponse: () => unknown }).getResponse();
    if (response && typeof response === 'object' && 'message' in response) {
      return String((response as { message: unknown }).message);
    }
  }
  return error instanceof Error ? error.message : String(error);
}
