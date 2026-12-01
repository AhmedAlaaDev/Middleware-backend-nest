import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

export type FinancialDimensionValueDocument =
  HydratedDocument<FinancialDimensionValue>;

@Schema({
  collection: 'financial_dimension_values',
  timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' },
})
export class FinancialDimensionValue {
  @Prop()
  financialDimensionKey: string;

  @Prop()
  value: string;

  /** '' = shared by every company. A company code = restricted to that company. Missing = legacy (m-p only). */
  @Prop()
  legalEntityId?: string;

  @Prop()
  description?: string;

  @Prop()
  isSuspended?: 'Yes' | 'No';

  @Prop()
  isBlockedForManualEntry?: 'Yes' | 'No';

  @Prop()
  isTotal?: 'Yes' | 'No';

  @Prop()
  activeFrom?: Date;

  @Prop()
  activeTo?: Date;
}
export const FinancialDimensionValueSchema = SchemaFactory.createForClass(
  FinancialDimensionValue,
);
FinancialDimensionValueSchema.index({ financialDimensionKey: 1 });
// Unique per owner: a shared value ('') and a company's value may share key and value.
// Replaces the key+value index (financialDimensionKey_1_value_1), which the live database
// still has until the migration in .docs/MAS_DIMENSION_INDEX_MIGRATION.md is run.
FinancialDimensionValueSchema.index(
  { financialDimensionKey: 1, value: 1, legalEntityId: 1 },
  { unique: true, name: 'financialDimensionKey_1_value_1_legalEntityId_1' },
);
