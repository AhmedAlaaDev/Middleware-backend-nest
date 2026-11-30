import { Module } from '@nestjs/common';
import { CqrsModule } from '@nestjs/cqrs';

import { MasArYardConfigProvider } from '@/modules/accounts-receivable/mas-yard/mas-ar-yard.config.provider';
import {
  AccountReceivableFreightEntryProcessor,
  AccountReceivableFreightCreditNoteEntryProcessor,
  AccountReceivableTruckingCreditNoteEntryProcessor,
  AccountReceivableTruckingEntryProcessor,
  AccountReceivableYardEntryProcessor,
  AccountReceivableShippingLinesEntryProcessor,
} from '@/modules/accounts-receivable/processors';
import {
  CashInFreightEntryProcessor,
  CashInTruckingEntryProcessor,
  CashInShiplinkEntryProcessor,
  CashInYardEntryProcessor,
  CashInMasRevenueEntryProcessor,
  CashOutFreightEntryProcessor,
  CashOutTruckingEntryProcessor,
} from '@/modules/cash/processors';
import { CashOutExchangeRateService } from '@/modules/cash/services/cash-out-exchange-rate.service';
import {
  ClosingCustodySettlementEntryProcessor,
  ClosingFreightDifferenceEntryProcessor,
  ClosingFreightEntryProcessor,
  ClosingTruckingEntryProcessor,
} from '@/modules/closing/processors';
import { D365FOModule } from '@/modules/d365fo/d365fo.module';
import { EntryProcessorFactory } from '@/modules/entry-processor/entry-processor.factory';
import {
  EntryProcessorBaseDependencies,
  EntryProcessorUtilsService,
} from '@/modules/entry-processor/services';
import { MasterDataModule } from '@/modules/master-data/master-data.module';
import { SettingsModule } from '@/modules/settings/settings.module';
import {
  VendorFreightEntryProcessor,
  VendorPaymentFreightEntryProcessor,
  VendorPaymentTruckingEntryProcessor,
  VendorTruckingEntryProcessor,
} from '@/modules/vendor/processors';

const EntryProcessors = [
  AccountReceivableFreightEntryProcessor,
  AccountReceivableFreightCreditNoteEntryProcessor,
  AccountReceivableTruckingEntryProcessor,
  AccountReceivableTruckingCreditNoteEntryProcessor,
  AccountReceivableYardEntryProcessor,
  AccountReceivableShippingLinesEntryProcessor,
  VendorFreightEntryProcessor,
  VendorTruckingEntryProcessor,
  VendorPaymentFreightEntryProcessor,
  VendorPaymentTruckingEntryProcessor,
  CashInFreightEntryProcessor,
  CashOutFreightEntryProcessor,
  CashInTruckingEntryProcessor,
  CashOutTruckingEntryProcessor,
  CashInShiplinkEntryProcessor,
  CashInYardEntryProcessor,
  CashInMasRevenueEntryProcessor,
  ClosingFreightEntryProcessor,
  ClosingFreightDifferenceEntryProcessor,
  ClosingTruckingEntryProcessor,
  ClosingCustodySettlementEntryProcessor,
  // Add other processors here
];

@Module({
  imports: [CqrsModule, D365FOModule, MasterDataModule, SettingsModule],
  providers: [
    EntryProcessorUtilsService,
    CashOutExchangeRateService,
    MasArYardConfigProvider,
    EntryProcessorBaseDependencies,
    EntryProcessorFactory,
    ...EntryProcessors,
  ],
  exports: [EntryProcessorFactory],
})
export class EntryProcessorsModule {}
