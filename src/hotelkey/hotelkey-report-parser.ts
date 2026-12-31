/**
 * @fileoverview HotelKey Report Parser
 *
 * Parses the combined "final audit" CSV exported nightly by the HotelKey PMS.
 * Unlike Opera (two separate .txt files) or Choice (two separate .csv files),
 * HotelKey sends **one** CSV containing both JE-relevant data (charge-type
 * revenue, taxes, payment methods, ledger balances) and StatJE-relevant data
 * (room counts, Occupancy %, ADR, RevPAR) concatenated together as a series
 * of distinct sub-report "blocks", each separated by a blank line and
 * introduced by its own header row.
 *
 * CRITICAL DESIGN NOTE — section-aware parsing is required:
 * Several blocks reuse generic header text (e.g. "Type", "PAYMENT METHOD:")
 * across semantically unrelated sections. Confirmed real name collisions in
 * a real sample file:
 *   - "In House", "Advance Deposit", "Direct Bill" each appear both in the
 *     Ledger Balances block (column "Net Change") and in an unrelated
 *     cash-drawer-reconciliation block (no "Net Change" column at all) with
 *     different numbers under the same name.
 *   - "BAD DEBT WRITE OFF" appears both as a charge-type-code row (code 7600)
 *     and as a payment-method name (no separate code column).
 * A flat whole-file name search would silently return the wrong number on
 * a day when both blocks happen to be non-zero. This parser instead:
 *   1. Splits the file into blocks on blank lines.
 *   2. Classifies each block as "code-keyed" (its header's 2nd column is
 *      literally "Charge Type Code") or "name-keyed" (keyed by the first
 *      column, whatever it's labelled — "Tax Type", "PAYMENT METHOD:",
 *      "Type", "Ledger Name", "Name", etc).
 *   3. Merges all code-keyed blocks into one `chargeTypesByCode` map (safe —
 *      charge codes never collide with each other across blocks).
 *   4. Keeps name-keyed blocks as a separate, ordered list, each retaining
 *      its own header's column set. A (name, column) lookup searches this
 *      list in file order for the first block whose header actually contains
 *      that column AND whose rows contain that name — resolving the Ledger
 *      vs. cash-recon collision correctly, since only the Ledger block has a
 *      "Net Change" column.
 *
 * This mirrors (but does not share code with) Choice's quote-aware CSV row
 * splitter, since HotelKey quotes thousands-separator fields the same way
 * (e.g. `"2,571.06"`) — each pipeline keeps its own splitter by existing
 * project convention (see opera-trial-balance-parser.ts / opera-stat-parser.ts
 * each having their own, despite both being naive-split variants).
 */

/** A single name-keyed block (e.g. Tax Type, Payment Method, Ledger Name, Type). */
export interface HotelKeyNamedSection {
  /** Exact header row columns, in file order (first column is the "name" label). */
  columns: string[];
  /** Keyed by the row's first-column value (trimmed). */
  rowsByName: Map<string, Record<string, number>>;
}

/** Fully parsed HotelKey "final audit" report. */
export interface HotelKeyReportData {
  /** Keyed by Charge Type Code, merged across every code-keyed block in the file. */
  chargeTypesByCode: Map<string, Record<string, number>>;
  /** Every name-keyed block, in file order. */
  namedSections: HotelKeyNamedSection[];
}

/** Header signature that marks a block as code-keyed rather than name-keyed. */
const CHARGE_TYPE_CODE_HEADER_COL = "Charge Type Code";

/**
 * Parse the raw text content of a HotelKey "...-final-audit.csv" file into
 * the block-aware structure described above.
 *
 * @param rawContent - UTF-8 text content of the file
 * @returns Parsed HotelKey report data
 */
export function parseHotelKeyReport(rawContent: string): HotelKeyReportData {
  const lines = rawContent.split(/\r?\n/);

  const chargeTypesByCode = new Map<string, Record<string, number>>();
  const namedSections: HotelKeyNamedSection[] = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    // Skip blank lines between blocks
    if (line.trim().length === 0) {
      i++;
      continue;
    }

    // This line starts a new block: treat it as the header row
    const headerCols = parseHotelKeyCsvRow(line).map((c) => c.trim());
    i++;

    const isCodeKeyed = headerCols[1] === CHARGE_TYPE_CODE_HEADER_COL;
    const section: HotelKeyNamedSection = {
      columns: headerCols,
      rowsByName: new Map(),
    };

    // Consume data rows until the next blank line or end of file
    while (i < lines.length && lines[i].trim().length > 0) {
      const row = parseHotelKeyCsvRow(lines[i]);
      i++;

      const key = (row[0] ?? "").trim();
      if (!key || key === "Totals") continue; // skip grand-total rows

      const record: Record<string, number> = {};
      // Code-keyed blocks: column 0 = name, column 1 = code, columns 2+ = values.
      // Name-keyed blocks: column 0 = name, columns 1+ = values.
      const valueStartIndex = isCodeKeyed ? 2 : 1;
      for (let c = valueStartIndex; c < headerCols.length; c++) {
        const colName = headerCols[c];
        if (!colName || colName in record) continue; // keep first occurrence
        // (header has a duplicate "Variance" column; never used, but keep first either way)
        record[colName] = parseHotelKeyAmount(row[c] ?? "");
      }

      if (isCodeKeyed) {
        const code = (row[1] ?? "").trim();
        if (code) chargeTypesByCode.set(code, record);
      } else {
        section.rowsByName.set(key, record);
      }
    }

    if (!isCodeKeyed) namedSections.push(section);
  }

  return { chargeTypesByCode, namedSections };
}

/**
 * Resolve a mapping entry's (Account, Column) pair against a parsed report.
 *
 * Charge-type codes are checked first (merged map, never ambiguous). If no
 * match is found there, every name-keyed block is searched in file order for
 * the first one whose header contains `column` AND whose rows contain
 * `account` — this is what correctly disambiguates names that appear in more
 * than one block (see module doc comment).
 *
 * @returns The resolved numeric value, or undefined if nothing matched
 */
export function resolveHotelKeyValue(
  report: HotelKeyReportData,
  account: string,
  column: string,
): number | undefined {
  const codeRecord = report.chargeTypesByCode.get(account);
  if (codeRecord && column in codeRecord) {
    return codeRecord[column];
  }

  for (const section of report.namedSections) {
    if (!section.columns.includes(column)) continue;
    const record = section.rowsByName.get(account);
    if (record && column in record) return record[column];
  }

  return undefined;
}

/**
 * Parse a numeric amount formatted like `"2,571.06"`, `-22.41`, or `0.00`.
 * Commas are stripped before parsing. No parenthesised-negative handling —
 * unlike Choice, no evidence of that format has been seen in HotelKey
 * exports; revisit if a future file uses it.
 */
export function parseHotelKeyAmount(raw: string): number {
  const trimmed = raw.trim();
  if (!trimmed) return 0;
  return parseFloat(trimmed.replace(/,/g, "")) || 0;
}

/**
 * Minimal CSV row parser that handles double-quoted fields containing commas
 * and escaped quotes (e.g. `"2,571.06"`). HotelKey quotes every field that
 * contains a comma. Deliberately a local copy rather than importing Choice's
 * equivalent — each pipeline module keeps its own splitter by existing
 * project convention (see Opera's two independent naive splitters).
 */
export function parseHotelKeyCsvRow(line: string): string[] {
  const result: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];

    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      result.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  result.push(current);
  return result;
}

// ─── Business date handling ──────────────────────────────────────────────────

const MONTH_ABBREVIATIONS: Record<string, number> = {
  jan: 0,
  feb: 1,
  mar: 2,
  apr: 3,
  may: 4,
  jun: 5,
  jul: 6,
  aug: 7,
  sep: 8,
  oct: 9,
  nov: 10,
  dec: 11,
};

/**
 * Extract the business date from a HotelKey filename.
 *
 * HotelKey filenames embed the *generation* date, which is always one day
 * AFTER the actual business date (confirmed by the hotel: "Nov 10, 2026-...
 * -final-audit.csv is the data from 11/9/26"). The filename may be either
 * the raw form sent by HotelKey (`"Nov 10, 2026-HSAOR-...-final-audit.csv"`)
 * or the sanitized form after email-processor's sanitizeFilename() replaces
 * spaces/commas with single underscores (`"Nov_10_2026-HSAOR-...-final-audit.csv"`).
 *
 * @param filenameOrKey - Filename or full S3 key
 * @returns Business date in YYYY-MM-DD format, or null if the filename
 *   doesn't match the expected leading-date convention
 */
export function parseHotelKeyBusinessDate(
  filenameOrKey: string,
): string | null {
  const name = filenameOrKey.split("/").pop() ?? filenameOrKey;
  const match = name.match(/^([A-Za-z]+)[\s_]+(\d{1,2}),?[\s_]*(\d{4})-/);
  if (!match) return null;

  const monthKey = match[1].slice(0, 3).toLowerCase();
  const month = MONTH_ABBREVIATIONS[monthKey];
  if (month === undefined) return null;

  const day = parseInt(match[2], 10);
  const year = parseInt(match[3], 10);

  // Generation date, local to UTC midnight — then step back one day to get
  // the actual business date.
  const generationDate = new Date(Date.UTC(year, month, day));
  if (Number.isNaN(generationDate.getTime())) return null;

  generationDate.setUTCDate(generationDate.getUTCDate() - 1);
  return generationDate.toISOString().split("T")[0];
}
