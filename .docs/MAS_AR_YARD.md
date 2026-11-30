# MAS AR Yard: upload yard invoices as customer invoices

Company `mas` (D365 "ALMAS"). This uploads the yard invoice register (Book1) as **AR free-text
invoices**, so revenue and VAT are recognised at invoice. The money is collected later with Cash In
(customer payment against the invoice). **Do not also upload the direct cash receipts workbooks**
(`mas-book1-to-receipts.ts`, template v3): that flow credits revenue on receipt, so revenue would be
counted twice.

## What changed in the code

- `POST DataMigration/AccountReceivable/Yard-Document` with `companyId=mas` now uses a MAS profile. For
  `m-p` nothing changes. The profile reads `MAS_AR_YARD_CONFIG_PATH` (JSON, read on every call, no
  restart). With no file every gate is closed and each row is blocked with a named error.
  Code: `src/modules/accounts-receivable/mas-yard/` and the `resolveMasMapping` branch in
  `account-receivable-yard-entry.processor.ts`.
- `POST Finance/MasterData/customers/mas/create-missing/:batchId` creates the missing customers of a MAS
  batch from `customerDefaults` (the existing single-customer command is reused per record).
- `scripts/mas-book1-to-ar-yard.ts` makes the upload file from Book1, `scripts/mas-ar-yard-readiness.ts`
  lists what still blocks it.

## The two templates

Finance's credit-customer example is two entries, so there are two templates, used in this order:

| | 1. MAS Invoices | 2. Collections |
|---|---|---|
| Entry | Debit customer, credit revenue (charge account, with VAT) | Debit cash, credit customer, settled to the invoice |
| Download | `GET DataMigration/AccountReceivable/MAS-Invoices-Template` (+ `MAS-Invoices-Guide`) | `GET DataMigration/Cash/CashIn-Collections-Template` (+ `CashIn-Collections-Guide`) |
| Upload | AR → Yard document, company **MAS** (`Yard-Document`) | Cash In → invoice-driven Yard upload (`CashIn-Yard-Invoice-Preview`) |
| Sheets | `Invoices`, `Charges`, `Shipping Lines`, `How to use` | one sheet `Template`, 8 fixed columns |
| Who fills what | Users: Invoices. Finance: Charges and Shipping Lines (revenue type, account, cost center, billing code, approval; billing classification) | Users: all columns |
| Link between them | `Invoice No` becomes the free text number `000000025/YD` | `InvoiceNumber` = that free text number |

The Charges and Shipping Lines sheets travel inside the upload and replace the configuration file's entries
for that upload only, so finance can maintain them in Excel. The configuration file keeps what does not change
per upload (tax groups, posting profile, dimensions, suffixes, credit note account, customer defaults).

`scripts/mas-book1-to-templates.ts` fills both templates from Book1 (in `output/mas-book1/templates/`) and reads
each result back with the upload's own reader. Collection lines are the invoices not reversed by a credit note
(a credit note and the invoice it reverses net to zero and are not collected).

## Configuration (`MAS_AR_YARD_CONFIG.candidate.json`)

Values already evidenced in the MAS sandbox (read-only, 2026-11-30) are filled in. Everything else is `null`
or empty and blocks.

| Key | Candidate | Status |
|---|---|---|
| `locationBySource` | `Elmas Yard` → `005` | Location 005 from finance dimensions (2401/024/002/005); confirm for AR |
| `dimensions.activityName` / `businessUnit` | `024` / `002` | Finance dimensions |
| `dimensions.salesMan`, `coordinatorMan`, `freightType`, `direction` | null | **Decide.** M-P uses 3171 / 3171 / Payable / Domestic; confirm they exist for MAS |
| `taxable` / `nonTaxable` | `TAX` + `Tax 14` / `NONTAXABLE` + `NONTAXABLE` | Exist in MAS D365. Whether Tax 14 posts VAT correctly is open (its posting group had no payable account in the sandbox) |
| `postingProfile` | `Customer` | The only MAS customer posting profile |
| `termsOfPayment` | `Cash` | Exists in MAS; used when the billing classification has none. Confirm |
| `invoiceSuffix` / `creditNoteSuffix` | `YD` / `YD-CN` | Proposed: same free text number rule as the yard flow (`000000025/YD`). Confirm |
| `creditNoteAccount` | null | **Decide** (M-P uses 417901) |
| `charges` | empty | **Decide**: In, Out, Shifting, Repair, Yard Services, each with ChargeType description (`item`), revenue account, cost center, billing code, `verified` |
| `shippingLines` | empty | **Decide**: CMA and Habag Lloyd, each with a billing classification created in D365 |
| `customerDefaults` | `DomesticC`, `TAX`, `Cash`, Organization, EGY, EGP | Group, terms and tax group exist in MAS. Confirm |

Evidence note: the evidenced revenue account for "In" is `415701` (finance journal GL-GNL-0000000000271),
while the yard business maps Lift on / Lift off to 415102 / 415101. Finance must say which applies to each
Book1 charge.

## MAS D365 and master data the upload needs

MAS has **no** customers, billing classifications, billing codes or free-text invoices yet (sandbox,
2026-11-30). Before a clean upload:

1. In D365 (MAS): create the billing classifications for CMA and Habag Lloyd, and a billing code for each
   charge. Confirm the ChargeType dimension values named in `charges[].item` exist.
2. In the middleware, sync MAS master data: customers, billing data, tax item groups, main accounts,
   financial dimensions, payment terms (`POST Finance/MasterData/.../sync` with `company=mas`).
3. Put the config file on the server (`mas-config/`, mounted read-only like the revenue config) and set
   `MAS_AR_YARD_CONFIG_PATH`. This needs one compose change and restart; later edits need none.

## Run order

1. Convert: `npx ts-node --transpile-only -r tsconfig-paths/register scripts/mas-book1-to-templates.ts [--safe <petty cash ID>]`
   Output in `output/mas-book1/templates/`: both filled templates, the blank ones, guides and reconciliation.
   (`mas-book1-to-ar-yard.ts` makes the older yard-source layout plus the customer list.)
2. Finance fills the yellow cells of the Charges and Shipping Lines sheets in `MAS-Invoices-Book1.xlsx`.
   Check: `... scripts/mas-ar-yard-readiness.ts --file <the invoices file> --config <your MAS config>`.
   Repeat until it lists nothing.
3. Upload the invoices file to AR → Yard document, company **MAS**. The batch is created with a line error
   for each missing customer.
4. Customers: `POST Finance/MasterData/customers/mas/create-missing/<batchId>` with `{"dryRun": true}` first,
   then `{"maxCount": 50}` repeatedly until `remaining` is 0. Then reprocess/revalidate the batch.
5. Post the batch (AR PostToDFO). D365 gets free-text invoices; **finance posts them in D365** (no posting
   call exists in the middleware).
6. Collection: Cash In yard-invoice upload, `InvoiceNumber` = the free text number (for example
   `000000025/YD`), after the invoices are posted.

## Not verified

- Nothing was run against D365 or the queue. The processor branch is covered by the pure resolver and
  planner tests, not by an end-to-end batch.
- Whether the AR posting step accepts MAS values (billing code, tax groups, dimensions), and how D365 posts
  the credit-note invoices.
- Customer account numbering: the default is the tax number itself (`accountPrefix` can add a prefix).
- Two tax numbers in Book1 are not 9 digits (NESTLE EGYPT 8 digits; AL BARAKA `CFA0984421`), and 9 tax
  numbers carry several name spellings. The customer list names the first-choice name and shows the variants.
