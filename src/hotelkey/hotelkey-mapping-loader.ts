/**
 * @fileoverview HotelKey Mapping Loader
 *
 * Loads and parses the HotelKey → NetSuite GL mapping workbook from S3.
 *
 * IMPORTANT — per-property S3 layout, unlike Opera:
 * Opera's loader (`opera-mapping-loader.ts`) grabs "the newest .xlsx file
 * anywhere under `opera/`", which only works because there's exactly one
 * Opera property today. HotelKey is expected to become the PMS for the
 * entire portfolio over time, so each property gets its own mapping
 * workbook under its own subfolder: `hotelkey/{property-slug}/*.xlsx`.
 * This loader always resolves the newest file *within that one property's
 * subfolder*, so one property's mapping upload can never be mistaken for
 * another's.
 *
 * Sheet: the workbook's FIRST worksheet, regardless of its name. The
 * sample mapping workbook's sheet happens to be named "Opera" (the hotel
 * reused an old template file) — this is coincidental, not a real link to
 * the Opera pipeline, and the column layout is entirely different from
 * opera-mapping-loader.ts's 16-column format. Looking up by position rather
 * than by name is deliberately more robust if the hotel ever renames the
 * sheet.
 *
 * Column layout (1-based):
 *   [1] Report Type  [2] Account  [3] Descr  [4] Column  [5] Multiplier
 *   [6] Subsidiary  [7] Location  [8] Sub Name  [9] Glacct Code  [10] Glacct Name
 */

import ExcelJS from "exceljs";
import { Readable } from "stream";
import {
  S3Client,
  ListObjectsV2Command,
  GetObjectCommand,
} from "@aws-sdk/client-s3";
import { createCorrelatedLogger } from "../utils/logger";
import { retryS3Operation } from "../utils/retry";

/** Glacct Code value indicating the Account has no NetSuite mapping */
export const HOTELKEY_NOT_MAPPED = "Not Mapped";

/** Returns the S3 prefix for a given property's HotelKey mapping files. */
export function hotelKeyMappingPrefix(propertySlug: string): string {
  return `hotelkey/${propertySlug}/`;
}

/**
 * A single row from a HotelKey mapping workbook.
 */
export interface HotelKeyMappingEntry {
  /** "Accounting" → JE, "Statistical" → StatJE */
  reportType: "Accounting" | "Statistical";
  /**
   * Match key: a Charge Type Code (e.g. "1000", "RR") for charge-type rows,
   * or a literal name (e.g. "VISA", "Advance Deposit", "ADR With Down Rooms")
   * for tax/payment/ledger/stat rows. See hotelkey-report-parser.ts for how
   * this is resolved against the parsed report (section-aware, not a flat
   * whole-file name search).
   */
  account: string;
  /** HotelKey's own description (documentation only, not used for matching) */
  description: string;
  /**
   * Which value column to pull from the report for this Account (e.g.
   * "Net Today", "Net Change", "Actual Today") — this is what tells the
   * report resolver which section-group to search.
   */
  column: string;
  /** Amount multiplier (1 or -1). */
  multiplier: number;
  /** NetSuite Subsidiary Internal ID */
  subsidiary: string;
  /** NetSuite Location Internal ID */
  location: string;
  /** Property display name as it appears in the mapping workbook */
  subName: string;
  /**
   * Full NetSuite GL account string: "<account>-<internalId>" (e.g. "40110-634").
   * Value is HOTELKEY_NOT_MAPPED when the Account has no NetSuite mapping.
   */
  glAcctCode: string;
  /** Human-readable account name */
  glAcctName: string;
}

/**
 * Keyed by Account for O(1) lookup. Each key maps to an array because a
 * single Account may legitimately appear in multiple rows (dual mapping,
 * same convention as Opera/Choice), though no sample seen so far uses this.
 */
export type HotelKeyMapping = Map<string, HotelKeyMappingEntry[]>;

/**
 * Download and parse the most-recent HotelKey mapping XLSX for one property
 * from S3.
 *
 * @param s3Client - Authenticated S3 client
 * @param mappingBucket - Name of the mapping-files S3 bucket
 * @param propertySlug - Property identifier (matches email-mapping slug)
 * @param correlationId - Correlation ID for logging
 * @returns Parsed HotelKey mapping, or null if no file found or parsing fails
 */
export async function loadHotelKeyMapping(
  s3Client: S3Client,
  mappingBucket: string,
  propertySlug: string,
  correlationId: string,
): Promise<HotelKeyMapping | null> {
  const logger = createCorrelatedLogger(correlationId, {
    operation: "load_hotelkey_mapping",
    propertySlug,
  });

  const prefix = hotelKeyMappingPrefix(propertySlug);

  try {
    const listResult = await retryS3Operation(
      () =>
        s3Client.send(
          new ListObjectsV2Command({
            Bucket: mappingBucket,
            Prefix: prefix,
          }),
        ),
      correlationId,
      "list_hotelkey_mapping_files",
      { maxRetries: 3, baseDelay: 1000 },
    );

    const mappingFiles = (listResult.Contents || [])
      .filter((obj) => obj.Key?.toLowerCase().endsWith(".xlsx"))
      .sort(
        (a, b) =>
          (b.LastModified?.getTime() || 0) - (a.LastModified?.getTime() || 0),
      );

    if (mappingFiles.length === 0) {
      logger.warn("No HotelKey mapping XLSX found in S3", {
        bucket: mappingBucket,
        prefix,
      });
      return null;
    }

    const mappingKey = mappingFiles[0].Key!;
    logger.info("Loading HotelKey mapping file", {
      key: mappingKey,
      size: mappingFiles[0].Size,
    });

    const response = await retryS3Operation(
      () =>
        s3Client.send(
          new GetObjectCommand({ Bucket: mappingBucket, Key: mappingKey }),
        ),
      correlationId,
      "download_hotelkey_mapping",
      { maxRetries: 3, baseDelay: 1000 },
    );

    if (!response.Body) {
      throw new Error(`No content for HotelKey mapping file: ${mappingKey}`);
    }

    const bytes = await response.Body.transformToByteArray();
    const buffer = Buffer.from(bytes);

    const mapping = await parseHotelKeyMappingWorkbook(buffer);

    const totalEntries = Array.from(mapping.values()).reduce(
      (sum, arr) => sum + arr.length,
      0,
    );
    logger.info("HotelKey mapping loaded successfully", {
      key: mappingKey,
      propertySlug,
      uniqueKeys: mapping.size,
      totalEntries,
    });

    return mapping;
  } catch (error) {
    logger.error("Failed to load HotelKey mapping", error as Error, {
      propertySlug,
    });
    return null;
  }
}

/**
 * Parse a HotelKey mapping XLSX buffer into a HotelKeyMapping map.
 * Exposed separately so it can be called in tests without S3.
 */
export async function parseHotelKeyMappingWorkbook(
  buffer: Buffer,
): Promise<HotelKeyMapping> {
  const workbook = new ExcelJS.Workbook();
  const stream = Readable.from(buffer);
  await workbook.xlsx.read(stream);

  // Use the first worksheet by position, not by name — see module doc comment.
  const worksheet = workbook.worksheets[0];
  if (!worksheet) {
    throw new Error("HotelKey mapping workbook has no worksheets");
  }

  const mapping: HotelKeyMapping = new Map();

  // Row 1 is the header; data starts at row 2.
  worksheet.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return;

    const account = String(row.getCell(2).value ?? "").trim();
    if (!account) return;

    const rawReportType = String(row.getCell(1).value ?? "").trim();
    const reportType: HotelKeyMappingEntry["reportType"] =
      rawReportType === "Statistical" ? "Statistical" : "Accounting";

    const glAcctCode = String(row.getCell(9).value ?? "").trim();

    const entry: HotelKeyMappingEntry = {
      reportType,
      account,
      description: String(row.getCell(3).value ?? "").trim(),
      column: String(row.getCell(4).value ?? "").trim(),
      multiplier: Number(row.getCell(5).value ?? 1) || 1,
      subsidiary: String(row.getCell(6).value ?? "").trim(),
      location: String(row.getCell(7).value ?? "").trim(),
      subName: String(row.getCell(8).value ?? "").trim(),
      glAcctCode: glAcctCode || HOTELKEY_NOT_MAPPED,
      glAcctName: String(row.getCell(10).value ?? "").trim(),
    };

    const existing = mapping.get(account);
    if (existing) {
      existing.push(entry);
    } else {
      mapping.set(account, [entry]);
    }
  });

  return mapping;
}
