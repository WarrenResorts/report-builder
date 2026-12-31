# Report Builder Project Plan

## 📋 Project Overview
Automated file processing system that receives files via email, processes them through Excel mapping, and sends the transformed results via email.

## 🎯 Core Requirements
- **Input**: Email with attached file (PDF, CSV, or TXT)
- **Processing**: Transform file using Excel mapping rules
- **Output**: Send processed CSV file via email
- **Constraints**: 
  - Use AWS services (serverless preferred)
  - Manage everything through GitHub/CDK (no AWS console)
  - Cost-effective solution

## 🏗️ Proposed Architecture

### AWS Services (Cost-Effective Serverless Approach)
1. **Amazon SES (Simple Email Service)**
   - Receive incoming emails with attachments
   - Send processed files via email
   - Cost: ~$0.10 per 1,000 emails

2. **Amazon S3**
   - Store incoming files
   - Store Excel mapping file
   - Store processed output files
   - Cost: ~$0.023 per GB/month

3. **AWS Lambda**
   - Process files (PDF parsing, CSV transformation)
   - Handle email triggers
   - Cost: First 1M requests free, then $0.20 per 1M requests

4. **Amazon EventBridge**
   - Schedule daily batch processing (cron job)
   - Trigger Lambda at specified time each day
   - Cost: First 1M events free

### Data Flow
```
Throughout Day: Emails → SES → S3 (store files)
Daily Schedule: EventBridge → Lambda → Process 24hr files → S3 (output) → SES (send)
```

### Processing Logic
1. **Collection Phase**: Receive and store files throughout the day (24-hour window)
2. **Scheduled Trigger**: Daily batch job processes all files from prior 24 hours
3. **Duplicate Check**: Skip files for property+date already processed, unless override email (Phase 6)
4. **Batch Processing**: Process all collected files using mapping rules
5. **Historical Comparison**: Compare current day data with previous day (Phase 7)
6. **Consolidation**: Combine all processed data into single CSV with property sections
7. **Net Change Calculation**: Generate delta reports showing day-to-day changes (Phase 7)
8. **Delivery**: Send consolidated report with optional comparison data via email

## 📝 Implementation Plan

### Phase 1: Infrastructure Setup ✅
- [x] CDK project structure
- [x] GitHub Actions CI/CD with enhanced features
- [x] Environment configuration (dev/prod)
- [x] KICS security scanning
- [x] Conventional commits validation
- [x] Automated release tagging
- [x] ESLint and Vitest configuration
- [x] AWS SES configuration
- [x] S3 buckets setup
- [x] Lambda functions scaffolding

### Phase 2: Email Processing ✅
- [x] SES email receiving configuration
- [x] Lambda function to handle incoming emails
- [x] Extract and store attachments in S3 with timestamps
- [x] Email parsing and validation
- [x] EventBridge scheduled rule infrastructure (logic incomplete)

### Phase 3: File Processing Engine ✅ **[COMPLETED]**
- [x] Complete EventBridge batch processing logic (moved from Phase 2)
- [x] Query S3 for files from last 24 hours
- [x] Upload and configure mapping file in S3
- [x] PDF text extraction utilities with metadata and structure detection
- [x] CSV parsing utilities with advanced features and validation
- [x] TXT file processing with structure detection and line analysis
- [x] Parser factory system for multi-format support (PDF, CSV, TXT, Excel)
- [x] Excel mapping file parser with transformation rules and validation
- [x] Data transformation engine with custom transformations and type conversion
- [x] Standardized CSV output generation with property-based organization
- [x] **Complete end-to-end integration:** File discovery → Parsing → Transformation → Report generation
- [x] **Phase 3A:** S3 file discovery and organization by property/date
- [x] **Phase 3B:** File parsing integration (all parsers: PDF, CSV, TXT, Excel)
- [x] **Phase 3C:** Excel mapping and transformation engine integration
- [x] **Phase 3D:** Consolidated report generation and S3 storage
- [x] Comprehensive test coverage (373+ tests, 85%+ coverage)
- [x] TypeScript type safety with zero compilation errors
- [x] Error handling and graceful degradation for parsing failures
- [x] Property mapping support via Parameter Store integration
- [x] Structured logging with correlation IDs for debugging
- [x] **Content-based duplicate detection** (propertyName + businessDate)
- [x] **Unique file identifiers** in email processor to prevent S3 overwrites
- [x] **Credit card processing fixes** (CASH, DIRECT BILLS preserved correctly)
- [x] **Enhanced parser patterns** for category lines (PET CHARGE, ADV DEPOSIT, etc.)

### Phase 4: Output Generation ✅ **[COMPLETED - INTEGRATED WITH PHASE 3]**
- [x] File validation and quality checks (integrated into parsers)
- [x] S3 storage of output files (consolidated reports stored in processed bucket)
- [x] Property identification and file organization (by sender email mapping)
- [x] **JE file generation** with correct debit/credit logic by account type
- [x] **StatJE file generation** with Subsidiary ID and Property Name columns
- [x] **Transaction ID format**: `WRH{SubsidiaryID}` for StatJE entries
- [x] **All 11 properties configured** with correct NetSuite IDs
- [x] **Credit card deposit records** (VISA/MASTER+DISCOVER combined, AMEX separate)
- [x] **Credit card sign handling fix** - AMEX refunds correctly show as Credits, deposits as Debits
- [x] **Multi-date property consolidation fix** - Separate reports for each business date from same property
- [x] **Detail Listing Summary parsing** - CITY 017, GUEST, TOTAL summary lines now captured

### Phase 5: Email Delivery ✅ **[COMPLETED]**
- [x] SES email sending configuration
- [x] Email template system
- [x] Email body with file processing summary (count of files per property)
- [x] Attachment handling for outbound emails (JE and StatJE CSV files)
- [x] Delivery confirmation
- [x] **Enhanced email body** with detailed property breakdown (property name, business date, JE/StatJE record counts)
- [x] **Date range display** for multi-day processing batches

### Phase 6: Duplicate Detection & Reprocessing Override ✅ **[COMPLETE]**
- [x] Check incoming files against historical processed files
- [x] Duplicate detection based on **property name + business date** (not file content)
- [x] O(1) lookup using S3 HeadObject (scales infinitely, ~50ms per check)
- [x] Skip duplicate files to prevent reprocessing same property/date
- [x] **Override email address** configuration in Parameter Store (`/report-builder/{env}/email/override-sender`)
- [x] Allow reprocessing when file comes from designated override email
- [x] Include skipped duplicates in email summary (HTML + plain text)
- [x] Logging for duplicate detection decisions
- [x] Processed markers written to `processed-markers/{businessDate}/{property}.json` in S3
- [x] `DuplicateDetector` service with full unit test coverage

### Phase 12: IHG / Opera daily files (new pipeline) ✅ **[COMPLETED — PRODUCTION LIVE]**

IHG-type properties send **Opera text exports** (`trial_balance*.txt`, `stat_dmy_seg*.txt`) instead of a Visual Matrix PDF. Outputs are the same **JE** and **StatJE** CSVs delivered via the same email/S3 pipeline as Visual Matrix properties. Technical reference in **`docs/opera-ihg-pipeline.md`**.

**First property live:** `holiday-inn-express-clover-lane` (sender: `hsaor-donotreply@hotels.ihg.com`), deployed to production June 2026.

- [x] Email processor accepts Opera `.txt` attachment types
- [x] Sender → slug mapping via SSM `email-mapping` for Opera properties
- [x] Opera file detection by filename pattern (`trial_balance*`, `stat_dmy_seg*`) in `FileProcessor`
- [x] Opera path branched correctly — VM mapping and VM-only steps are skipped
- [x] `parseTrialBalance` parser: CSV rows, `TRX_CODE` / `DESCRIPTION` / ledger columns / `TRX_DATE`, summary block (`CS_` prefixed keys) parsed into `summaryEntries` map
- [x] `parseStatDmySeg` parser: header + segment rows + summary rows; business date extracted
- [x] Trial balance + stat file pairing by `propertyId` + processing date
- [x] `OperaMappingLoader`: loads latest XLSX from `opera/` S3 prefix; supports **dual mapping** (`Map<string, OperaMappingEntry[]>`) so one `TRX_CODE` can map to multiple GL accounts
- [x] `OperaTransformation`: builds JE lines from transaction rows and summary block entries; summary-block-driven accounts (AR City Ledger, Deferred Revenue, Guest Ledger) use `CS_` keys for reliable netting
- [x] ADR, Occupancy, and RevPAR calculated from `roomsAvailable` (property config) + `totalRoomsOccupied` (stat data) + `ROOM_REVENUE_TRX_CODES`
- [x] Visa / MasterCard / Discover combined into single `Visa/MC/Discover` JE line (mirrors Visual Matrix behavior)
- [x] `property-config.ts` updated: `holiday-inn-express-clover-lane` with correct `subsidiaryFullName`, `roomsAvailable: 65`
- [x] CI/CD guard updated: prevents non-feature Dependabot PRs from overwriting active feature deployments in dev; `npm ci` added to deploy jobs to ensure correct Lambda bundling
- [x] All tests passing; Opera pipeline verified against real production reports

### Phase 14: Choice Hotels daily files (new pipeline) ✅ **[COMPLETE — pending deploy]**

3 properties send **Choice Hotels** Night Audit reports as ZIP attachments from the shared address `AUTO_MAIL_DELIVERY_SYSTEM@choicehotels.com`. The full pipeline is implemented and tested; the feature branch is open for review before production deployment.

**Properties**: Comfort Inn - Missoula (MT118), Comfort Inn & Suites - Ashland (OR258), Comfort Inn & Suites - Spokane Valley (WA244).

- [x] Receive and analyze sample Choice Hotels report files
- [x] Document file format, structure, and data fields
- [x] Define mapping strategy — new `choice/` S3 prefix with 7-column `Choice` sheet XLSX
- [x] Design parsers — `choice-journal-summary-parser.ts` and `choice-hotel-stats-parser.ts`
- [x] Define routing/detection logic — `getChoiceFileType` + `processChoiceFilePairs` in `file-processor.ts`; `processZipAttachment` + `resolvePropertySlugForZip` in `email-processor.ts`
- [x] Build JE and StatJE output — `choice-transformation.ts` using existing `JournalEntryGenerator` / `StatisticalEntryGenerator`
- [x] Configure the 3 Choice properties in `property-config.ts` with `choiceMappingName`
- [x] ZIP extraction via `adm-zip` in `email-processor`
- [x] Shared-sender routing via `__choice__` SSM sentinel + `choice:{code}` property-code lookup
- [x] Missing-file warning in summary email (`missingChoiceFiles`)
- [x] Full unit test coverage; all thresholds maintained
- [x] Add sender addresses + `choice:{code}` entries to SSM `email-mapping` in dev account
- [x] Upload the Choice mapping XLSX to `choice/` prefix in dev mapping bucket
- [x] Deploy to dev, verify with live data
- [x] Bug fixes found during dev verification: `adm-zip` excluded from ESM Lambda bundling, override-sender routing for Choice ZIPs, `choice/` prefix excluded from VisualMatrix mapping file scan, filename detection matches sanitized (underscore) filenames
- [x] Hotel feedback fixes (July 2026), verified working in dev: Deferred Revenue (`24000-263`) multiplier sign, duplicate zero-value Occy/ADR/RevPAR StatJE rows removed, Visa/MC/Discover combined into one JE row, `Sub Name` updated to common hotel names
- [ ] Add sender addresses + `choice:{code}` entries to SSM `email-mapping` in **production** account
- [ ] Upload the Choice mapping XLSX to `choice/` prefix in **production** mapping bucket
- [ ] Get PR #194 reviewed/approved and merged to `main`
- [ ] Manually trigger `deploy-production` workflow, then verify with live data in production
- [ ] See `docs/choice-hotels-pipeline.md` for full technical reference

### Phase 15: NetSuite Direct Import 📋 **[PROPOSED — PARTIALLY UNBLOCKED]**

Push JE/StatJE records directly into NetSuite via API in addition to the existing email, removing the hotels' manual CSV-import step. Full design in `docs/netsuite-direct-import-proposal.md`. Split across 4 branches since part of this work is blocked indefinitely on the hotels' NetSuite admin while the rest has no external dependency — see [Branch Strategy](#-branch-strategy--implementation-order) below.

- [x] Confirmed additive requirement — email stays, NetSuite push is a parallel path with email fallback on failure
- [x] Confirmed existing JE/StatJE CSV output already matches NetSuite's own import field names — no data-shape changes needed
- [x] Hotels' NetSuite tier confirmed: **SuiteSuccess Financials First, Standard Cloud Service**
- [x] **SuiteCloud Plus question effectively resolved** — Standard service tier's base concurrency (5 concurrent requests) is more than sufficient for our usage (1 JE + 1 StatJE post per property, once daily, sequential); SuiteCloud Plus is very unlikely to be needed. Not a hard confirmation from their NetSuite admin, but low risk.
- [x] `feature/netsuite-client-scaffolding` — API client module (`src/netsuite/`): `NetSuiteClient` (upsert-by-`externalId`, retry via `retry.ts`, returns failures instead of throwing), both possible auth strategies (`TokenBasedAuthProvider` for OAuth 1.0a/TBA, `OAuth2JwtAuthProvider` for OAuth2 M2M JWT bearer — zero new dependencies, native `crypto` only), and pure JE/StatJE payload mappers reusing the existing debit/credit and statistical-record-detection logic. Not wired into `file-processor.ts` yet. 47 tests, module coverage 100%/95%/100%/100% (stmts/branches/funcs/lines). ⚠️ Statistical Journal Entry's REST record type/field names are a best-effort guess, unverified until sandbox access (see branch below).
- [ ] `feature/netsuite-pipeline-integration` — wire client into `file-processor.ts` behind a default-off config flag, add "NetSuite Import Status" summary email section, SSM/Secrets Manager credential plumbing. No external dependency, can proceed now.
- [ ] `feature/netsuite-sandbox-verification` — **blocked** until hotels provide sandbox access. Point dev's flag at real sandbox, test against historical data, resolve real-world payload gaps.
- [ ] `feature/netsuite-production-rollout` — property-by-property production enablement + monitoring, once sandbox verification is proven out.
- [ ] **Still waiting on hotels/NetSuite admin**: sandbox account availability (check Setup → Company → Manage Sandboxes, or ask their rep), whether Statistical Journal Entry is exposed via SuiteTalk REST on their tier (biggest open unknown — may mean JE-only automation if not), auth method (TBA vs OAuth2), any custom required fields/segments on their JE/StatJE forms, JE approval routing behavior, and confirmation they don't manually adjust values during today's CSV import
- [ ] See `docs/netsuite-direct-import-proposal.md` for full technical reference

### Phase 16: HotelKey Pipeline (new PMS, portfolio-wide migration) 🚧 **[IN PROGRESS]**

The hotels are migrating from their current PMS'es (Visual Matrix, Opera/IHG, and eventually Choice) to a new PMS called **HotelKey**, over time, property by property. HotelKey exports a single combined "final audit" CSV per property per day containing **both** JE-relevant data (charge-type revenue, taxes, payment methods, ledger balances) and StatJE-relevant data (room counts, Occupancy %, ADR, RevPAR) in one file — unlike Opera's two separate `.txt` files. The mapping workbook format is new/bespoke (10 columns: `Report Type, Account, Descr, Column, Multiplier, Subsidiary, Location, Sub Name, Glacct Code, Glacct Name`) despite its sheet being named `"Opera"` by the hotel (it is **not** compatible with the existing Opera mapping loader's column layout — it needs its own loader).

**First property**: `holiday-inn-express-clover-lane` — currently live on the Opera/IHG pipeline, same sender (`hsaor-donotreply@hotels.ihg.com`), migrating in place. Confirmed **no `PropertyConfig` changes needed**: `subsidiaryInternalId: "10"`, `locationInternalId: "5"`, `creditCardDepositAccount: "10030-531"` already match the new mapping exactly. Dispatch stays purely filename-pattern-based (no pipeline-type field exists or is needed), so the same slug naturally starts routing to the new HotelKey code path once the hotel's sender starts sending `.csv` instead of `.txt` — both pipelines can coexist harmlessly during cutover since the user has confirmed there's no need to guard against both arriving on the same day (dev cutover will be clean).

**Explicitly portfolio-wide**: this must be built as a generic, reusable pipeline (like Opera/Choice), not special-cased to this one property, since every property is expected to eventually migrate to HotelKey regardless of what they're on today.

**Key technical risk identified and handled**: the combined CSV has multiple distinct sub-report sections, several sharing generic header text (`"Type"`, `"PAYMENT METHOD:"`) across different semantic sections. Confirmed **real name collisions** in the sample file — `In House`, `Advance Deposit`, `Direct Bill` each appear in both the Ledger Balances section (`Net Change` column, what the mapping wants) and an unrelated cash-drawer-reconciliation section (different numbers); `BAD DEBT WRITE OFF` appears as both a charge-type code (7600) and a payment-method name. A flat whole-file name search would silently grab the wrong number. **As-built**: `parseHotelKeyReport` splits the file into blank-line-delimited blocks, classifies each as code-keyed (second header column is literally `"Charge Type Code"` — merged into one `chargeTypesByCode` map) or name-keyed (kept as an ordered list of `namedSections`, each with its own `columns`/`rowsByName`); `resolveHotelKeyValue(report, account, column)` checks the code map first, then searches `namedSections` in file order for the first section whose columns include the requested `column` **and** whose rows include the requested `account` — the combination of column-presence + row-presence fully disambiguates all three real collisions (verified against the real sample file, not just hand-built fixtures).

**Mapping-loader design must NOT copy Opera's "newest file in flat prefix" approach as-is** — that pattern only works today because Opera has exactly one property. Since multiple properties are expected on HotelKey, the loader must resolve **per-property** mapping workbooks (e.g. `hotelkey/{property-slug}/*.xlsx` subfolders), not a single prefix-wide "newest wins" lookup, to avoid one property's mapping file silently overwriting another's once a second HotelKey property onboards.

- [x] Received and analyzed sample HotelKey mapping workbook (`HIEX HotelKey Mapping 11.10.26.xlsx`) and sample daily report CSV (`...-HSAOR-Holiday Inn Express and Suites Ashland-final-audit.csv`)
- [x] Confirmed property identity: same physical hotel as existing Opera property `holiday-inn-express-clover-lane` (matching NetSuite IDs), not a new property
- [x] Confirmed no `PropertyConfig` changes needed for this property
- [x] Confirmed production sender address: same existing address already configured for this property (reused once the hotel is told to start sending to dev)
- [x] Confirmed scope: HotelKey is the eventual universal PMS for the whole portfolio — design generically, not property-specific
- [x] Identified section-collision parsing risk with concrete evidence from the sample file
- [x] Created `feature/hotelkey-pipeline` branch
- [x] `src/hotelkey/hotelkey-mapping-loader.ts` — `HotelKeyMappingEntry`/`HotelKeyMapping` types (dual-mapping, array per key); S3 prefix `hotelkey/{property-slug}/`; per-property "newest file in that property's subfolder" resolution via `loadHotelKeyMapping`; `parseHotelKeyMappingWorkbook` reads `workbook.worksheets[0]` by **position** (robust to the hotel's sheet literally being named `"Opera"`)
- [x] `src/hotelkey/hotelkey-report-parser.ts` — section-aware CSV parser (`parseHotelKeyReport`/`resolveHotelKeyValue`, design detailed above); local quote-aware `parseHotelKeyCsvRow()` splitter (handles `"2,571.06"`-style quoted thousands separators, same format Choice uses); `resolveHotelKeyValue` returns `undefined` (not a throw) when an `Account`/`Column` can't be resolved, and the transformation layer logs a warning and skips that row
- [x] `src/hotelkey/hotelkey-transformation.ts` — `transformHotelKeyReportToJERecords` / `transformHotelKeyReportToStatJERecords`, driven by the mapping's `Report Type` (Accounting/Statistical) + `Column`; each mapping row emits its own `TransformedJERecord`/`TransformedStatJERecord` (confirmed via `journal-entry-generator.ts` that no downstream account-level netting happens, so multiple rows against one GL account is the correct/expected shape), **except** VISA/MASTER/DISCOVER, which are combined into a single `Visa/MC/Discover` JE line (hotel request, December 2026 — same convention as Opera/Choice/Visual Matrix; only when 2+ of the three are present and they map to the same GL account, otherwise separate rows; AMEX is never combined); JE skips zero-amount rows, StatJE does **not** (zero occupancy is still meaningful); ADR/Occupancy/RevPAR/Available-Rooms come straight from the file's own precomputed Statistical rows (Choice-style) — no hardcoded room-revenue-code-set math needed
- [x] `file-processor.ts`: new `getHotelKeyFileType()` filename matcher — match on the stable `-final-audit.csv` suffix (case-insensitive); wired into `applyAccountCodeMappings` via new `processHotelKeyFiles()` (single-file-per-property-per-day, no pair-matching/missing-file tracking needed, unlike Opera/Choice) and `loadHotelKeyMappingsIfNeeded()` (per-property mapping map, loaded once per batch); generic CSV parser bypassed for HotelKey files (stored as raw text) same as Choice, since the generic parser's single-consistent-column-count assumption doesn't hold for a 15-section combined file
- [x] Override-sender routing (December 2026): HotelKey `final-audit` CSV / `hotel-statistics` PDF attachments sent from an `email/override-sender` address (not in `email-mapping`) are routed by the hotel code in the filename (e.g. `HSAOR`) via an SSM `email-mapping` entry `hotelkey:{code}` → property slug (mirrors Choice's `choice:{code}`). Non-override senders and unmapped codes fall back to the normal sender lookup. **Requires adding `hotelkey:hsaor` → `holiday-inn-express-clover-lane` to `email-mapping` in dev and prod.**
- [x] Add `hotelkey/` to the Visual Matrix mapping loader's prefix-exclusion list (alongside `opera/`/`choice/`)
- [x] Business-date handling: HotelKey filename date = business date **+ 1 day** (per the hotel's email) — `parseHotelKeyBusinessDate()` extracts the filename date and subtracts one UTC day, with a fallback to the S3 folder date (with a warning) if the filename doesn't match the expected pattern
- [x] Email processor: confirmed `.csv` already accepted as a valid attachment type generically (`validExtensions` in `email-processor.ts`) — no new routing needed since sender is already mapped to this property's slug
- [x] Full unit test coverage for the new parser/loader/transformation modules (49 tests across the three `src/hotelkey/*.test.ts` files) plus `getHotelKeyFileType` unit tests in `file-processor.test.ts` — all passing, `npm run build`/`lint`/`format:check` clean, `better-npm-audit audit --level high` clean (moderate-only advisories, none new). Additionally smoke-tested end-to-end against the **real** sample mapping + CSV (not just hand-built fixtures) — all 7 real StatJE values matched the sample report exactly (Available Rooms=65, ADR=123.80, RevPAR=41.90, Occupancy=33.85%, etc.) and 13 real JE lines were generated correctly.
- [ ] Upload the HotelKey mapping XLSX to `hotelkey/holiday-inn-express-clover-lane/` in the **dev** mapping bucket
- [ ] Tell the hotel to start sending HotelKey exports to the dev environment; get a real test file processed end-to-end
- [ ] Iterate on multiplier/GL corrections with the hotel (they've flagged they expect to adjust some) — same dev-verify-with-hotel-signoff loop used for Choice
- [ ] Write `docs/hotelkey-pipeline.md` (format reference, section-parsing design, per-property mapping-folder convention)
- [ ] Update `AGENTS.md` architecture + onboarding sections once the pipeline is proven in dev
- [ ] Production rollout: add dev-verified mapping + SSM entries to prod (if sender changes) and deploy, once hotel confirms HSAOR/Clover Lane is ready to cut over for real
- [ ] Revisit Opera's own mapping-loader "newest file in flat prefix" pattern — same per-property-subfolder fix should probably be retrofitted there too before a second Opera property ever appears (tracked here, not blocking this phase)

### Phase 7: Day-to-Day Comparison Engine
- [ ] Enhanced S3 storage structure for processed daily data
- [ ] Historical data retrieval functions
- [ ] Day-to-day comparison algorithms
- [ ] Net change calculation logic
- [ ] Handle missing previous day data scenarios
- [ ] Enhanced report format with delta sections
- [ ] Data standardization for cross-format comparison
- [ ] **Weekly Summary Reports** (aggregate weekly data, enable EventBridge weekly rule)

### Phase 8: Error Handling & Resilience ✅
- [x] Dead letter queues (DLQ) implementation
- [x] SNS alerting for DLQ messages
- [x] CloudWatch alarms for monitoring
- [ ] Enhanced retry mechanisms with exponential backoff
- [ ] Structured error handling and recovery
- [ ] Circuit breaker patterns for AWS service failures
- [ ] Error categorization and alerting thresholds

### Phase 9: Comprehensive Monitoring & Observability 📊
- [ ] CloudWatch custom metrics and dashboards
- [ ] Real-time alerting system (email processing failures, batch job issues)
- [ ] Performance monitoring and optimization
- [ ] Business metrics tracking (daily file counts, processing times)
- [ ] Cost monitoring and optimization alerts
- [ ] Health checks and uptime monitoring
- [ ] Log aggregation and searchable logging
- [ ] X-Ray distributed tracing for complex workflows

### Phase 10: Testing & Deployment ✅ **[COMPLETED]**
- [x] Unit tests for Lambda functions (email processor)
- [x] Integration tests for DLQ infrastructure
- [x] Basic CI/CD pipeline setup
- [x] Comprehensive parser tests (489+ tests, all coverage thresholds met)
- [x] Integration tests for file processing logic
- [x] **End-to-end testing with real data from all 11 properties**
- [x] Development environment deployment
- [x] Production environment deployment
- [x] **Production SES configured** for `aws.warrenresorthotels.com` subdomain
- [x] **Production Parameter Store configured** (incoming-address, from-address, recipients)
- [x] **Production EventBridge schedules** aligned with development (1 PM MST daily)
- [x] **npm audit vulnerabilities resolved** (fast-xml-parser override, removed unused dependencies)

### Phase 11: Code Quality Optimization 🎯 **[FUTURE]**
- [ ] Achieve 100% test coverage across all thresholds
- [ ] Performance optimization and benchmarking
- [ ] Code review and refactoring for maintainability
- [ ] Documentation enhancement and API documentation
- [ ] Security audit and vulnerability assessment

### Phase 13: Dependency Maintenance 🔧 **[ONGOING]**
- [x] `npm audit` threshold raised to `high` only — eliminates recurring churn from moderate advisories in dev tooling (brace-expansion, postcss) that keep getting re-issued with new IDs
- [x] All Dependabot version bumps consolidated into single PR (#174) — all non-breaking packages updated to latest
- [x] `aws-actions/configure-aws-credentials` updated to v6.2.0 in CI workflow
- [ ] **`pdf-parse` v2 migration** — Blocked. v2 replaced the function-based API with a class-based API and removed the `pagerender` callback that we use to insert pipe delimiters for columnar text parsing in Visual Matrix PDFs. `pdfjs-dist` was previously investigated as a direct replacement but could not be made to work. Needs dedicated investigation before proceeding. Current v1 is stable and functional.

> **📝 Note**: After successful production deployment and system stability, return to achieve 100% coverage on all metrics (statements, branches, functions, lines) across the entire codebase for maximum code quality and confidence.

## 🆕 Duplicate Detection & Reprocessing Override (Phase 6)

### Overview
Prevents reprocessing of files that have already been processed for the same property and business date, while allowing designated override emails to force reprocessing when corrections are needed.

### Key Features
- **Property + Date Check**: Detects if a report for the same property and business date already exists
- **O(1) Scalability**: Uses S3 HeadObject for instant lookups regardless of history size
- **Override Email**: Designated email addresses can bypass duplicate detection
- **Email Summary**: Reports skipped duplicates in daily processing summary

### Technical Implementation
```
Duplicate Check Flow:
1. Extract propertyId and businessDate from incoming file
2. Check: does reports/{businessDate}/{propertyId}/ exist?
3. If exists AND sender != override email → skip
4. If not exists OR sender == override email → process
```

### Cost & Performance Impact
- **Additional Cost**: ~$0.01/year (S3 HeadObject requests)
- **Lookup Time**: ~50ms per file (constant, never increases)
- **Scales to**: Millions of files with same performance

### Configuration
- Override email stored in Parameter Store: `/report-builder/{env}/override-email`
- Skipped files logged with reason and sender info
- Summary includes count of duplicates skipped

## 🆕 Day-to-Day Comparison Feature (Phase 7)

### Overview
Enhanced reporting capability that compares current day data with previous day data to calculate net changes, new transactions, and identify differences across all properties.

### Key Features
- **Historical Data Storage**: Retain processed daily data for comparison
- **Net Change Calculations**: Automatic delta calculations between consecutive days
- **Missing Data Handling**: Graceful handling when previous day data is unavailable
- **Cross-Format Comparison**: Compare data regardless of source format (PDF, CSV, TXT)
- **Enhanced Reports**: Include both current data and change summaries

### Technical Implementation
```
Enhanced S3 Structure:
├── daily-files/{property-id}/{YYYY-MM-DD}/     # Raw daily files
├── processed-data/{property-id}/{YYYY-MM-DD}/  # Standardized processed data
└── comparison-reports/{YYYY-MM-DD}/            # Delta reports
```

### Comparison Logic
1. **Data Standardization**: Convert all formats to common JSON structure
2. **Historical Lookup**: Retrieve previous day's processed data from S3
3. **Delta Calculation**: Compare account codes, amounts, transaction counts
4. **Report Enhancement**: Add "Net Changes" section to daily reports
5. **Missing Data Scenarios**: Handle first-day processing and data gaps

### Use Cases
- Track daily revenue changes across properties
- Identify new or removed transaction types
- Monitor payment method trends
- Detect data processing anomalies

## 🛠️ Technical Decisions

### File Processing Options
1. **PDF Processing**: AWS Textract (managed) vs pdfjs-dist (in Lambda)
2. **Excel Mapping**: ExcelJS library in Lambda
3. **CSV Processing**: Built-in Node.js csv-parser
4. **Data Comparison**: Custom delta engine with JSON diff algorithms

### Cost Optimization Strategies
- Use Lambda with minimal memory allocation
- Implement S3 lifecycle policies
- Use SES in same region to avoid data transfer costs
- Implement efficient file processing to minimize Lambda execution time

## 📊 Estimated Monthly Costs (14 emails/day = ~420/month)

### Basic Processing (Phases 1-5)
- **SES**: ~$0.50 (well within free tier for receiving, minimal sending costs)
- **S3**: ~$0.50 (storing ~84MB/month of files)
- **Lambda**: ~$0.10 (processing time minimal, within free tier)
- **Basic Total**: ~$1-2/month

### With Duplicate Detection (Phase 6)
- **S3 HeadObject Requests**: ~$0.001/month (negligible)
- **Lambda**: No change (adds ~1-2 seconds to batch processing)
- **Duplicate Detection Total**: ~$0.001/month (essentially free)

### With Day-to-Day Comparison (Phase 7)
- **SES**: ~$0.50 (unchanged)
- **S3**: ~$1.00 (additional storage for processed data + comparison reports)
- **Lambda**: ~$0.25 (longer execution time for comparison logic)
- **Enhanced Total**: ~$2-3/month (still very cost-effective)

### With Error Handling & Resilience (Phase 8)
- **DLQ & Enhanced Retry**: ~$0.05/month (minimal Lambda invocations)
- **Additional S3 Storage**: ~$0.05/month (error logs and retry artifacts)
- **Resilience Total**: ~$2.10-3.10/month

### With Comprehensive Monitoring (Phase 9)
- **CloudWatch Metrics**: ~$2.40/month (8 custom metrics)
- **CloudWatch Alarms**: ~$0.60/month (6 alarms)
- **CloudWatch Dashboard**: ~$3.00/month (1 dashboard)
- **X-Ray Tracing**: ~$0.01/month (minimal traces)
- **Full Monitoring Total**: ~$7.50/month

### Cost Impact Analysis
- **Phase 6 Addition**: ~$0.001/month for duplicate detection (essentially free)
- **Phase 7 Addition**: ~$0.50/month for historical processed data
- **Phase 8 Addition**: ~$0.10/month for resilience features
- **Phase 9 Addition**: ~$6.00/month for comprehensive monitoring
- **Total Value**: Enterprise-grade system with complete observability
- **ROI**: 1,300%+ when factoring time saved on manual monitoring

## 🔧 Development Environment
- **Languages**: Node.js/TypeScript
- **Infrastructure**: AWS CDK
- **CI/CD**: GitHub Actions
- **Testing**: Vitest
- **Monitoring**: CloudWatch

## 📋 Project Specifications
1. **Volume**: 14 emails per day (one per property)
2. **Processing**: All files combined into single output file, separated by property
3. **File Size**: 100-200 KB per incoming file
4. **Mapping File**: Will be provided when ready for implementation
5. **Whitelist/Error Handling**: To be defined during implementation phases
6. **Output**: Single consolidated CSV with property-based sections

## 📋 Additional Questions

### Basic Processing
1. Do you need any reporting/dashboard capabilities?
2. Should the output file include timestamps or processing metadata?
3. How should properties be identified in the final output (property name, ID, etc.)?

### Day-to-Day Comparison (Phase 6)
4. What types of changes are most important to track (revenue, transaction counts, new accounts)?
5. Should comparison reports be sent as separate emails or included in daily reports?
6. How should missing previous day data be handled in reports?
7. What threshold changes should trigger special alerts or notifications?

## 🌿 Branch Strategy & Implementation Order

### Current Status (June 2026)
- **Visual Matrix / PDF pipeline**: Phases 3–6, 8 (partial), 10 complete; production in use for all existing properties.
- **IHG / Opera pipeline (Phase 12)**: Complete and live in production for `holiday-inn-express-clover-lane`.
- **Dependencies**: All packages updated to latest (except `pdf-parse` — v2 migration blocked, see Phase 13).
- **Phase 14 (Choice Hotels pipeline)**: Implementation complete on `feature/choice-hotels-pipeline`. Awaiting SSM configuration in dev/prod and mapping file upload before deployment.
- **Phase 16 (HotelKey pipeline)**: In progress on `feature/hotelkey-pipeline`. Design complete (see Phase 16 above); implementation starting with `holiday-inn-express-clover-lane` as the first property migrating off Opera/IHG. Intended as the eventual universal PMS pipeline for the whole portfolio.

### Phase-Based Branch Strategy
1. **`feat/file-processing-engine`** ← **MERGED / PRODUCTION BASE ✅**
   - ✅ Core file processing logic (PDF, CSV, TXT, Excel parsers)
   - ✅ Excel mapping integration with transformation engine
   - ✅ Multi-format support with parser factory
   - ✅ End-to-end integration: Discovery → Parsing → Transformation → Reports
   - ✅ Comprehensive test coverage (373+ tests, 85%+ coverage)
   - ✅ JE and StatJE file generation with correct NetSuite format
   - ✅ All 11 properties configured and tested with real data
   - ✅ Content-based duplicate detection
   - ✅ Unique file identifiers to prevent S3 overwrites

2. **`feat/email-delivery`** ← **COMPLETED ✅**
   - SES email sending configuration
   - Email template system with consolidated reports
   - Attachment handling for outbound emails
   - Delivery confirmation and error handling
   - Enhanced email body with property breakdown

3. **`feat/duplicate-detection`** ← **COMPLETED ✅** (merged to main)
   - Property + business date duplicate checking
   - O(1) S3 HeadObject lookups (scales infinitely)
   - Override email configuration in Parameter Store
   - Skip duplicates unless from override sender

4. **`feature/ihg-opera-pipeline`** ← **COMPLETED ✅** (merged to main, v0.9.0)
   - Opera trial balance + stat parsers
   - Opera XLSX mapping loader with dual-mapping support
   - FileProcessor routing for Opera vs Visual Matrix
   - ADR / Occupancy / RevPAR stat calculations
   - Visa/MC/Discover combined JE line
   - CI/CD deployment guard improvements

5. **`feat/day-to-day-comparison`** ← **FUTURE BRANCH**
   - Historical data storage and retrieval
   - Day-to-day comparison algorithms
   - Enhanced report format with delta sections
   - Net change calculation logic
   - Weekly summary reports (enable disabled EventBridge rule)

6. **`feat/comprehensive-monitoring`** ← **FUTURE BRANCH**
   - CloudWatch dashboards and metrics
   - Real-time alerting system
   - Business metrics tracking
   - X-Ray distributed tracing

7. **NetSuite Direct Import (Phase 15)** ← **4 SEQUENTIAL BRANCHES, split by external-dependency**
   - `feature/netsuite-client-scaffolding` — no external dependency, proceed now
   - `feature/netsuite-pipeline-integration` — no external dependency, proceed now
   - `feature/netsuite-sandbox-verification` — **blocked** on hotels providing sandbox access
   - `feature/netsuite-production-rollout` — depends on sandbox verification branch

8. **`feature/hotelkey-pipeline`** ← **IN PROGRESS** (Phase 16)
   - New HotelKey mapping loader (per-property S3 subfolders), section-aware CSV parser, transformation
   - First property: `holiday-inn-express-clover-lane` (migrating off Opera/IHG)
   - Designed as a generic, portfolio-wide pipeline — more properties will follow

### Implementation Considerations
- **DLQ (Phase 7)**: Critical for production reliability, low cost impact
- **Monitoring (Phase 8)**: High business value, ~$6/month cost increase
- **Each phase in dedicated branch**: Allows focused development and testing
- **Incremental deployment**: Can enable features progressively based on business needs

## 🚀 Next Steps
1. **✅ COMPLETED**: Phases 3, 4, and 10 - File processing, output generation, and testing
2. **✅ COMPLETED**: End-to-end testing with real data from all 11 properties
3. **✅ COMPLETED**: JE and StatJE file generation with correct NetSuite format
4. **✅ COMPLETED**: Phase 5 - Email Delivery with enhanced property breakdown
5. **✅ COMPLETED**: Phase 6 - Duplicate Detection & Reprocessing Override
6. **✅ COMPLETED**: Phase 12 - IHG / Opera pipeline live in production
7. **✅ COMPLETED**: Dependency updates — all packages to latest; audit threshold raised to `high`
8. **⏸ BLOCKED**: `pdf-parse` v2 migration — needs dedicated investigation (see Phase 13)
9. **✅ COMPLETE — pending prod deploy**: Phase 14 - Choice Hotels pipeline (3 properties)
   - Implemented, tested, and verified in dev with hotel sign-off on PR #194
   - Remaining: PR review/merge, production SSM + mapping upload, manual prod deploy trigger
10. **IN PROGRESS**: Phase 15 - NetSuite Direct Import (see Phase 15 above) — scaffolding/pipeline-integration branches can proceed now; sandbox-verification branch blocked on hotels' NetSuite admin
11. **IN PROGRESS**: Phase 16 - HotelKey Pipeline (see Phase 16 above) — new portfolio-wide PMS migration, starting with `holiday-inn-express-clover-lane`
12. **NEXT**: Phase 7 - Day-to-Day Comparison Engine
    - Historical data storage and retrieval system
    - Delta calculation algorithms for day-over-day changes
    - Enhanced reporting with change summaries

---

*This plan will be updated as requirements evolve and implementation progresses.*
