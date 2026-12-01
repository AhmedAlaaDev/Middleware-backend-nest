# Financial dimension values: owner-scoped unique index

## Problem

`financial_dimension_values` had a unique index on (`financialDimensionKey`, `value`). Dimension values are
stored per owner: `''` for shared values, or a company code. The same value can therefore legitimately exist
once per owner. With the old index, a MAS sync of a shared value (for example `LegalEntity` / `UORO`) collided
with the legacy row for that value and failed the whole Financial Dimensions job.

## Change (release 1.1.65)

- Unique index is now (`financialDimensionKey`, `value`, `legalEntityId`), named
  `financialDimensionKey_1_value_1_legalEntityId_1`.
- `upsertMany` adopts a legacy row (no owner field, m-p only) when D365 reports the value as shared, instead
  of inserting a second row. Company-owned values never adopt a legacy row.
- Duplicate identities inside one batch collapse to one write; owners are lower-cased.

## Live migration (done 2026-12-01 on the production database)

Run from the server, inside the app container, with the database's own connection string:

```
docker exec -i d365fo-middleware-production node - --apply < migrate-dimension-index.js
```

The script creates the new index first and drops the old one only after the new one exists. It refuses to
build the new index if duplicate (key, value, owner) rows exist. Dry run (the default) prints the plan only.

Result: 0 duplicate triples; indexes now `_id_`, `financialDimensionKey_1`, and the new unique index.

## Rollback

Only possible while no duplicate (key, value) rows exist across owners:
1. Drop `financialDimensionKey_1_value_1_legalEntityId_1`.
2. Create `financialDimensionKey_1_value_1` unique on (`financialDimensionKey`, `value`).
Check for duplicates first: the rollback fails if the new code has stored the same value for two owners.

## Watch-outs

- Releasing an older image (1.1.64 or earlier) after this migration makes that image's Mongoose startup try to
  recreate the old key+value unique index. That build fails while cross-owner duplicates exist, and the old
  code logs the error. Roll forward instead of back when possible.
