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
 * Each mapping row produces its own record (no automatic combining of rows
 * that share a GL account, e.g. VISA/MASTER/DISCOVER/AMEX all currently
 * target the same cash-in-bank account in the sample mapping). Unlike
 * Opera's Visa/MC/Discover combining, the HotelKey mapping has no "Xref Key"
 * -style column indicating which rows should be grouped, so combining would
 * have to be guessed. The downstream JournalEntryGenerator already supports
 * multiple JE lines against the same account (this is how NetSuite JE
 * imports normally work), so emitting one record per mapping row is correct
 * as-is. Revisit only if the hotel's mapping feedback asks for combining.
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
  HOTELKEY_NOT_MAPPED,
} from "./hotelkey-mapping-loader";
import { TransformedJERecord } from "../output/journal-entry-generator";
import { TransformedStatJERecord } from "../output/statistical-entry-generator";
import { createCorrelatedLogger } from "../utils/logger";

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
      if (mappedAmount === 0) continue;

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
