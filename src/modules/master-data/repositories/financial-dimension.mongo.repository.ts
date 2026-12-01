import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';

import {
  ICreateFinancialDimension,
  ICreateFinancialDimensionValue,
  IFinancialDimension,
  IFinancialDimensionValue,
  IFinancialDimensionValueListFilter,
} from '@/modules/master-data/interfaces/financial-dimension.interface';
import {
  FinancialDimensionRepository,
  FinancialDimensionValueRepository,
} from '@/modules/master-data/repositories/interfaces/financial-dimension.repository';
import { FinancialDimensionValue } from '@/modules/master-data/schemas/financial-dimension-value.schema';
import { FinancialDimension } from '@/modules/master-data/schemas/financial-dimension.schema';

@Injectable()
export class FinancialDimensionMongoRepository implements FinancialDimensionRepository {
  constructor(
    @InjectModel(FinancialDimension.name)
    private readonly model: Model<FinancialDimension>,
  ) {}

  async upsertMany(items: ICreateFinancialDimension[]): Promise<void> {
    const ops = items.map((d) => ({
      updateOne: {
        filter: { financialKey: d.financialKey },
        update: { $set: d },
        upsert: true,
      },
    }));
    if (ops.length > 0) {
      await this.model.bulkWrite(ops, { ordered: false });
    }
  }

  public async count(): Promise<number> {
    return this.model.countDocuments();
  }

  async getList(options?: {
    skipCount?: number;
    maxCount?: number;
  }): Promise<IFinancialDimension[]> {
    const skip = options?.skipCount ?? 0;
    const limit = options?.maxCount ?? 150;
    const docs = await this.model.find().skip(skip).limit(limit).lean().exec();
    return docs.map((doc) => ({
      id: doc._id.toString(),
      financialKey: doc.financialKey,
    }));
  }

  async findByKey(financialKey: string): Promise<IFinancialDimension | null> {
    const doc = await this.model.findOne({ financialKey }).lean().exec();
    if (!doc) return null;
    return {
      id: doc._id.toString(),
      financialKey: doc.financialKey,
    };
  }
}

@Injectable()
export class FinancialDimensionValueMongoRepository implements FinancialDimensionValueRepository {
  constructor(
    @InjectModel(FinancialDimensionValue.name)
    private readonly model: Model<FinancialDimensionValue>,
  ) {}

  private escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  /**
   * Stores dimension values per owner ('' shared, or a company code). The unique index
   * is (key, value, owner), so the same value may exist once per owner.
   *
   * Rows written before owners existed have no legalEntityId field and are m-p only.
   * When D365 reports a value as shared, that legacy row is adopted (its owner is set
   * to '') instead of a second row being inserted. Company-owned values never adopt a
   * legacy row: nothing proves a legacy row belongs to another company.
   */
  async upsertMany(values: ICreateFinancialDimensionValue[]): Promise<void> {
    const byIdentity = new Map<string, ICreateFinancialDimensionValue>();
    for (const v of values) {
      const owner = (v.legalEntityId ?? '').trim().toLowerCase();
      byIdentity.set(
        `${v.financialDimensionKey}\u0001${v.value}\u0001${owner}`,
        {
          ...v,
          legalEntityId: owner,
        },
      );
    }
    const rows = [...byIdentity.values()];

    for (const row of rows) {
      if (row.legalEntityId !== '') continue;
      await this.model.updateOne(
        {
          financialDimensionKey: row.financialDimensionKey,
          value: row.value,
          legalEntityId: null,
        },
        { $set: { legalEntityId: '' } },
      );
    }

    const ops = rows.map((v) => ({
      updateOne: {
        filter: {
          financialDimensionKey: v.financialDimensionKey,
          value: v.value,
          legalEntityId: v.legalEntityId,
        },
        update: { $set: v },
        upsert: true,
      },
    }));
    if (ops.length > 0) {
      await this.model.bulkWrite(ops, { ordered: false });
    }
  }

  async getList(
    filter: IFinancialDimensionValueListFilter,
    options?: { skipCount?: number; maxCount?: number },
  ): Promise<IFinancialDimensionValue[]> {
    const q: Record<string, unknown> = {};
    if (filter.financialDimensionKey) {
      // Case-insensitive match so processor keys (e.g. SubVendor) match DB keys from D365 sync (e.g. Subvendor)
      q['financialDimensionKey'] = {
        $regex: `^${this.escapeRegExp(filter.financialDimensionKey)}$`,
        $options: 'i',
      };
    }
    if (filter.value) {
      // Case-insensitive partial match to support UI filtering/search
      q['value'] = {
        $regex: this.escapeRegExp(filter.value),
        $options: 'i',
      };
    }
    if (filter.company) {
      // Shared values ('') plus values restricted to this company. Legacy rows without
      // an owner are m-p only: nothing proves they are shared, so MAS never inherits them.
      const company = filter.company.trim().toLowerCase();
      if (company === 'm-p') {
        q['$or'] = [
          { legalEntityId: { $in: ['', 'm-p'] } },
          { legalEntityId: { $exists: false } },
          { legalEntityId: null },
        ];
      } else {
        q['legalEntityId'] = { $in: ['', company] };
      }
    }
    let query = this.model.find(q).lean();

    if (options?.skipCount !== undefined) {
      query = query.skip(options.skipCount);
    }

    if (options?.maxCount !== undefined) {
      query = query.limit(options.maxCount);
    }

    const docs = await query.exec();
    return docs.map((doc) => ({
      id: doc._id.toString(),
      financialDimensionKey: doc.financialDimensionKey,
      value: doc.value,
      description: doc.description,
      isSuspended: doc.isSuspended,
      isBlockedForManualEntry: doc.isBlockedForManualEntry,
      isTotal: doc.isTotal,
      activeFrom: doc.activeFrom,
      activeTo: doc.activeTo,
    }));
  }
}
