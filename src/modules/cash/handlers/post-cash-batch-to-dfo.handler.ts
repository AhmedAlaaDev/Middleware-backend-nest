import { CREDIT_NOTE_SETTLEMENT_SAFE_TYPE } from '@/modules/cash/credit-note-settlement/credit-note-settlement.constants';
import {
  CreditNoteSettlementService,
  storedSettlementPairs,
} from '@/modules/cash/credit-note-settlement/credit-note-settlement.service';
import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { CommandHandler, ICommandHandler, QueryBus } from '@nestjs/cqrs';

import type { MasRevenueReceipt } from '@/modules/cash/mas-revenue/mas-revenue.types';

import {
  PostCashBatchToDFOCommand,
  PostCashBatchToDFOResult,
} from '@/modules/cash/commands';
import {
  collectMasJournalLiveChecks,
  getMasJournalBlockers,
} from '@/modules/cash/mas-revenue/mas-journal-gates';
import {
  buildMasJournalGlHeaderBody,
  buildMasJournalGlLines,
} from '@/modules/cash/mas-revenue/mas-journal-gl-body.builder';
import { validateMasJournalGroups } from '@/modules/cash/mas-revenue/mas-journal-posting-validator';
import {
  MasRevenueCashAccountVerifier,
  masRevenueCashAccountBlockers,
  receiptCurrenciesByCashId,
} from '@/modules/cash/mas-revenue/mas-revenue-cash-account-verifier';
import {
  getMasRevenueSubmissionBlockers,
  type MasRevenueVerifiedConfig,
} from '@/modules/cash/mas-revenue/mas-revenue-config';
import { MasRevenueConfigProvider } from '@/modules/cash/mas-revenue/mas-revenue-config.provider';
import {
  cashIdsToLookUp,
  resolveJournalCurrencies,
  resolveReceiptCurrencies,
} from '@/modules/cash/mas-revenue/mas-revenue-currency';
import {
  buildMasRevenueGlHeaderBody,
  buildMasRevenueGlLines,
} from '@/modules/cash/mas-revenue/mas-revenue-gl-body.builder';
import {
  MasRevenuePostingGroupLike,
  validateMasRevenueJournalGroups,
} from '@/modules/cash/mas-revenue/mas-revenue-posting-validator';
import {
  MasRevenueStoredRaw,
  storedRawToReceipt,
} from '@/modules/cash/mas-revenue/mas-revenue-stored';
import { CashEntryDynDataModel } from '@/modules/cash/models/cash-entry-dyn-data.model';
import { isKnownCashMainAccountNeverBank } from '@/modules/cash/policies/cash-account-classification.policy';
import { normalizeCashCompositeDisplayValue } from '@/modules/cash/policies/cash-dimension.policy';
import {
  CASH_PAYMENT_REFERENCE_MAX_LENGTH,
  isCashPaymentReferenceTooLong,
} from '@/modules/cash/policies/cash-payment-reference.policy';
import {
  CashJournalRoute,
  CashJournalRoutingError,
  CashJournalRoutingService,
  CashTargetProcessor,
} from '@/modules/cash/services/cash-journal-routing.service';
import { invoiceReviewFlowOfBatch } from '@/modules/cash/yard-invoice/yard-invoice-flow';
import {
  YardBatchRowSnapshot,
  YardInvoicePostingRecheck,
  yardBatchRowFromStoredRecord,
} from '@/modules/cash/yard-invoice/yard-invoice-posting-recheck';
import {
  D365FOCustomerPaymentJournalHeaderRequest,
  D365FOCustomerPaymentJournalLineRequest,
  D365FOVendorInvoiceJournalHeaderRequest,
  TSLedgerJournalTransCustomRequestBody,
  TSLedgerJournalCustomAccountTypeStr,
} from '@/modules/d365fo/types';
import { LedgerJournalHeaderRequest } from '@/modules/d365fo/types/d365fo-ledger.type';
import {
  DataBatchStatus,
  EntryProcessorTypes,
} from '@/modules/data-batch/enums/data-batch.enum';
import { IDataEnhancedRecord } from '@/modules/data-batch/interfaces/data-enhanced-record.interface';
import { DataBatchService } from '@/modules/data-batch/services/data-batch.service';
import {
  accountingCurrencyQuotation,
  CompanyConfigurationError,
  CompanyRunConfig,
  LEGACY_COMPANY_CODE,
  resolveCompanyRunConfig,
} from '@/modules/master-data/company-run-config';
import { GetLedgersQuery } from '@/modules/master-data/queries/get-ledgers.query';
import { QUEUES } from '@/modules/queue/constants/queues';
import {
  CashJournalHeaderRequest,
  CashJournalPostingGroup,
} from '@/modules/queue/contracts/post-customer-payment-journal-dfo-job.contract';
import { QueueService } from '@/modules/queue/services/queue.service';

@CommandHandler(PostCashBatchToDFOCommand)
@Injectable()
export class PostCashBatchToDFOHandler implements ICommandHandler<
  PostCashBatchToDFOCommand,
  PostCashBatchToDFOResult
> {
  private readonly logger = new Logger(PostCashBatchToDFOHandler.name);
  /**
   * Largest Cash In journal posted as one job group. A group is stored as one
   * MongoDB document, and MongoDB refuses a document over 16 MB, so a larger journal
   * is split. Project rule: at most 1,000 lines per batch.
   */
  private static readonly CASH_IN_MAX_LINES_PER_JOURNAL = 1000;
  private readonly testingModeEnabled = process.env.NODE_ENV === 'development';
  private readonly testingModeMaxLines = 10;

  constructor(
    private readonly dataBatchService: DataBatchService,
    private readonly queueService: QueueService,
    private readonly routingService: CashJournalRoutingService = new CashJournalRoutingService(),
    private readonly yardRecheck?: YardInvoicePostingRecheck,
    private readonly masRevenueConfig: MasRevenueConfigProvider = new MasRevenueConfigProvider(),
    private readonly masRevenueCashVerifier?: MasRevenueCashAccountVerifier,
    private readonly queryBus?: QueryBus,
    private readonly creditNoteSettlement?: CreditNoteSettlementService,
  ) {}

  public async execute(
    command: PostCashBatchToDFOCommand,
  ): Promise<PostCashBatchToDFOResult> {
    const { batchId } = command;

    this.logger.log(`Received post-to-DFO request for cash batch ${batchId}`);

    const batch = await this.validateBatch(batchId);
    if (batch.entryProcessorType === EntryProcessorTypes.CashInMasRevenue) {
      // MAS Revenue uses the GL route. Every other cash batch keeps the paths below.
      return this.postMasRevenueBatch(batchId, batch.company);
    }
    if (invoiceReviewFlowOfBatch(batch) && this.yardRecheck) {
      await this.ensureYardBatchMatchesD365(batchId, batch.company);
    }
    if (
      batch.entryProcessorType ===
        EntryProcessorTypes.CashInCreditNoteSettlement &&
      this.creditNoteSettlement
    ) {
      await this.ensureCreditNotePairsStillOpen(batchId, batch.company);
    }
    const cashDirection = this.getCashDirection(batch.entryProcessorType);
    this.ensureCashEntryProcessor(batch.entryProcessorType);
    const targetProcessor = this.getTargetProcessor(batch.entryProcessorType);

    const journalGroups = await this.groupRecordsByJournalBatchNumber(
      batchId,
      cashDirection,
      targetProcessor,
    );

    const postingCurrencies = await this.loadCompanyCurrencies(batch.company);
    const groupedJournals = this.mapToD365FOCashJournalRequests(
      journalGroups,
      batch.company,
      cashDirection,
      targetProcessor,
      this.isDirectCashInUpload(batch.entryProcessorType),
      postingCurrencies,
    );

    const journalsToQueue = this.applyTestingMode(groupedJournals);
    this.validateCustomerPaymentJournals(journalsToQueue);

    await this.prepareBatchForPosting(batchId);

    try {
      return await this.enqueuePostingJob(batchId, batch.company, {
        groupedJournals: journalsToQueue,
        cashDirection,
      });
    } catch (error) {
      // Queuing failed, so nothing was posted to D365. Return the batch to pending so
      // the next Post is not refused with "Batch status is 2".
      await this.dataBatchService.updateStatusAsync(
        batchId,
        DataBatchStatus.PendingPosting,
      );
      throw error;
    }
  }

  /**
   * MAS Revenue Cash In posts through the GL route: one LedgerJournalHeaders header
   * per planned journal, then RCash/Ledger lines through the cash-in line service.
   * Configuration and the stored receipt snapshot are checked again here, so a
   * change since submit blocks the post instead of posting a stale value.
   */
  private async postMasRevenueBatch(
    batchId: string,
    company: string,
  ): Promise<PostCashBatchToDFOResult> {
    const { config } = this.masRevenueConfig.current();
    const cursor =
      await this.dataBatchService.getEnhancedRecordsStream(batchId);
    const stored: Array<{
      journalBatchNumber: string;
      raw: MasRevenueStoredRaw;
    }> = [];
    for await (const record of this.cursorToAsyncIterable<CashEntryDynDataModel>(
      cursor,
    )) {
      const data = record.data as unknown as {
        JournalBatchNumber?: string;
        MasRevenueRaw?: MasRevenueStoredRaw;
      };
      if (!data?.MasRevenueRaw) {
        throw new BadRequestException(
          `MAS Revenue record ${record.id} has no receipt snapshot; upload the file again.`,
        );
      }
      stored.push({
        journalBatchNumber: String(data.JournalBatchNumber ?? '').trim(),
        raw: data.MasRevenueRaw,
      });
    }
    if (stored.length === 0) {
      throw new NotFoundException('No enhanced records found for this batch');
    }

    if (stored.some((entry) => entry.raw.JournalLine)) {
      return this.postMasJournalBatch(batchId, company, config, stored);
    }

    // Every configured cash ID is checked against D365 at posting time, read-only.
    // Unknown and bank-only IDs, and currency mismatches, block the post.
    if (!this.masRevenueCashVerifier) {
      throw new BadRequestException(
        'MAS Revenue cash-account verification is not available; posting is blocked.',
      );
    }
    const cashChecks = await this.masRevenueCashVerifier.verify(
      Object.values(config.cashAccountIdsByDisplayName),
    );
    // Each receipt takes the currency of its verified D365 cash account, here as at
    // review time, so a corrected configuration works on an existing batch.
    const storedReceipts = stored.map((entry) => storedRawToReceipt(entry.raw));
    const lookupIds = cashIdsToLookUp(storedReceipts, config);
    const lookupChecks =
      lookupIds.length > 0
        ? await this.masRevenueCashVerifier.verify(lookupIds)
        : [];
    const receipts = resolveReceiptCurrencies(storedReceipts, config, [
      ...cashChecks,
      ...lookupChecks,
    ]);
    const blockers = getMasRevenueSubmissionBlockers(config, receipts);
    const cashBlockers = masRevenueCashAccountBlockers(
      cashChecks,
      receiptCurrenciesByCashId(config.cashAccountIdsByDisplayName, receipts),
    );
    if (blockers.length > 0 || cashBlockers.length > 0) {
      // One plain error list, so the standard validation modal shows every reason.
      throw new BadRequestException({
        message:
          cashBlockers.length > 0
            ? 'Posting is blocked by MAS cash-account checks.'
            : 'Posting is blocked by MAS configuration.',
        errors: [...blockers, ...cashBlockers],
      });
    }

    const byJournal = new Map<string, MasRevenueReceipt[]>();
    stored.forEach((entry, index) => {
      if (!entry.journalBatchNumber) {
        throw new BadRequestException(
          `MAS Revenue receipt ${entry.raw.SourceRow} has no journal group; upload the file again.`,
        );
      }
      byJournal.set(entry.journalBatchNumber, [
        ...(byJournal.get(entry.journalBatchNumber) ?? []),
        receipts[index],
      ]);
    });

    const route = this.routingService.resolve({
      safeType: 'MAS Revenue',
      masRevenueJournalName: config.journalName,
    });
    const journals: CashJournalPostingGroup[] = [...byJournal.values()].map(
      (journalReceipts) => {
        const receipts = journalReceipts;
        const header = buildMasRevenueGlHeaderBody(config, receipts, batchId);
        const bodies = buildMasRevenueGlLines(config, receipts);
        return {
          route,
          header,
          lines: bodies.map((planned, index) => ({
            dataAreaId: company,
            LineNumber: index + 1,
            // Each planned line carries the source row it came from (a receipt can have two lines).
            sourceLineNumber: planned.sourceRow,
            cashDirection: 'in' as const,
            customLineApiBody: planned.body,
          })),
        } as unknown as CashJournalPostingGroup;
      },
    );

    const journalsToQueue = this.applyTestingMode(journals);
    // MAS-only validation: the shared cash validator is not used for this route.
    const journalErrors = validateMasRevenueJournalGroups(
      journalsToQueue as unknown as MasRevenuePostingGroupLike[],
      {
        salesTaxGroup: config.taxGroups.salesTaxGroup as string,
        itemSalesTaxGroup: config.taxGroups.itemSalesTaxGroup as string,
      },
    );
    if (journalErrors.length > 0) {
      throw new BadRequestException({
        message: 'Validation failed for MAS Revenue journal data',
        errors: journalErrors,
        details: journalErrors.join('; '),
      });
    }

    await this.prepareBatchForPosting(batchId);
    return this.enqueuePostingJob(batchId, company, {
      groupedJournals: journalsToQueue,
      cashDirection: 'in',
      // Routed groups carry their route metadata (payload version 2).
      payloadVersion: 2,
    });
  }

  /**
   * Template version 2 batch: every row states its own journal line, in or out. The
   * petty-cash accounts, ledger accounts, tax groups and rates are checked against D365
   * again here, read-only, so a change since upload blocks the post. Journals are the
   * groups the upload planned, each with the journal name its rows state.
   */
  private async postMasJournalBatch(
    batchId: string,
    company: string,
    config: MasRevenueVerifiedConfig,
    stored: ReadonlyArray<{
      journalBatchNumber: string;
      raw: MasRevenueStoredRaw;
    }>,
  ): Promise<PostCashBatchToDFOResult> {
    if (!this.masRevenueCashVerifier) {
      throw new BadRequestException(
        'MAS Revenue cash-account verification is not available; posting is blocked.',
      );
    }
    const storedReceipts = stored.map((entry) => storedRawToReceipt(entry.raw));
    const cashIds = [
      ...new Set(
        storedReceipts.map((receipt) => receipt.cashAccountDisplayName),
      ),
    ];
    const cashChecks = await this.masRevenueCashVerifier.verify(cashIds);
    const receipts = resolveJournalCurrencies(storedReceipts, cashChecks);
    const live = await collectMasJournalLiveChecks(
      this.masRevenueCashVerifier,
      receipts,
    );
    const blockers = getMasJournalBlockers({
      config,
      receipts,
      cashChecks,
      live,
    });
    if (blockers.length > 0) {
      throw new BadRequestException({
        message: 'Posting is blocked by MAS journal checks.',
        errors: blockers,
      });
    }

    const byJournal = new Map<string, MasRevenueReceipt[]>();
    stored.forEach((entry, index) => {
      if (!entry.journalBatchNumber) {
        throw new BadRequestException(
          `MAS journal row ${entry.raw.SourceRow} has no journal group; upload the file again.`,
        );
      }
      byJournal.set(entry.journalBatchNumber, [
        ...(byJournal.get(entry.journalBatchNumber) ?? []),
        receipts[index],
      ]);
    });

    const journals: CashJournalPostingGroup[] = [...byJournal.values()].map(
      (journalReceipts) => {
        const journalName = journalReceipts[0].journalLine?.journalName ?? '';
        const route = this.routingService.resolve({
          safeType: 'MAS Revenue',
          masRevenueJournalName: journalName,
        });
        const header = buildMasJournalGlHeaderBody(journalName, batchId);
        const bodies = buildMasJournalGlLines(
          journalReceipts,
          live,
          config.cashDefaultDimension ?? '',
        );
        return {
          route,
          header,
          lines: bodies.map((planned, index) => ({
            dataAreaId: company,
            LineNumber: index + 1,
            sourceLineNumber: planned.sourceRow,
            // The route label of the GL line path; the money direction is the amount side.
            cashDirection: 'in' as const,
            customLineApiBody: planned.body,
          })),
        } as unknown as CashJournalPostingGroup;
      },
    );

    const journalsToQueue = this.applyTestingMode(journals);
    const journalErrors = validateMasJournalGroups(
      journalsToQueue as unknown as MasRevenuePostingGroupLike[],
    );
    if (journalErrors.length > 0) {
      throw new BadRequestException({
        message: 'Validation failed for MAS journal data',
        errors: journalErrors,
        details: journalErrors.join('; '),
      });
    }

    await this.prepareBatchForPosting(batchId);
    return this.enqueuePostingJob(batchId, company, {
      groupedJournals: journalsToQueue,
      cashDirection: 'in',
      payloadVersion: 2,
    });
  }

  private getCashDirection(
    entryProcessorType: EntryProcessorTypes,
  ): 'in' | 'out' {
    switch (entryProcessorType) {
      case EntryProcessorTypes.CashInFreight:
      case EntryProcessorTypes.CashInTrucking:
      case EntryProcessorTypes.CashInShiplink:
      case EntryProcessorTypes.CashInYard:
      case EntryProcessorTypes.CashInCreditNoteSettlement:
        return 'in';
      case EntryProcessorTypes.CashOutFreight:
      case EntryProcessorTypes.CashOutTrucking:
        return 'out';
      default:
        throw new BadRequestException(
          `Batch entryProcessorType ${entryProcessorType} is not supported for cash DFO posting`,
        );
    }
  }

  private isDirectCashInUpload(
    entryProcessorType: EntryProcessorTypes,
  ): boolean {
    return (
      entryProcessorType === EntryProcessorTypes.CashInShiplink ||
      entryProcessorType === EntryProcessorTypes.CashInYard
    );
  }

  private getTargetProcessor(
    entryProcessorType: EntryProcessorTypes,
  ): CashTargetProcessor | undefined {
    switch (entryProcessorType) {
      case EntryProcessorTypes.CashOutFreight:
        return 'Freight';
      case EntryProcessorTypes.CashOutTrucking:
        return 'Fleet';
      default:
        // Cash-In does not choose P-Freight vs P-Fleet.
        return undefined;
    }
  }

  /**
   * Yard batches are checked against live D365 before they post: customer,
   * dimension, tag, offset account and open balance must still agree with the
   * upload. A change blocks the post with the standard error message.
   */
  private async ensureYardBatchMatchesD365(
    batchId: string,
    company: string,
  ): Promise<void> {
    const rows: YardBatchRowSnapshot[] = [];
    const lineByInvoice = new Map<string, number>();
    const cursor =
      await this.dataBatchService.getEnhancedRecordsStream(batchId);
    for await (const record of this.cursorToAsyncIterable<CashEntryDynDataModel>(
      cursor,
    )) {
      const { lineNumber, row } = yardBatchRowFromStoredRecord(
        record.data as unknown as Record<string, unknown>,
      );
      lineByInvoice.set(row.invoiceNumber, lineNumber ?? rows.length + 1);
      rows.push(row);
    }
    const problems = await this.yardRecheck!.recheck(company, rows);
    if (problems.length > 0) {
      // Same shape as the other validation failures, so the post dialog lists each line.
      throw new BadRequestException({
        message: 'D365 changed since this batch was uploaded',
        errors: problems.map((problem) => ({
          lineNumber: lineByInvoice.get(problem.split(':')[0]),
          missingFields: [problem],
        })),
        details: `${problems.length} invoice(s) changed in D365; upload the file again before posting.`,
      });
    }
  }

  /**
   * Credit note settlement batches are checked against live D365 before they
   * post: each credit note and invoice must still be open for the stored amount.
   */
  private async ensureCreditNotePairsStillOpen(
    batchId: string,
    company: string,
  ): Promise<void> {
    const lines: CashEntryDynDataModel[] = [];
    const cursor =
      await this.dataBatchService.getEnhancedRecordsStream(batchId);
    for await (const record of this.cursorToAsyncIterable<CashEntryDynDataModel>(
      cursor,
    )) {
      lines.push(record.data as unknown as CashEntryDynDataModel);
    }
    const problems = await this.creditNoteSettlement!.recheck(
      company,
      storedSettlementPairs(lines),
    );
    if (problems.length > 0) {
      throw new BadRequestException({
        message: 'D365 changed since this batch was uploaded',
        errors: problems.map((p) => ({
          lineNumber: p.sourceRow,
          missingFields: [p.problem],
        })),
        details: `${problems.length} credit note pair(s) no longer settle in D365; upload the template again before posting.`,
      });
    }
  }

  private async validateBatch(batchId: string) {
    const batch = await this.dataBatchService.getByIdAsync(batchId);
    if (!batch) {
      throw new NotFoundException(`Batch with ID ${batchId} not found`);
    }
    if (
      batch.status === DataBatchStatus.Posting ||
      batch.status === DataBatchStatus.Posted ||
      batch.status === DataBatchStatus.Revalidating
    ) {
      throw new BadRequestException(
        `Batch status is ${batch.status} and cannot be posted to D365FO.`,
      );
    }
    if (batch.postingPaused) {
      throw new BadRequestException(
        'Posting is paused for this batch. Resume posting before sending it to D365FO.',
      );
    }
    if ((batch.errorCount ?? 0) > 0) {
      throw new BadRequestException(
        `Batch contains ${batch.errorCount} validation error(s) and cannot be posted to D365FO. Correct the source data and upload or reprocess the batch before posting.`,
      );
    }
    return batch;
  }

  private ensureCashEntryProcessor(entryProcessorType: EntryProcessorTypes) {
    const allowed = [
      EntryProcessorTypes.CashInFreight,
      EntryProcessorTypes.CashOutFreight,
      EntryProcessorTypes.CashInTrucking,
      EntryProcessorTypes.CashOutTrucking,
      EntryProcessorTypes.CashInShiplink,
      EntryProcessorTypes.CashInYard,
      EntryProcessorTypes.CashInCreditNoteSettlement,
    ];
    if (!allowed.includes(entryProcessorType)) {
      throw new BadRequestException(
        `Batch entryProcessorType ${entryProcessorType} is not supported for cash DFO posting`,
      );
    }
  }

  private async groupRecordsByJournalBatchNumber(
    batchId: string,
    cashDirection: 'in' | 'out',
    targetProcessor: CashTargetProcessor | undefined,
  ): Promise<Map<string, IDataEnhancedRecord<CashEntryDynDataModel>[]>> {
    const cursor =
      await this.dataBatchService.getEnhancedRecordsStream(batchId);

    const recordsStream =
      this.cursorToAsyncIterable<CashEntryDynDataModel>(cursor);

    const journalGroups = new Map<
      string,
      IDataEnhancedRecord<CashEntryDynDataModel>[]
    >();
    let recordCount = 0;

    for await (const record of recordsStream) {
      recordCount++;
      const data = record.data as unknown as CashEntryDynDataModel;
      if (!this.isValidCashRecord(data, record.id)) {
        continue;
      }

      const journalBatchNumber = data.JournalBatchNumber ?? '';
      const groupKey =
        cashDirection === 'out'
          ? this.cashOutGroupKey(
              journalBatchNumber,
              this.resolveCashOutRoute(data, targetProcessor),
            )
          : journalBatchNumber;
      if (!journalGroups.has(groupKey)) {
        journalGroups.set(groupKey, []);
      }

      journalGroups
        .get(groupKey)!
        .push(record as unknown as IDataEnhancedRecord<CashEntryDynDataModel>);
    }

    if (recordCount === 0) {
      throw new NotFoundException('No enhanced records found for this batch');
    }
    if (journalGroups.size === 0) {
      throw new BadRequestException(
        'No postable cash records were found. Every enhanced record is missing JournalBatchNumber.',
      );
    }

    this.logger.log(
      `Grouped ${recordCount} cash records into ${journalGroups.size} journal batches`,
    );

    return journalGroups;
  }

  private cashOutGroupKey(
    journalBatchNumber: string,
    route: CashJournalRoute,
  ): string {
    // Existing voucher/month/1,000-line batching is preserved. A route suffix
    // prevents a provisional batch from mixing different D365 header families.
    return [
      journalBatchNumber,
      route.kind,
      route.journalName,
      route.headerApi,
    ].join('::');
  }

  private resolveCashOutRoute(
    line: CashEntryDynDataModel,
    targetProcessor: CashTargetProcessor | undefined,
  ): CashJournalRoute {
    try {
      return this.routingService.resolve({
        safeType: line.SafeType,
        targetProcessor,
        voucherType: line.VoucherType,
      });
    } catch (error) {
      if (error instanceof CashJournalRoutingError) {
        throw new BadRequestException(
          `Cash line ${line.LineNumber ?? '?'}: ${error.message}`,
        );
      }
      throw error;
    }
  }

  private isValidCashRecord(
    data: CashEntryDynDataModel,
    recordId: string,
  ): boolean {
    if (!data || typeof data !== 'object') {
      return false;
    }
    const batchNum = data.JournalBatchNumber ?? '';
    if (!batchNum?.trim()) {
      this.logger.warn(
        `Skipping cash record ${recordId}: missing JournalBatchNumber`,
      );
      return false;
    }
    return true;
  }

  private mapToD365FOCashJournalRequests(
    journalGroups: Map<string, IDataEnhancedRecord<CashEntryDynDataModel>[]>,
    company: string,
    cashDirection: 'in' | 'out',
    targetProcessor: CashTargetProcessor | undefined,
    directCashInUpload = false,
    currencies?: CompanyRunConfig,
  ): CashJournalPostingGroup[] {
    const postingCurrencies = this.requirePostingCurrencies(
      company,
      currencies,
    );
    const result: CashJournalPostingGroup[] = [];

    for (const [_journalBatchNumber, lines] of journalGroups.entries()) {
      if (lines.length === 0) continue;

      if (cashDirection === 'in') {
        for (const chunk of this.splitCashInLines(lines)) {
          const header = this.mapHeaderFromLines(chunk, company);
          const mappedLines = this.mapLines(
            chunk,
            company,
            'in',
            undefined,
            directCashInUpload,
            postingCurrencies,
          );
          result.push({ header, lines: mappedLines });
        }
        continue;
      }

      const route = this.resolveCashOutRoute(lines[0].data, targetProcessor);
      const header = this.mapRoutedHeaderFromLines(lines, company, route);
      const mappedLines = this.mapLines(
        lines,
        company,
        route.lineDirection,
        route,
        false,
        postingCurrencies,
      );

      result.push({ route, header, lines: mappedLines });
    }

    return result;
  }

  private mapHeaderFromLines(
    lines: IDataEnhancedRecord<CashEntryDynDataModel>[],
    company: string,
  ): D365FOCustomerPaymentJournalHeaderRequest {
    const firstLine = lines[0].data;

    return {
      dataAreaId: company,
      JournalBatchNumber: firstLine.JournalBatchNumber ?? '',
      JournalName: firstLine.JournalName ?? '',
      Description: firstLine.Description ?? '',
    };
  }

  private mapRoutedHeaderFromLines(
    lines: IDataEnhancedRecord<CashEntryDynDataModel>[],
    company: string,
    route: CashJournalRoute,
  ): CashJournalHeaderRequest {
    const firstLine = lines[0].data;
    const baseHeader = {
      dataAreaId: company,
      JournalName: route.journalName,
      Description: firstLine.Description ?? '',
    };

    if (route.kind === 'ledger') {
      return baseHeader as LedgerJournalHeaderRequest;
    }

    return {
      ...baseHeader,
      // AP/AR services omit this provisional value from the header POST. It is
      // retained for validation/audit, then replaced by D365's returned number.
      JournalBatchNumber: firstLine.JournalBatchNumber ?? '',
    } as
      | D365FOCustomerPaymentJournalHeaderRequest
      | D365FOVendorInvoiceJournalHeaderRequest;
  }

  /**
   * Splits one Cash In journal into journals of at most the line limit. Each Cash In
   * line carries its own offset account, so it balances alone and no voucher is
   * split. Credit note settlement pairs share one voucher (offset-less), so a batch
   * that contains them is never split.
   */
  private splitCashInLines(
    lines: IDataEnhancedRecord<CashEntryDynDataModel>[],
  ): IDataEnhancedRecord<CashEntryDynDataModel>[][] {
    const limit = PostCashBatchToDFOHandler.CASH_IN_MAX_LINES_PER_JOURNAL;
    const sharesVoucher = lines.some(
      (line) =>
        String(line.data.SafeType ?? '').trim() ===
        CREDIT_NOTE_SETTLEMENT_SAFE_TYPE,
    );
    if (sharesVoucher || lines.length <= limit) return [lines];
    const chunks: IDataEnhancedRecord<CashEntryDynDataModel>[][] = [];
    for (let start = 0; start < lines.length; start += limit) {
      chunks.push(lines.slice(start, start + limit));
    }
    return chunks;
  }

  private mapLines(
    lines: IDataEnhancedRecord<CashEntryDynDataModel>[],
    company: string,
    cashDirection: 'in' | 'out',
    route?: CashJournalRoute,
    directCashInUpload = false,
    currencies?: CompanyRunConfig,
  ): D365FOCustomerPaymentJournalLineRequest[] {
    const postingCurrencies = this.requirePostingCurrencies(
      company,
      currencies,
    );
    return lines.map((lineRecord, groupLineIndex) => {
      const line = lineRecord.data;

      const accountDisplayValue = this.normalizeCashInWcaEuDisplayValue(
        normalizeCashCompositeDisplayValue(line.AccountDisplayValue),
        cashDirection,
      );
      const offsetAccountDisplayValue = this.normalizeCashInWcaEuDisplayValue(
        normalizeCashCompositeDisplayValue(line.OffsetAccountDisplayValue),
        cashDirection,
      );
      const defaultDim = line.DefaultDimensionsForAccountDisplayValue
        ? line.DefaultDimensionsForAccountDisplayValue
        : line.DefaultDimensionDisplayValue ||
          this.toDefaultDimensionDisplayValue(accountDisplayValue) ||
          '';
      const offsetDefaultDim =
        line.DefaultDimensionsForOffsetAccountDisplayValue
          ? line.DefaultDimensionsForOffsetAccountDisplayValue
          : line.OffsetDefaultDimensionDisplayValue ||
            this.toDefaultDimensionDisplayValue(offsetAccountDisplayValue) ||
            '';

      // D365 assigns line numbers inside each created header. Reindex after
      // route splitting so retry/idempotency checks match the actual header.
      // Excel LINENUMBER is preserved separately as sourceLineNumber.
      const lineNumber = groupLineIndex + 1;
      const transactionDate =
        line.TransactionDate || line.TransDate || line.Date || '';
      const credit = Number(line.CreditAmount ?? 0);
      const debit = Number(line.DebitAmount ?? 0);
      const transDate = this.normalizeTransDateForCustomApi(
        this.formatDate(transactionDate),
      );

      const accountTypeStr = this.mapEntryAccountTypeStrForCustom(
        cashDirection === 'in' &&
          this.isCashInWcaEuAccount(line.AccountDisplayValue)
          ? 'Ledger'
          : line.AccountType,
      );
      const offsetAccountTypeStr = this.mapEntryAccountTypeStrForCustom(
        cashDirection === 'in' &&
          this.isCashInWcaEuAccount(line.OffsetAccountDisplayValue)
          ? 'Ledger'
          : line.OffsetAccountType,
      );
      const isExplicitWithholdingCompanion =
        cashDirection === 'out' &&
        accountTypeStr === 'Vendor' &&
        offsetAccountTypeStr === 'Ledger' &&
        String(offsetAccountDisplayValue ?? '')
          .trim()
          .startsWith('223304');

      const defaultDimDisplayValue =
        normalizeCashCompositeDisplayValue(defaultDim);
      const offsetDefaultDimDisplayValue =
        normalizeCashCompositeDisplayValue(offsetDefaultDim);

      const sourceMarkedInvoice = (
        line.MarkedInvoice !== undefined
          ? line.MarkedInvoice
          : line.Invoice || ''
      ).trim();
      let vendorGroup = String(line.VendorGroup ?? '').trim();
      const sourceMarkedLines =
        line.MarkedLines?.map((markedLine) => ({
          // D365's custom settlement endpoint compares the stored invoice
          // identity literally. Validation normalizes; posting preserves it.
          InvoiceNumber: String(markedLine.InvoiceNumber ?? ''),
          OperationNumber: String(markedLine.OperationNumber ?? '').trim(),
          DocumentNumber: String(markedLine.DocumentNumber ?? '').trim(),
          HasWithHoldingLine: isExplicitWithholdingCompanion
            ? false
            : Boolean(markedLine.HasWithHoldingLine),
          ...(markedLine.FullSettlement !== undefined
            ? { FullSettlement: Boolean(markedLine.FullSettlement) }
            : {}),
        })) ?? [];
      // MarkedLines is authoritative for every Vendor Payment line, including
      // Vendor -> 223304 withholding companions. Do not clear or reconstruct
      // the identity at this posting boundary.
      const markedInvoice = sourceMarkedInvoice;
      const markedLines = sourceMarkedLines;
      const isCustodyLedgerSettlement =
        cashDirection === 'out' &&
        accountTypeStr === 'Vendor' &&
        String((line as any).SafeType ?? '').trim() === 'Custody Settlement' &&
        (String((line as any).SettlementTargetType ?? '').trim() ===
          'CustodyLedger' ||
          markedLines.some(
            (markedLine) =>
              !markedLine.InvoiceNumber.trim() &&
              Boolean(markedLine.DocumentNumber) &&
              Boolean(markedLine.OperationNumber),
          ));
      // Repair historical/retried formatted records at the last middleware
      // boundary. A blank-invoice document+operation mark is the explicit
      // CustodyLedger contract and must reach X++ with VendorGroup=Custody.
      if (!vendorGroup && isCustodyLedgerSettlement) {
        vendorGroup = 'Custody';
      }
      const routeSupportsMarking = !route || route.kind === 'vendor-invoice';
      const isExplicitlyUnmarked =
        cashDirection === 'out' &&
        String((line as any).SettlementIntent ?? '')
          .trim()
          .toLowerCase() === 'unmarked';
      const isUnmarkedVendorSettlement =
        cashDirection === 'out' &&
        accountTypeStr === 'Vendor' &&
        ['Vendor Payment', 'Custody Settlement'].includes(
          String((line as any).SafeType ?? '').trim(),
        ) &&
        markedLines.length === 0;
      const unmarkedInvoice =
        String(line.Invoice ?? '').trim() ||
        sourceMarkedInvoice ||
        sourceMarkedLines
          .map((markedLine) => markedLine.InvoiceNumber.trim())
          .find(Boolean) ||
        '';
      const transactionTextValue =
        cashDirection === 'out' &&
        (isExplicitlyUnmarked || isUnmarkedVendorSettlement)
          ? unmarkedInvoice
            ? `Unmarked - ${unmarkedInvoice}`
            : 'Unmarked'
          : line.TransactionText || line.Description || line.Text || '';
      const offsetTransactionTextValue =
        line.OffsetTransactionText || line.PaymentReference || '';

      if (
        routeSupportsMarking &&
        accountTypeStr === 'Vendor' &&
        markedInvoice &&
        markedLines.length === 0
      ) {
        throw new BadRequestException(
          `Cash line ${line.LineNumber ?? '?'} has MarkedInvoice "${markedInvoice}" but no MarkedLines. Settlement intent must be resolved before posting.`,
        );
      }

      // Vendor-invoice settlement has a strict transaction identity contract.
      // Do not let the fallback below reconstruct an incomplete marked line:
      // D365 must receive both invoice and document for every marked line.
      const isVendorInvoiceSettlement =
        cashDirection === 'out' &&
        route?.kind === 'vendor-invoice' &&
        accountTypeStr === 'Vendor' &&
        markedLines.length > 0;
      if (isVendorInvoiceSettlement) {
        const allowsBlankInvoice =
          String((line as any).SafeType ?? '').trim() ===
            'Custody Settlement' &&
          (String((line as any).SettlementTargetType ?? '').trim() ===
            'CustodyLedger' ||
            Number(line.CreditAmount ?? 0) > 0);
        const invalidMarkedLine = markedLines.find(
          (markedLine) =>
            (!allowsBlankInvoice && !markedLine.InvoiceNumber.trim()) ||
            !markedLine.DocumentNumber,
        );
        if (invalidMarkedLine) {
          throw new BadRequestException(
            `Cash line ${line.LineNumber ?? '?'} has an invalid marked line. Vendor settlement requires both InvoiceNumber and DocumentNumber in every MarkedLines entry.`,
          );
        }
      }

      const customLineApiBody: TSLedgerJournalTransCustomRequestBody = {
        // This is filled later from the successful header-post response.
        journalNum: '',
        AccountNum: accountDisplayValue,
        accountTypeStr,

        BANKTRANSACTIONTYPE: this.mapVoucherTypeToBankTransactionType(
          line.VoucherType,
        ),
        CENTRALBANKPURPOSECODE: '',
        CENTRALBANKPURPOSETEXT: '',

        company,
        creditAmount: credit,
        currency: line.CurrencyCode ?? '',
        debitAmount: debit,

        ExchangeRate:
          cashDirection === 'in'
            ? this.resolveCashInExchangeRate(line, postingCurrencies)
            : this.resolveCashOutExchangeRate(line, postingCurrencies),

        // D365 expects exchange-rate fields in the scaled-by-100 format.
        ReportingExchangeRate: (line.ReportingCurrencyExchRate || 0) * 100,

        DEFAULTDIMENSIONDISPLAYVALUE: defaultDimDisplayValue,
        offsetDEFAULTDIMENSIONDISPLAYVALUE: offsetDefaultDimDisplayValue,
        FinTagStr: line.FinTagDisplayValue ?? '',
        ISPREPAYMENT: 'No',
        ITEMWITHHOLDINGTAXGROUP: line.ItemWithholdingTaxGroupCode ?? '',

        offsetAccountDisplayValue: this.isMainAccountOnlyLine(
          line,
          cashDirection,
          route,
        )
          ? ''
          : route && route.kind !== 'vendor-invoice'
            ? offsetAccountDisplayValue
            : offsetAccountDisplayValue || accountDisplayValue,
        OffsetAccountTypeStr: offsetAccountTypeStr,
        OffsetCompany: line.OffsetCompany || company,
        OFFSETFINTAGDISPLAYVALUE: line.OffsetFinTagDisplayValue ?? '',
        OFFSETTRANSACTIONTEXT: offsetTransactionTextValue,

        PAYMENTID: line.PaymentId ?? '',
        PAYMENTMETHODNAME:
          this.toOptionalTrimmedString(line.PaymentMethodName) ?? '',
        PAYMENTNOTES:
          cashDirection === 'in'
            ? line.Description || line.TransactionText || ''
            : transactionTextValue,
        PAYMENTREFERENCE: line.PaymentReference ?? '',
        // TODO: mapping is unknown; keeping empty until confirmed.
        PAYMENTSPECIFICATION: '',

        PostingProfile: line.PostingProfile ?? '',

        TaxGroup: this.normalizeTaxGroup(line.SalesTaxGroup),
        TAXITEMGROUP: line.ItemSalesTaxGroup ?? '',

        transDate,
        DocumentNum: line.Document ?? '',
        DocumentDate: this.normalizeTransDateForCustomApi(
          this.formatDate(line.DocumentDate || transactionDate),
        ),
        TRANSACTIONTEXT: transactionTextValue,
        MarkedLines: [],
      };

      // FO JournalLineContract::constructFromJsonObject always does
      // jsonMap.lookup("VendorGroup") (no exists check). Ledger / non-vendor
      // lines must still send an empty string or FO throws
      // `The value "VendorGroup" is not found in the map.`
      customLineApiBody.VendorGroup =
        cashDirection === 'out' && accountTypeStr === 'Vendor'
          ? vendorGroup
          : '';

      const isCashOutVendorSettlementLine =
        cashDirection === 'out' &&
        accountTypeStr === 'Vendor' &&
        ['Custody Settlement', 'Custody Issue', 'Vendor Payment'].includes(
          String((line as any).SafeType ?? '').trim(),
        );
      // Cash-out vendor settlement/issue bodies are strict: MarkedLines is the
      // authoritative settlement contract. Preserve every value from the
      // array (InvoiceNumber, OperationNumber, DocumentNumber, and
      // HasWithHoldingLine) and never reconstruct an entry from top-level
      // invoice/document fields.
      customLineApiBody.MarkedLines = directCashInUpload
        ? []
        : isCashOutVendorSettlementLine
          ? markedLines
          : markedLines.length > 0
            ? markedLines
            : markedInvoice
              ? [
                  {
                    InvoiceNumber: markedInvoice,
                    OperationNumber: String(
                      (line as any).OperationNumber ?? '',
                    ).trim(),
                    DocumentNumber: String(
                      (line as any).DocumentNumber ?? line.Document ?? '',
                    ).trim(),
                    HasWithHoldingLine: Boolean(
                      (line as any).HasWithHoldingLine,
                    ),
                    ...((line as any).FullSettlement !== undefined
                      ? {
                          FullSettlement: Boolean((line as any).FullSettlement),
                        }
                      : {}),
                  },
                ]
              : [];
      delete customLineApiBody.MARKEDINVOICE;

      if (this.isMainAccountOnlyLine(line, cashDirection, route)) {
        this.omitOffsetFields(customLineApiBody);
      }

      return {
        dataAreaId: company,
        LineNumber: lineNumber,
        cashDirection,
        customLineApiBody,
        groupInvoice: String(
          line.Invoice ||
            markedLines[0]?.InvoiceNumber ||
            sourceMarkedInvoice ||
            '',
        ).trim(),
        ...(Number(line.SourceLineNumber) > 0
          ? { sourceLineNumber: Number(line.SourceLineNumber) }
          : {}),
        ...(cashDirection === 'in' && this.isCreditNoteSettlementLine(line)
          ? { creditNoteSettlement: true }
          : {}),
        // Not part of the X++ contract: consumed by the settlement step that
        // enables native withholding on the resolved D365 line.
        ...(line.NativeWithholding
          ? { nativeWithholding: { ...line.NativeWithholding } }
          : {}),
      };
    });
  }

  /**
   * Company currencies for a posting run, from the company's ledger. M-P keeps
   * its legacy currencies. Any other company without a ledger fails here,
   * before any D365 write.
   */
  private async loadCompanyCurrencies(
    company: string,
  ): Promise<CompanyRunConfig> {
    if (company === LEGACY_COMPANY_CODE) {
      return this.requirePostingCurrencies(company);
    }
    if (!this.queryBus) {
      throw new CompanyConfigurationError(
        company,
        ['ledger'],
        `Company "${company}" needs its ledger configuration to post, but none is available.`,
      );
    }
    const result = await this.queryBus.execute(
      new GetLedgersQuery({ company }),
    );
    return resolveCompanyRunConfig(company, result?.items ?? [], {
      rateType: 'default',
      chartOfAccounts: 'Chart of Accounts',
    });
  }

  private requirePostingCurrencies(
    company: string,
    currencies?: CompanyRunConfig,
  ): CompanyRunConfig {
    if (currencies) return currencies;
    if (company === LEGACY_COMPANY_CODE) {
      return resolveCompanyRunConfig(LEGACY_COMPANY_CODE, [], {
        rateType: 'default',
        chartOfAccounts: 'Chart of Accounts',
      });
    }
    throw new CompanyConfigurationError(
      company,
      ['posting currencies'],
      `Company "${company}" has no posting currencies loaded. Post through the company ledger configuration.`,
    );
  }

  /**
   * Cash-Out line rate. M-P keeps its legacy rule (EGP as 100, otherwise the
   * line rate or 100). Other companies use their own accounting-currency rule
   * and must supply a rate for foreign lines; nothing is defaulted to 100.
   */
  private resolveCashOutExchangeRate(
    line: CashEntryDynDataModel,
    currencies: CompanyRunConfig,
  ): number {
    const currency = (line.CurrencyCode ?? '').trim().toUpperCase();
    const quotation = accountingCurrencyQuotation(currency, currencies);
    if (quotation !== undefined) return quotation;
    if (currencies.source === 'legacy-m-p') {
      return line.ExchRate || 100;
    }
    if (!line.ExchRate || line.ExchRate <= 0) {
      throw new BadRequestException(
        `Cash-Out line ${line.LineNumber ?? '?'} has no exchange rate for ${currency || '(empty)'} in company "${currencies.company}".`,
      );
    }
    return line.ExchRate;
  }

  /**
   * Resolve the single transaction exchange-rate field used by the Cash-In
   * custom API contract.
   *
   * Cash-In lines created by the processor populate both ExchangeRate and
   * ExchRate for compatibility. The fallback to ExchangeRate also supports
   * already-formatted batches created before that synchronization fix.
   * EGP is D365's accounting currency and must be sent as 100. A missing
   * foreign-currency rate is rejected instead of silently becoming 100.
   */
  private resolveCashInExchangeRate(
    line: CashEntryDynDataModel,
    currencies: CompanyRunConfig,
  ): number {
    const currency = String(line.CurrencyCode ?? '')
      .trim()
      .toUpperCase();
    const quotation = accountingCurrencyQuotation(currency, currencies);
    if (quotation !== undefined) return quotation;

    const rate = [line.ExchRate, line.ExchangeRate]
      .map((value) => Number(value))
      .find((value) => Number.isFinite(value) && value > 0);

    if (rate === undefined) {
      throw new BadRequestException(
        `Cash-In line ${line.LineNumber ?? '?'} has no valid exchange rate for currency ${currency || '(empty)'}.`,
      );
    }

    return rate;
  }

  private isCashInWcaEuAccount(value: unknown): boolean {
    return (
      String(value ?? '')
        .trim()
        .toUpperCase()
        .split('|')[0]
        ?.trim() === 'WCA-EU'
    );
  }

  private normalizeCashInWcaEuDisplayValue(
    value: string,
    cashDirection: 'in' | 'out',
  ): string {
    return cashDirection === 'in' && this.isCashInWcaEuAccount(value)
      ? '125902'
      : value;
  }

  private isMainAccountOnlyLine(
    line: CashEntryDynDataModel,
    cashDirection: 'in' | 'out',
    route: CashJournalRoute | undefined,
  ): boolean {
    const noOffset =
      !this.toOptionalTrimmedString(line.OffsetAccountType) &&
      !this.toOptionalTrimmedString(line.OffsetAccountDisplayValue);
    // Credit note settlement pairs are Cash-In lines with no offset by design.
    if (cashDirection === 'in' && this.isCreditNoteSettlementLine(line)) {
      return noOffset;
    }
    return (
      cashDirection === 'out' &&
      route?.safeType !== 'Vendor Payment' &&
      noOffset
    );
  }

  private isCreditNoteSettlementLine(line: CashEntryDynDataModel): boolean {
    return (
      String(line.SafeType ?? '').trim() === CREDIT_NOTE_SETTLEMENT_SAFE_TYPE
    );
  }

  private omitOffsetFields(body: TSLedgerJournalTransCustomRequestBody): void {
    const payload = body as unknown as Record<string, unknown>;
    for (const key of Object.keys(payload)) {
      if (this.isOffsetFieldName(key)) delete payload[key];
    }
  }

  private isOffsetFieldName(fieldName: string): boolean {
    return fieldName.toLowerCase().startsWith('offset');
  }

  private normalizeTransDateForCustomApi(dateIsoString: string): string {
    const v = dateIsoString?.trim() ?? '';
    if (!v) return '';
    // Sample payload uses: 2026-04-21T00:00:00 (no milliseconds / no Z)
    return v.replace(/\.\d{3}Z$/, '').replace(/Z$/, '');
  }

  private toDefaultDimensionDisplayValue(
    value: string | undefined | null,
  ): string | undefined {
    const trimmed = this.toOptionalTrimmedString(value);
    if (!trimmed?.includes('|') || trimmed.startsWith('|')) return trimmed;

    const segments = trimmed.split('|');
    if (segments.length !== 20) return undefined;

    return `|${segments.slice(1).join('|')}`;
  }

  private mapEntryAccountTypeStrForCustom(
    type: unknown,
  ): TSLedgerJournalCustomAccountTypeStr {
    const raw =
      typeof type === 'string' || typeof type === 'number'
        ? String(type).trim()
        : '';
    if (!raw) return '' as TSLedgerJournalCustomAccountTypeStr;

    const normalized = raw.toLowerCase().replace(/\s+/g, '');
    if (normalized === 'vend' || normalized === 'vendor') return 'Vendor';
    if (normalized === 'cust') return 'Cust';
    if (normalized === 'pettycash' || normalized === 'rcash') return 'RCash';
    if (normalized === 'bank') return 'Bank';
    if (normalized === 'ledger') return 'Ledger';

    return '' as TSLedgerJournalCustomAccountTypeStr;
  }

  private mapVoucherTypeToBankTransactionType(voucherType?: string): string {
    const t = String(voucherType ?? '').trim();
    const lower = t.toLowerCase();
    if (lower.includes('transfer')) return 'Transfer';
    if (lower.includes('cash')) return 'Cash';
    if (lower.includes('cheque')) return 'Cheque';
    if (lower.includes('deposit')) return 'Deposit';
    if (lower.includes('pos')) return 'POS';
    return '';
  }

  private applyTestingMode(
    groupedJournals: CashJournalPostingGroup[],
  ): CashJournalPostingGroup[] {
    if (!this.testingModeEnabled) {
      return groupedJournals;
    }

    const first = groupedJournals[0];
    if (!first) {
      return groupedJournals;
    }

    const limited = {
      ...first,
      header: {
        ...first.header,
        Description: `[TESTING_ONLY] ${first.header.Description ?? ''}`.trim(),
      },
      lines: first.lines.slice(0, this.testingModeMaxLines),
    };

    this.logger.warn(
      `DFO cash journal TEST MODE enabled: enqueueing 1 header and ${limited.lines.length} lines (max ${this.testingModeMaxLines})`,
    );
    this.logger.log(
      `TEST MODE payload - header: ${JSON.stringify(limited.header, null, 2)}`,
    );
    this.logger.log(
      `TEST MODE payload - lines: ${JSON.stringify(limited.lines, null, 2)}`,
    );

    return [limited as CashJournalPostingGroup];
  }

  private validateCustomerPaymentJournals(
    groupedJournals: CashJournalPostingGroup[],
  ): void {
    const validationErrors: Array<{
      journalIndex?: number;
      lineNumber?: number;
      missingFields: string[];
    }> = [];

    groupedJournals.forEach((journal, journalIndex) => {
      const requiresProvisionalBatchNumber =
        !('route' in journal) || journal.route.kind !== 'ledger';
      const headerErrors = this.validateHeader(
        journal.header,
        requiresProvisionalBatchNumber,
      );
      if (headerErrors.length > 0) {
        validationErrors.push({
          journalIndex,
          missingFields: headerErrors,
        });
      }

      journal.lines.forEach((line) => {
        const lineErrors = this.validateLine(
          line,
          'route' in journal ? journal.route : undefined,
        );
        if (lineErrors.length > 0) {
          validationErrors.push({
            journalIndex,
            lineNumber: line.LineNumber,
            missingFields: lineErrors.map((field) =>
              this.describeLineValidationField(field, line),
            ),
          });
        }
      });
    });

    if (validationErrors.length > 0) {
      const errorMessages = validationErrors.map((error) => {
        if (error.lineNumber !== undefined) {
          return `Line ${error.lineNumber}: missing fields [${error.missingFields.join(', ')}]`;
        }
        return `Journal header (index ${error.journalIndex}): missing fields [${error.missingFields.join(', ')}]`;
      });

      throw new BadRequestException({
        message: 'Validation failed for routed cash journal data',
        errors: validationErrors,
        details: errorMessages.join('; '),
      });
    }
  }

  private validateHeader(
    header: CashJournalHeaderRequest,
    requiresProvisionalBatchNumber: boolean,
  ): string[] {
    const missingFields: string[] = [];

    if (!header.dataAreaId?.trim()) {
      missingFields.push('dataAreaId');
    }
    const provisionalBatchNumber =
      'JournalBatchNumber' in header ? header.JournalBatchNumber : undefined;
    if (requiresProvisionalBatchNumber && !provisionalBatchNumber?.trim()) {
      missingFields.push('JournalBatchNumber');
    }
    if (!header.JournalName?.trim()) {
      missingFields.push('JournalName');
    }
    if (!header.Description?.trim()) {
      missingFields.push('Description');
    }

    return missingFields;
  }

  private validateLine(
    line: D365FOCustomerPaymentJournalLineRequest,
    route?: CashJournalRoute,
  ): string[] {
    const missingFields: string[] = [];

    if (!line.dataAreaId?.trim()) {
      missingFields.push('dataAreaId');
    }
    if (line.LineNumber === undefined || line.LineNumber === null) {
      missingFields.push('LineNumber');
    }
    if (!line.cashDirection) {
      missingFields.push('cashDirection');
    }
    if (!line.customLineApiBody) {
      missingFields.push('customLineApiBody');
      return missingFields;
    }

    const body = line.customLineApiBody;
    if (!body.AccountNum?.trim()) {
      missingFields.push('customLineApiBody.AccountNum');
    }
    if (!body.accountTypeStr?.trim()) {
      missingFields.push('customLineApiBody.accountTypeStr');
    } else if (
      body.accountTypeStr === 'Bank' &&
      isKnownCashMainAccountNeverBank(body.AccountNum)
    ) {
      missingFields.push(
        `customLineApiBody.accountTypeStr: Account ${body.AccountNum} must be mapped as Ledger, not Bank`,
      );
    }
    if (
      line.cashDirection === 'out' &&
      route?.kind === 'vendor-invoice' &&
      route.safeType === 'Custody Settlement' &&
      body.accountTypeStr?.trim().toLowerCase() === 'vendor' &&
      !body.VendorGroup?.trim()
    ) {
      missingFields.push('customLineApiBody.VendorGroup');
    }
    if (!body.company?.trim()) {
      missingFields.push('customLineApiBody.company');
    }
    if (!body.currency?.trim()) {
      missingFields.push('customLineApiBody.currency');
    }
    if (!body.DEFAULTDIMENSIONDISPLAYVALUE?.trim()) {
      missingFields.push('customLineApiBody.DEFAULTDIMENSIONDISPLAYVALUE');
    }
    const isOffsetlessLine =
      !body.offsetDEFAULTDIMENSIONDISPLAYVALUE?.trim() &&
      !body.offsetAccountDisplayValue?.trim() &&
      !body.OffsetAccountTypeStr?.trim() &&
      ((line.cashDirection === 'out' && route?.safeType !== 'Vendor Payment') ||
        line.creditNoteSettlement === true);
    if (!isOffsetlessLine) {
      if (!body.offsetDEFAULTDIMENSIONDISPLAYVALUE?.trim()) {
        missingFields.push(
          'customLineApiBody.offsetDEFAULTDIMENSIONDISPLAYVALUE',
        );
      }
      if (!body.offsetAccountDisplayValue?.trim()) {
        missingFields.push('customLineApiBody.offsetAccountDisplayValue');
      } else if (
        body.OffsetAccountTypeStr === 'Bank' &&
        isKnownCashMainAccountNeverBank(body.offsetAccountDisplayValue)
      ) {
        missingFields.push(
          `customLineApiBody.OffsetAccountTypeStr: Offset account ${body.offsetAccountDisplayValue} must be mapped as Ledger, not Bank`,
        );
      }
      if (line.cashDirection !== 'out' && !body.OffsetAccountTypeStr?.trim()) {
        missingFields.push('customLineApiBody.OffsetAccountTypeStr');
      }
      if (!body.OffsetCompany?.trim()) {
        missingFields.push('customLineApiBody.OffsetCompany');
      }
    }
    if (!body.transDate?.trim()) {
      missingFields.push('customLineApiBody.transDate');
    }
    if (!this.isValidTaxGroup(body.TaxGroup)) {
      missingFields.push(
        'customLineApiBody.TaxGroup (must be Taxable or Non-Taxabl)',
      );
    }
    if (isCashPaymentReferenceTooLong(body.PAYMENTREFERENCE)) {
      missingFields.push(
        `customLineApiBody.PAYMENTREFERENCE (max ${CASH_PAYMENT_REFERENCE_MAX_LENGTH} characters)`,
      );
    }

    return missingFields;
  }

  private describeLineValidationField(
    field: string,
    line: D365FOCustomerPaymentJournalLineRequest,
  ): string {
    if (field !== 'customLineApiBody.VendorGroup') return field;

    const account =
      String(line.customLineApiBody?.AccountNum ?? '').trim() ||
      'the affected vendor';
    const invoice = String(line.groupInvoice ?? '').trim();
    const sourceLine = Number(line.sourceLineNumber);
    const location =
      Number.isFinite(sourceLine) && sourceLine > 0
        ? `Excel source line ${sourceLine}`
        : `formatted line ${line.LineNumber}`;
    const invoiceDetails = invoice ? ` for invoice "${invoice}"` : '';

    return (
      `Vendor group is missing for vendor account "${account}"${invoiceDetails} ` +
      `(${location}). Synchronize this vendor in D365FO or assign its VendorGroup, ` +
      'then reprocess the batch.'
    );
  }

  private isValidTaxGroup(taxGroup: string | undefined | null): boolean {
    const value = taxGroup?.trim() ?? '';
    return value === 'Taxable' || value === 'Non-Taxabl';
  }

  private normalizeTaxGroup(taxGroup: string | undefined | null): string {
    const value = taxGroup?.trim() ?? '';
    if (!value) return 'Non-Taxabl';

    const normalized = value.toLowerCase().replace(/[\s_-]+/g, '');
    if (normalized === 'taxable') return 'Taxable';

    return 'Non-Taxabl';
  }

  private async prepareBatchForPosting(batchId: string): Promise<void> {
    await Promise.all([
      this.dataBatchService.updateStatusAsync(batchId, DataBatchStatus.Posting),
      this.dataBatchService.clearDfoPostingErrorsAsync(batchId),
    ]);
  }

  private async enqueuePostingJob(
    batchId: string,
    company: string,
    payload: {
      groupedJournals: CashJournalPostingGroup[];
      cashDirection: 'in' | 'out';
      payloadVersion?: 1 | 2;
    },
  ): Promise<PostCashBatchToDFOResult> {
    const submission = await this.queueService.addDurableJob(
      QUEUES.DFO_CUSTOMER_PAYMENT_JOURNAL,
      'post-customer-payment-journal-dfo',
      {
        batchId,
        company,
        cashDirection: payload.cashDirection,
        sourceModule: 'CASH',
        // Version 2 requires route metadata and is used only by task-2045
        // outbound groups. Cash-In keeps its backward-compatible v1 shape.
        payloadVersion:
          payload.payloadVersion ?? (payload.cashDirection === 'out' ? 2 : 1),
      },
      payload.groupedJournals,
    );
    if (submission.status === 'already-completed') {
      await this.dataBatchService.updateStatusAsync(
        batchId,
        DataBatchStatus.Posted,
      );
    }

    this.logger.log(
      submission.status === 'queued' || submission.status === 'requeued'
        ? `${submission.message} Journal groups: ${payload.groupedJournals.length}`
        : submission.message,
    );

    return {
      jobId: submission.jobId,
      message: submission.message,
      submissionStatus: submission.status,
    };
  }

  private toOptionalTrimmedString(
    value: string | undefined | null,
  ): string | undefined {
    if (value === null || value === undefined) return undefined;
    const trimmed = String(value).trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }

  private async *cursorToAsyncIterable<TData>(
    cursor: any,
  ): AsyncIterable<IDataEnhancedRecord<TData>> {
    try {
      for await (const doc of cursor) {
        yield {
          id: doc._id.toString(),
          batchId: doc.batchId,
          dimensionModel: doc.dimensionModel,
          sourceIds: doc.sourceIds || [],
          data: doc.data as TData,
          dataModelType: doc.dataModelType,
          validationRunId: doc.validationRunId,
        };
      }
    } finally {
      if (cursor && typeof cursor.close === 'function') {
        await cursor.close().catch(() => {
          // ignore errors on close
        });
      }
    }
  }

  private formatDate(date?: Date | string): string {
    if (!date) {
      return '';
    }
    if (date instanceof Date) {
      return date.toISOString();
    }
    if (typeof date === 'string') {
      const parsed = new Date(date);
      if (isNaN(parsed.getTime())) {
        throw new Error(`Invalid date format: ${date}`);
      }
      return parsed.toISOString();
    }

    return '';
  }
}
