import { FinancialDimensionValueMongoRepository } from './financial-dimension.mongo.repository';

import type { ICreateFinancialDimensionValue } from '@/modules/master-data/interfaces';

type FakeModel = {
  updateOne: jest.Mock;
  bulkWrite: jest.Mock;
};

function repoWith(): {
  repo: FinancialDimensionValueMongoRepository;
  model: FakeModel;
} {
  const model: FakeModel = {
    updateOne: jest.fn().mockResolvedValue({}),
    bulkWrite: jest.fn().mockResolvedValue({}),
  };
  const repo = new FinancialDimensionValueMongoRepository(
    model as unknown as ConstructorParameters<
      typeof FinancialDimensionValueMongoRepository
    >[0],
  );
  return { repo, model };
}

const value = (
  overrides: Partial<ICreateFinancialDimensionValue>,
): ICreateFinancialDimensionValue =>
  ({
    financialDimensionKey: 'LegalEntity',
    value: 'UORO',
    legalEntityId: '',
    description: 'Euro Shipping',
    ...overrides,
  }) as ICreateFinancialDimensionValue;

describe('FinancialDimensionValueMongoRepository.upsertMany', () => {
  it('adopts a legacy owner-less row for a shared value, then upserts on the owner', async () => {
    const { repo, model } = repoWith();

    await repo.upsertMany([value({ legalEntityId: '' })]);

    expect(model.updateOne).toHaveBeenCalledWith(
      {
        financialDimensionKey: 'LegalEntity',
        value: 'UORO',
        legalEntityId: null,
      },
      { $set: { legalEntityId: '' } },
    );
    const ops = model.bulkWrite.mock.calls[0][0];
    expect(ops).toHaveLength(1);
    expect(ops[0].updateOne.filter).toEqual({
      financialDimensionKey: 'LegalEntity',
      value: 'UORO',
      legalEntityId: '',
    });
    expect(ops[0].updateOne.upsert).toBe(true);
  });

  it('never adopts a legacy row for a company-owned value', async () => {
    const { repo, model } = repoWith();

    await repo.upsertMany([value({ legalEntityId: 'mas' })]);

    expect(model.updateOne).not.toHaveBeenCalled();
    const ops = model.bulkWrite.mock.calls[0][0];
    expect(ops[0].updateOne.filter).toEqual({
      financialDimensionKey: 'LegalEntity',
      value: 'UORO',
      legalEntityId: 'mas',
    });
  });

  it('keeps the same value for two owners as two separate writes', async () => {
    const { repo, model } = repoWith();

    await repo.upsertMany([
      value({ legalEntityId: '' }),
      value({ legalEntityId: 'mas' }),
    ]);

    const ops = model.bulkWrite.mock.calls[0][0];
    expect(
      ops
        .map(
          (op: { updateOne: { filter: { legalEntityId: string } } }) =>
            op.updateOne.filter.legalEntityId,
        )
        .sort(),
    ).toEqual(['', 'mas']);
  });

  it('collapses duplicate identities in one batch into one write', async () => {
    const { repo, model } = repoWith();

    await repo.upsertMany([
      value({ legalEntityId: 'mas', description: 'first' }),
      value({ legalEntityId: 'MAS', description: 'second' }),
    ]);

    const ops = model.bulkWrite.mock.calls[0][0];
    expect(ops).toHaveLength(1);
    expect(ops[0].updateOne.filter.legalEntityId).toBe('mas');
    expect(ops[0].updateOne.update.$set.description).toBe('second');
  });

  it('writes nothing for an empty batch', async () => {
    const { repo, model } = repoWith();

    await repo.upsertMany([]);

    expect(model.updateOne).not.toHaveBeenCalled();
    expect(model.bulkWrite).not.toHaveBeenCalled();
  });
});
