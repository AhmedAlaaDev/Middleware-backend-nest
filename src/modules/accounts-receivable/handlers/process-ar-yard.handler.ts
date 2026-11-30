import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { CommandHandler, ICommandHandler } from '@nestjs/cqrs';

import type { MasArYardOverlay } from '@/modules/accounts-receivable/mas-yard/mas-ar-yard.config';
import type { AccountReceivableYardEntryProcessor } from '@/modules/accounts-receivable/processors';

import { COMPANY_CODES } from '@/common/company/company-code';
import { ProcessARYardCommand } from '@/modules/accounts-receivable/commands';
import {
  isMasInvoicesWorkbook,
  parseMasInvoicesWorkbook,
} from '@/modules/accounts-receivable/mas-yard/mas-invoices-template.reader';
import {
  AccountReceivableYardFileModel,
  DynAccountReceivableLineModel,
} from '@/modules/accounts-receivable/models';
import { MasRevenueError } from '@/modules/cash/mas-revenue/mas-revenue.types';
import { EntryProcessorTypes } from '@/modules/data-batch/enums/data-batch.enum';
import { IDataBatch } from '@/modules/data-batch/interfaces/data-batch.interface';
import { DataBatchService } from '@/modules/data-batch/services/data-batch.service';
import { runProcessorForCompany } from '@/modules/entry-processor/company-scope/run-for-company';
import { ENTRY_PROCESSOR_NAMES } from '@/modules/entry-processor/constants/entry-processor-names.constant';
import { EntryProcessorFactory } from '@/modules/entry-processor/entry-processor.factory';
import { ExcelService } from '@/modules/excel/excel.service';

/** Most problems listed when a MAS invoices workbook is refused. */
const MAX_LISTED_ISSUES = 200;

@CommandHandler(ProcessARYardCommand)
@Injectable()
export class ProcessARYardHandler implements ICommandHandler<ProcessARYardCommand> {
  private readonly logger = new Logger(ProcessARYardHandler.name);

  constructor(
    private readonly excelService: ExcelService,
    private readonly processorFactory: EntryProcessorFactory,
    private readonly dataBatchService: DataBatchService,
  ) {}

  public async execute(command: ProcessARYardCommand): Promise<IDataBatch> {
    this.logger.log(
      `Start ProcessARYard: company=${command.companyId}, bufferLength=${command.fileBuffer?.length || 0}`,
    );

    const { rawData, overlay } = await this.readSource(command);
    rawData.forEach((row, index) => {
      row.UniqueId = row.UniqueId ?? index + 1;
    });
    this.logger.debug(`Parsed Yard raw rows: ${rawData.length}`);

    const processor = this.processorFactory.getProcessorByName(
      EntryProcessorTypes.AccountReceivableYard,
    );

    const { validated } = await runProcessorForCompany(
      processor,
      command.companyId,
      async () => {
        // The mappings of a MAS invoices template apply to this run only.
        const yard =
          processor as unknown as AccountReceivableYardEntryProcessor;
        yard.setMasOverlay(overlay);
        try {
          const enriched = await processor.formatAndEnrichAsync(
            rawData,
            command.companyId,
          );
          const validated = await processor.validateAsync(
            enriched,
            command.companyId,
          );
          return { validated };
        } finally {
          yard.setMasOverlay(null);
        }
      },
    );

    const batch = await this.dataBatchService.createAsync<
      AccountReceivableYardFileModel,
      DynAccountReceivableLineModel
    >(
      EntryProcessorTypes.AccountReceivableYard,
      ENTRY_PROCESSOR_NAMES.ACCOUNT_RECEIVABLE_YARD,
      command.companyId,
      `Account Receivable Yard, ${Date.now()}`,
      rawData,
      validated as DynAccountReceivableLineModel[],
    );

    this.logger.log(
      `Created Yard data batch: ${batch.id} with ${validated.length} enhanced records`,
    );

    return batch;
  }

  /**
   * The MAS invoices template (company MAS only) is read by its own reader and brings its
   * charge and shipping line mappings. Every other workbook is read as the yard source.
   */
  private async readSource(command: ProcessARYardCommand): Promise<{
    rawData: AccountReceivableYardFileModel[];
    overlay: MasArYardOverlay | null;
  }> {
    if (command.companyId === COMPANY_CODES.MAS) {
      try {
        if (await isMasInvoicesWorkbook(command.fileBuffer)) {
          const parsed = await parseMasInvoicesWorkbook(command.fileBuffer);
          if (parsed.issues.length > 0) {
            throw new BadRequestException({
              message: `The MAS invoices workbook has ${parsed.issues.length} problem(s); nothing was created`,
              errors: parsed.issues.slice(0, MAX_LISTED_ISSUES),
            });
          }
          return { rawData: parsed.rows, overlay: parsed.overlay };
        }
      } catch (error) {
        if (error instanceof MasRevenueError) {
          throw new BadRequestException(error.message);
        }
        throw error;
      }
    }
    const rawData =
      await this.excelService.excelToJson<AccountReceivableYardFileModel>(
        command.fileBuffer,
      );
    return { rawData, overlay: null };
  }
}
