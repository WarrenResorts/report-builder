/**
 * @fileoverview HotelKey Transformation
 *
 * Converts a parsed HotelKey report + mapping into the TransformedJERecord /
 * TransformedStatJERecord shapes consumed by the existing
 * JournalEntryGenerator and StatisticalEntryGenerator.
 *
 * Unlike Opera (which computes ADR/Occupancy/RevPAR in code from
 * `roomsAvailable` + a hardcoded room-revenue TRX_CODE set), HotelKey's
 * mapping's `Statistical` rows read pre-computed Occupancy %/ADR/RevPAR/
 * Available-Rooms values straight from the report — closer to how Choice
 * does it. No hardcoded statistical-account math is needed here.
 *
 * Each mapping row produces its own record, with one exception: the VISA,
 * MASTER and DISCOVER payment rows are combined into a single
 * "Visa/MC/Discover" line (same convention as Opera, Choice and Visual
 * Matrix) so the hotel's auto-matching tool can match the bank deposit.
 * HotelKey's mapping has no "Xref Key"-style column, so the three accounts
 * are identified by name. Combining only happens when 2+ of them are present
 * and they map to the same GL account; otherwise each keeps its own line.
 * AMEX settles separately and is never combined. The downstream
 * JournalEntryGenerator supports multiple JE lines against the same account,
 * so every other mapping row is emitted as its own record.
 *
 * JE rows with a zero mapped amount are skipped (no value to post).
 * StatJE rows are always emitted even when zero — a day with 0 occupancy is
 * still meaningful data, mirroring Opera/Choice's StatJE conventions.
 */

import {
  HotelKeyReportData,
  resolveHotelKeyValue,
} from "./hotelkey-report-parser";
import {
  HotelKeyMapping,
  HotelKeyMappingEntry,
  HOTELKEY_NOT_MAPPED,
} from "./hotelkey-mapping-loader";
import { TransformedJERecord } from "../output/journal-entry-generator";
import { TransformedStatJERecord } from "../output/statistical-entry-generator";
import { createCorrelatedLogger } from "../utils/logger";

/**
 * Payment accounts combined into a single "Visa/MC/Discover" JE line, mirroring
 * Opera, Choice and Visual Matrix: these settle together on the bank
 * statement, so combining them lets the hotel's accounting system auto-match
 * the deposit. AMEX is intentionally excluded — it settles separately.
 */
const COMBINED_CARD_ACCOUNTS = new Set(["VISA", "MASTER", "DISCOVER"]);
const COMBINED_CARD_LABEL = "Visa/MC/Discover";
const COMBINED_CARD_SOURCE_CODE = "VISA+MASTER+DISCOVER";

/**
 * Build JE records from a parsed HotelKey report + mapping.
 *
 * @param report - Parsed HotelKey "final audit" CSV
 * @param mapping - HotelKey mapping for this property
 * @param correlationId - Correlation ID for logging
 * @returns Array of TransformedJERecord ready for JournalEntryGenerator
 */
export function transformHotelKeyReportToJERecords(
  report: HotelKeyReportData,
  mapping: HotelKeyMapping,
  correlationId: string,
): TransformedJERecord[] {
  const logger = createCorrelatedLogger(correlationId, {
    operation: "transform_hotelkey_je",
  });
  const records: TransformedJERecord[] = [];

  // Visa/MasterCard/Discover rows are collected separately so they can be
  // combined into a single line (see COMBINED_CARD_ACCOUNTS). `cardInsertIndex`
  // remembers where the first card row would have appeared so the combined
  // (or fallback individual) rows keep their position in the output.
  const cardRows: Array<{
    entry: HotelKeyMappingEntry;
    rawValue: number;
    mappedAmount: number;
  }> = [];
  let cardInsertIndex = -1;

  for (const entries of mapping.values()) {
    for (const entry of entries) {
      if (entry.reportType !== "Accounting") continue;
      if (entry.glAcctCode === HOTELKEY_NOT_MAPPED) continue;

      const rawValue = resolveHotelKeyValue(
        report,
        entry.account,
        entry.column,
      );

      if (rawValue === undefined) {
        logger.warn("No report value found for HotelKey JE mapping row", {
          account: entry.account,
          column: entry.column,
        });
        continue;
      }

      const mappedAmount = rawValue * entry.multiplier;

      if (COMBINED_CARD_ACCOUNTS.has(entry.account.trim().toUpperCase())) {
        if (cardInsertIndex === -1) cardInsertIndex = records.length;
        cardRows.push({ entry, rawValue, mappedAmount });
        continue;
      }

      if (mappedAmount === 0) continue;

      records.push(buildJERecord(entry, rawValue, mappedAmount));
    }
  }

  if (cardRows.length > 0) {
    records.splice(cardInsertIndex, 0, ...buildCardRecords(cardRows, logger));
  }

  return records;
}

/**
 * Build the JE record(s) for the Visa/MasterCard/Discover rows.
 *
 * Combines them into one `Visa/MC/Discover` line when 2+ of the card rows are
 * present in the report and all resolve to the same GL account. Otherwise each
 * non-zero card row falls back to its own line (the pre-combining behavior),
 * so amounts can never be silently merged into the wrong account.
 */
function buildCardRecords(
  cardRows: Array<{
    entry: HotelKeyMappingEntry;
    rawValue: number;
    mappedAmount: number;
  }>,
  logger: ReturnType<typeof createCorrelatedLogger>,
): TransformedJERecord[] {
  const glAccounts = new Set(cardRows.map((row) => row.entry.glAcctCode));
  const shouldCombine = cardRows.length >= 2 && glAccounts.size === 1;

  if (!shouldCombine) {
    if (cardRows.length >= 2) {
      logger.warn(
        "Visa/MasterCard/Discover map to different GL accounts - not combining",
        { glAccounts: [...glAccounts] },
      );
    }
    return cardRows
      .filter((row) => row.mappedAmount !== 0)
      .map((row) => buildJERecord(row.entry, row.rawValue, row.mappedAmount));
  }

  const combinedAmount = cardRows.reduce(
    (sum, row) => sum + row.mappedAmount,
    0,
  );
  // Guard against floating-point residue (e.g. 0.30000000000000004).
  if (Math.abs(combinedAmount) < 0.005) return [];

  const first = cardRows[0].entry;
  return [
    {
      sourceCode: COMBINED_CARD_SOURCE_CODE,
      sourceDescription: COMBINED_CARD_LABEL,
      sourceAmount: combinedAmount,
      targetCode: first.glAcctCode,
      targetDescription: first.glAcctName,
      mappedAmount: combinedAmount,
      paymentMethod: COMBINED_CARD_LABEL,
    },
  ];
}

function buildJERecord(
  entry: HotelKeyMappingEntry,
  rawValue: number,
  mappedAmount: number,
): TransformedJERecord {
  return {
    sourceCode: entry.account,
    sourceDescription: entry.description || entry.glAcctName,
    sourceAmount: rawValue,
    targetCode: entry.glAcctCode,
    targetDescription: entry.glAcctName,
    mappedAmount,
  };
}

/**
 * Build StatJE records from a parsed HotelKey report + mapping.
 *
 * @param report - Parsed HotelKey "final audit" CSV
 * @param mapping - HotelKey mapping for this property
 * @param correlationId - Correlation ID for logging
 * @returns Array of TransformedStatJERecord ready for StatisticalEntryGenerator
 */
export function transformHotelKeyReportToStatJERecords(
  report: HotelKeyReportData,
  mapping: HotelKeyMapping,
  correlationId: string,
): TransformedStatJERecord[] {
  const logger = createCorrelatedLogger(correlationId, {
    operation: "transform_hotelkey_statje",
  });
  const records: TransformedStatJERecord[] = [];

  for (const entries of mapping.values()) {
    for (const entry of entries) {
      if (entry.reportType !== "Statistical") continue;
      if (entry.glAcctCode === HOTELKEY_NOT_MAPPED) continue;

      const rawValue = resolveHotelKeyValue(
        report,
        entry.account,
        entry.column,
      );

      if (rawValue === undefined) {
        logger.warn("No report value found for HotelKey StatJE mapping row", {
          account: entry.account,
          column: entry.column,
        });
        continue;
      }

      const mappedAmount = rawValue * entry.multiplier;

      records.push({
        sourceCode: entry.account,
        sourceDescription: entry.description || entry.glAcctName,
        sourceAmount: rawValue,
        targetCode: entry.glAcctCode,
        targetDescription: entry.glAcctName,
        mappedAmount,
      });
    }
  }

  return records;
}
