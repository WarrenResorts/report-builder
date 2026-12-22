/**
 * File Processor Lambda Function
 *
 * Processes accumulated files from S3 on a scheduled basis, transforming them
 * using mapping rules and generating consolidated reports.
 *
 * Key responsibilities:
 * - Query S3 for files from the last 24 hours
 * - Organize files by property and date
 * - Process and transform file data using mapping rules
 * - Generate consolidated CSV reports
 * - Store processed results in S3
 *
 * Enhanced with property name extraction from PDF content for accurate mapping.
 */

import {
  S3Client,
  ListObjectsV2Command,
  GetObjectCommand,
  PutObjectCommand,
  HeadObjectCommand,
} from "@aws-sdk/client-s3";
import { EventBridgeEvent, Context } from "aws-lambda";
import { createCorrelatedLogger } from "../utils/logger";
import { generateCorrelationId } from "../types/errors";
import { ParameterStoreConfig } from "../config/parameter-store";
import { environmentConfig } from "../config/environment";
import { retryS3Operation } from "../utils/retry";
import { ParserFactory } from "../parsers/parser-factory";
import {
  VisualMatrixParser,
  type VisualMatrixData,
  type VisualMatrixMapping,
} from "../parsers/visual-matrix-parser";
import { TransformationEngine } from "../transformation/transformation-engine";
import { JournalEntryGenerator } from "../output/journal-entry-generator";
import { StatisticalEntryGenerator } from "../output/statistical-entry-generator";
import { CreditCardProcessor } from "../processors/credit-card-processor";
import {
  DuplicateDetector,
  type ProcessedMarkerMetadata,
} from "../processors/duplicate-detector";
import {
  getPropertyConfigService,
  type PropertyConfig,
} from "../config/property-config";
import {
  ReportEmailSender,
  type ReportSummary,
  type PropertyDetail,
} from "../email/report-email-sender";
import type { SupportedFileType } from "../parsers/base/parser-types";
import type {
  RawFileData,
  FieldValue,
} from "../transformation/transformation-engine";
import {
  loadOperaMapping,
  parseTrialBalance,
  parseStatDmySeg,
  transformTrialBalanceToJERecords,
  transformStatDmySegToStatJERecords,
  type OperaMapping,
} from "../opera";
import {
  loadChoiceMapping,
  parseJournalSummary,
  parseHotelStats,
  transformJournalSummaryToJERecords,
  transformHotelStatsToStatJERecords,
  type ChoiceMapping,
} from "../choice";
import {
  loadHotelKeyMapping,
  parseHotelKeyReport,
  parseHotelKeyBusinessDate,
  transformHotelKeyReportToJERecords,
  transformHotelKeyReportToStatJERecords,
  type HotelKeyMapping,
} from "../hotelkey";

/**
 * Interface for the file processing event
 */
export interface FileProcessingEvent {
  processingType: "daily-batch" | "weekly-report";
  environment: string;
  timestamp: string;
  scheduleExpression: string;
  /**
   * Optional target date for reprocessing a specific day (YYYY-MM-DD format).
   * If provided, processes files from that date's folder instead of last 24 hours.
   * Useful for reprocessing after bug fixes or handling missed days.
   */
  targetDate?: string;
  /**
   * Optional flag to resend email for existing reports without reprocessing files.
   * Requires targetDate to be set. Looks for existing reports in S3 and sends them.
   * Useful when email delivery failed but reports were generated successfully.
   */
  resendEmail?: boolean;
  /**
   * Optional business date for reprocessing a specific day (YYYY-MM-DD format).
   * Unlike targetDate (which queries by folder/received date), this filters by
   * the actual business date inside the PDF files. Queries multiple folder dates
   * and filters to only include files matching the specified business date.
   * Useful for reprocessing after bug fixes.
   */
  businessDate?: string;
}

/**
 * Interface for processed file data
 */
interface ProcessedFileData {
  fileKey: string;
  originalContent: string;
  transformedData: unknown[];
  errors: string[];
  propertyId: string;
  processingTime: number;
}

/**
 * Interface for consolidated report data
 */
interface ConsolidatedReport {
  propertyId: string;
  propertyName?: string; // Extracted from PDF
  reportDate: string;
  totalFiles: number;
  totalRecords: number;
  data: unknown[];
  summary: {
    processingTime: number;
    errors: string[];
    successfulFiles: number;
    failedFiles: number;
  };
}

/**
 * A property+date combination that was skipped because it was already processed
 */
export interface SkippedDuplicate {
  propertyName: string;
  businessDate: string;
  fileKey: string;
  reason: "already_processed";
}

/**
 * An Opera property that is missing one of its required paired files.
 * Surfaced as a red notice in the outbound email.
 */
export interface MissingOperaFile {
  propertyName: string;
  /** S3 folder date (YYYY-MM-DD) used as proxy when business date is unavailable */
  folderDate: string;
  /** Which file type was not received */
  missingFileType: "trial_balance" | "stat_dmy_seg";
}

/**
 * A Choice Hotels property that is missing one of its required paired files.
 * Surfaced as a notice in the outbound email.
 */
export interface MissingChoiceFile {
  propertyName: string;
  /** S3 folder date (YYYY-MM-DD) used as proxy when business date is unavailable */
  folderDate: string;
  /** Which file type was not received */
  missingFileType: "hotel-statistics" | "journal-summary";
}

/**
 * Interface for the file processing result
 */
interface FileProcessingResult {
  statusCode: number;
  message: string;
  processedFiles: number;
  timestamp: string;
  summary: {
    filesFound: number;
    propertiesProcessed: string[];
    processingTimeMs: number;
    reportsGenerated: number;
    skippedDuplicates: SkippedDuplicate[];
    missingOperaFiles: MissingOperaFile[];
    missingChoiceFiles: MissingChoiceFile[];
  };
}

/**
 * Interface for S3 file metadata
 */
interface S3FileInfo {
  key: string;
  lastModified: Date;
  size: number;
  propertyId: string;
  date: string;
  filename: string;
}

/**
 * Interface for organized files by property and date
 */
interface OrganizedFiles {
  [propertyId: string]: {
    [date: string]: S3FileInfo[];
  };
}

/**
 * Interface for duplicate detection results (pre-parse, based on S3 metadata)
 */
interface DuplicateDetectionResult {
  uniqueFiles: S3FileInfo[];
  duplicatesFound: number;
  duplicatesRemoved: S3FileInfo[];
}

/**
 * Interface for parsed file identity (post-parse, based on PDF content)
 * Used for accurate duplicate detection based on actual property name and business date
 */
interface ParsedFileIdentity {
  file: ProcessedFileData;
  propertyName: string;
  businessDate: string;
  /** Key for deduplication: propertyName|businessDate */
  deduplicationKey: string;
}

/**
 * FileProcessor handles batch processing of accumulated files from S3.
 *
 * This class encapsulates the core file processing logic:
 * - Queries S3 for files from the last 24 hours
 * - Organizes files by property and date
 * - Provides foundation for file parsing and transformation
 */
export class FileProcessor {
  private s3Client: S3Client;
  private parameterStore: ParameterStoreConfig;
  private incomingBucket: string;
  private processedBucket: string;
  private mappingBucket: string;
  private parserFactory: ParserFactory;
  private transformationEngine: TransformationEngine;
  private emailSender: ReportEmailSender;
  private duplicateDetector: DuplicateDetector;

  constructor() {
    this.s3Client = new S3Client({
      region: environmentConfig.awsRegion,
    });
    this.parameterStore = new ParameterStoreConfig();

    // Get bucket names from environment variables (set by CDK)
    this.incomingBucket = process.env.INCOMING_FILES_BUCKET!;
    this.processedBucket = process.env.PROCESSED_FILES_BUCKET!;
    this.mappingBucket = process.env.MAPPING_FILES_BUCKET!;

    // Initialize Phase 3 processing components
    this.parserFactory = new ParserFactory();
    this.transformationEngine = new TransformationEngine();

    // Initialize email sender for Phase 5
    this.emailSender = new ReportEmailSender({
      processedBucket: this.processedBucket,
      region: environmentConfig.awsRegion,
    });

    // Initialize duplicate detector for Phase 6
    this.duplicateDetector = new DuplicateDetector(
      this.s3Client,
      this.processedBucket,
    );
  }

  /**
   * Process files for the given processing type and time window
   * @param processingType - Type of processing (daily-batch or weekly-report)
   * @param correlationId - Correlation ID for logging
   * @param targetDate - Optional specific date to process (YYYY-MM-DD). If not provided, processes last 24 hours.
   */
  async processFiles(
    processingType: "daily-batch" | "weekly-report",
    correlationId: string,
    targetDate?: string,
  ): Promise<FileProcessingResult> {
    const startTime = Date.now();
    const logger = createCorrelatedLogger(correlationId, {
      operation: "file_processor",
    });

    logger.info("Starting file processing", {
      processingType,
      incomingBucket: this.incomingBucket,
      targetDate: targetDate || "last-24-hours",
      operation: "process_files_start",
    });

    try {
      // Step 1: Query S3 for files (either from specific date or last 24 hours)
      const files = targetDate
        ? await this.getFilesFromTargetDate(targetDate, correlationId)
        : await this.getFilesFromLast24Hours(correlationId);

      logger.info("Files retrieved from S3", {
        fileCount: files.length,
        operation: "files_retrieved",
      });

      // Step 1.5: Detect and remove duplicates
      const deduplicationResult = await this.detectAndRemoveDuplicates(
        files,
        correlationId,
      );

      logger.info("Duplicate detection completed", {
        originalFileCount: files.length,
        uniqueFileCount: deduplicationResult.uniqueFiles.length,
        duplicatesRemoved: deduplicationResult.duplicatesFound,
        operation: "deduplication_complete",
      });

      // Step 2: Organize files by property and date (using deduplicated files)
      const organizedFiles = this.organizeFilesByPropertyAndDate(
        deduplicationResult.uniqueFiles,
      );

      const propertiesProcessed = Object.keys(organizedFiles);
      logger.info("Files organized by property", {
        propertiesCount: propertiesProcessed.length,
        properties: propertiesProcessed,
        operation: "files_organized",
      });

      // Step 2.5: Load VisualMatrix mapping early to get valid source codes
      const visualMatrixData =
        await this.loadVisualMatrixMapping(correlationId);
      const validSourceCodes = visualMatrixData
        ? new Set(
            visualMatrixData.mappings.map((m) => m.srcAcctCode.toUpperCase()),
          )
        : undefined;

      // Load Opera mapping if any Opera files are present in the batch
      const operaMapping = await this.loadOperaMappingIfNeeded(
        organizedFiles,
        correlationId,
      );

      // Load Choice mapping if any Choice Hotels files are present in the batch
      const choiceMapping = await this.loadChoiceMappingIfNeeded(
        organizedFiles,
        correlationId,
      );

      // Load HotelKey mappings (one per property — see loadHotelKeyMappingsIfNeeded
      // doc comment for why this is per-property rather than a single shared mapping)
      const hotelKeyMappings = await this.loadHotelKeyMappingsIfNeeded(
        organizedFiles,
        correlationId,
      );

      // Step 3: Process each property's files (Phase 3B)
      const processedFiles = await this.processPropertyFiles(
        organizedFiles,
        correlationId,
        validSourceCodes,
      );

      logger.info("Files processed and parsed", {
        totalFilesProcessed: processedFiles.length,
        operation: "files_processed",
      });

      // Step 4: Apply account code mappings (Phase 3C) with duplicate detection (Phase 6)
      // Routes Opera files to the Opera path, Choice files to the Choice path,
      // HotelKey files to the HotelKey path, all others to the VisualMatrix path.
      const {
        reports: transformedData,
        skippedDuplicates,
        missingOperaFiles,
        missingChoiceFiles,
      } = await this.applyAccountCodeMappings(
        processedFiles,
        organizedFiles,
        correlationId,
        visualMatrixData,
        operaMapping,
        choiceMapping,
        hotelKeyMappings,
      );

      logger.info("Data transformations applied", {
        totalRecordsTransformed: transformedData.reduce(
          (sum, p) => sum + p.totalRecords,
          0,
        ),
        skippedDuplicatesCount: skippedDuplicates.length,
        operation: "transformations_applied",
      });

      // Step 5: Generate consolidated reports (Phase 3D)
      const reportKeys = await this.generateConsolidatedReports(
        transformedData,
        correlationId,
      );

      logger.info("Consolidated reports generated", {
        reportsGenerated: reportKeys.length,
        operation: "reports_generated",
      });

      // Step 5.5: Write processed markers for duplicate detection on future runs (Phase 6)
      if (reportKeys.length >= 2) {
        const jeReportKey = reportKeys.find((r) => r.includes("_JE.csv")) || "";
        const statJEReportKey =
          reportKeys.find((r) => r.includes("_StatJE.csv")) || "";

        await this.writeProcessedMarkers(
          transformedData,
          jeReportKey,
          statJEReportKey,
          correlationId,
        );
      }

      const processingTimeMs = Date.now() - startTime;

      // Step 6: Send email with reports (Phase 5)
      if (reportKeys.length >= 2) {
        const jeReportKey = reportKeys.find((r) => r.includes("_JE.csv")) || "";
        const statJEReportKey =
          reportKeys.find((r) => r.includes("_StatJE.csv")) || "";

        if (jeReportKey && statJEReportKey) {
          // Calculate record counts from transformed data
          const totalJERecords = transformedData.reduce((sum, report) => {
            const financialRecords = (report.data || []).filter((record) => {
              const code =
                (record as { targetCode?: string }).targetCode ||
                (record as { sourceCode?: string }).sourceCode ||
                "";
              return !code.startsWith("90"); // Exclude statistical records
            });
            return sum + financialRecords.length;
          }, 0);

          const totalStatJERecords = transformedData.reduce((sum, report) => {
            const statRecords = (report.data || []).filter((record) => {
              const code =
                (record as { targetCode?: string }).targetCode ||
                (record as { sourceCode?: string }).sourceCode ||
                "";
              return code.startsWith("90"); // Only statistical records
            });
            return sum + statRecords.length;
          }, 0);

          // Build property details from transformed data
          const propertyDetails = this.buildPropertyDetails(
            transformedData as Array<{
              propertyId: string;
              propertyName: string;
              reportDate: string;
              data?: Array<{ targetCode?: string; sourceCode?: string }>;
            }>,
          );

          // Get unique dates and calculate date range
          const reportDates = transformedData.map((r) => r.reportDate);
          const uniqueDates = [...new Set(reportDates)].sort();
          const reportDate =
            uniqueDates[uniqueDates.length - 1] ||
            new Date().toISOString().split("T")[0];
          const dateRange = this.calculateDateRange(reportDates);

          // Get unique property names
          const uniquePropertyNames = [
            ...new Set(
              transformedData.map(
                (report) => report.propertyName || report.propertyId,
              ),
            ),
          ].sort();

          // Collect any errors from processing
          const processingErrors = transformedData
            .flatMap((report) => report.summary?.errors || [])
            .filter(Boolean);

          const emailSummary: ReportSummary = {
            reportDate,
            dateRange,
            totalProperties: uniquePropertyNames.length,
            propertyNames: uniquePropertyNames,
            totalFiles: files.length,
            totalJERecords,
            totalStatJERecords,
            processingTimeMs,
            errors: processingErrors,
            propertyDetails,
            skippedDuplicates,
            missingOperaFiles,
            missingChoiceFiles,
          };

          const emailResult = await this.emailSender.sendReportEmail(
            jeReportKey,
            statJEReportKey,
            emailSummary,
            correlationId,
          );

          if (emailResult.success) {
            logger.info("Report email sent successfully", {
              messageId: emailResult.messageId,
              recipients: emailResult.recipients,
              operation: "email_sent",
            });
          } else {
            logger.warn("Failed to send report email", {
              error: emailResult.error,
              operation: "email_send_failed",
            });
          }
        }
      }

      return {
        statusCode: 200,
        message: `File processing completed for ${processingType}`,
        processedFiles: files.length,
        timestamp: new Date().toISOString(),
        summary: {
          filesFound: files.length,
          propertiesProcessed,
          processingTimeMs,
          reportsGenerated: reportKeys.length,
          skippedDuplicates,
          missingOperaFiles,
          missingChoiceFiles,
        },
      };
    } catch (error) {
      logger.error("File processing failed", error as Error, {
        operation: "process_files_error",
        processingTimeMs: Date.now() - startTime,
      });

      return {
        statusCode: 500,
        message: `File processing failed: ${(error as Error).message}`,
        processedFiles: 0,
        timestamp: new Date().toISOString(),
        summary: {
          filesFound: 0,
          propertiesProcessed: [],
          processingTimeMs: Date.now() - startTime,
          reportsGenerated: 0,
          skippedDuplicates: [],
          missingOperaFiles: [],
          missingChoiceFiles: [],
        },
      };
    }
  }

  /**
   * Query S3 for files from the last 24 hours in the daily-files prefix.
   * Handles pagination to ensure all objects are returned regardless of bucket size.
   */
  private async getFilesFromLast24Hours(
    correlationId: string,
  ): Promise<S3FileInfo[]> {
    const logger = createCorrelatedLogger(correlationId, {
      operation: "get_files_24h",
    });

    const cutoffTime = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const files: S3FileInfo[] = [];

    logger.info("Querying S3 for recent files", {
      bucket: this.incomingBucket,
      cutoffTime: cutoffTime.toISOString(),
      operation: "s3_query_start",
    });

    try {
      let continuationToken: string | undefined;
      let totalObjects = 0;

      do {
        const command = new ListObjectsV2Command({
          Bucket: this.incomingBucket,
          Prefix: "daily-files/",
          ContinuationToken: continuationToken,
        });

        const response = await retryS3Operation(
          () => this.s3Client.send(command),
          correlationId,
          "list_daily_files",
        );

        if (response.Contents) {
          totalObjects += response.Contents.length;

          for (const object of response.Contents) {
            if (!object.Key || !object.LastModified || !object.Size) continue;

            if (object.LastModified >= cutoffTime) {
              const fileInfo = this.parseS3FileKey(
                object.Key,
                object.LastModified,
                object.Size,
              );
              if (fileInfo) {
                files.push(fileInfo);
              }
            }
          }
        }

        continuationToken = response.IsTruncated
          ? response.NextContinuationToken
          : undefined;
      } while (continuationToken);

      logger.info("S3 query completed", {
        totalObjects,
        recentFiles: files.length,
        operation: "s3_query_complete",
      });

      return files;
    } catch (error) {
      logger.error("Failed to query S3 for files", error as Error, {
        bucket: this.incomingBucket,
        operation: "s3_query_error",
      });
      throw error;
    }
  }

  /**
   * Query S3 for files from a specific target date across all properties.
   * Handles pagination to ensure all objects are returned regardless of bucket size.
   * @param targetDate - Date to query in YYYY-MM-DD format
   * @param correlationId - Correlation ID for logging
   */
  private async getFilesFromTargetDate(
    targetDate: string,
    correlationId: string,
  ): Promise<S3FileInfo[]> {
    const logger = createCorrelatedLogger(correlationId, {
      operation: "get_files_target_date",
    });

    const files: S3FileInfo[] = [];

    logger.info("Querying S3 for files from target date", {
      bucket: this.incomingBucket,
      targetDate,
      operation: "s3_query_target_date_start",
    });

    try {
      let continuationToken: string | undefined;
      let totalObjects = 0;

      do {
        const command = new ListObjectsV2Command({
          Bucket: this.incomingBucket,
          Prefix: "daily-files/",
          ContinuationToken: continuationToken,
        });

        const response = await retryS3Operation(
          () => this.s3Client.send(command),
          correlationId,
          "list_daily_files_target_date",
        );

        if (response.Contents) {
          totalObjects += response.Contents.length;

          for (const object of response.Contents) {
            if (!object.Key || !object.LastModified || !object.Size) continue;

            const parts = object.Key.split("/");
            if (parts.length >= 4 && parts[2] === targetDate) {
              const fileInfo = this.parseS3FileKey(
                object.Key,
                object.LastModified,
                object.Size,
              );
              if (fileInfo) {
                files.push(fileInfo);
              }
            }
          }
        }

        continuationToken = response.IsTruncated
          ? response.NextContinuationToken
          : undefined;
      } while (continuationToken);

      logger.info("S3 target date query completed", {
        targetDate,
        totalObjects,
        matchingFiles: files.length,
        operation: "s3_query_target_date_complete",
      });

      return files;
    } catch (error) {
      logger.error("Failed to query S3 for target date files", error as Error, {
        bucket: this.incomingBucket,
        targetDate,
        operation: "s3_query_target_date_error",
      });
      throw error;
    }
  }

  /**
   * Parse S3 file key to extract property ID, date, and filename
   * Expected format: daily-files/{propertyId}/{date}/{filename}
   */
  private parseS3FileKey(
    key: string,
    lastModified: Date,
    size: number,
  ): S3FileInfo | null {
    // Expected format: daily-files/{propertyId}/{date}/{filename}
    const parts = key.split("/");

    if (parts.length < 4 || parts[0] !== "daily-files") {
      return null; // Invalid format
    }

    const propertyId = parts[1];
    const date = parts[2];
    const filename = parts.slice(3).join("/"); // Handle filenames with slashes

    return {
      key,
      lastModified,
      size,
      propertyId,
      date,
      filename,
    };
  }

  /**
   * Organize files by property ID and date for structured processing
   */
  private organizeFilesByPropertyAndDate(files: S3FileInfo[]): OrganizedFiles {
    const organized: OrganizedFiles = {};

    for (const file of files) {
      if (!organized[file.propertyId]) {
        organized[file.propertyId] = {};
      }

      if (!organized[file.propertyId][file.date]) {
        organized[file.propertyId][file.date] = [];
      }

      organized[file.propertyId][file.date].push(file);
    }

    return organized;
  }

  /**
   * Pre-parse duplicate detection: Lightweight first-pass filter
   *
   * This is a quick check BEFORE parsing PDFs to catch exact file duplicates.
   * It uses S3 metadata (propertyId from path, filename, size) which is fast
   * but not fully reliable since all files are named "DailyReport.pdf" and
   * different properties could have same-sized files.
   *
   * The authoritative duplicate detection happens AFTER parsing in
   * deduplicateByParsedContent() which uses propertyName|businessDate
   * extracted from the actual PDF content.
   *
   * Identifies duplicates by:
   * 1. Property ID + filename + size (exact match)
   * 2. Keeps the most recently uploaded file
   * 3. Moves duplicates to duplicates/ folder for audit
   */
  private async detectAndRemoveDuplicates(
    files: S3FileInfo[],
    correlationId: string,
  ): Promise<DuplicateDetectionResult> {
    const logger = createCorrelatedLogger(correlationId, {
      operation: "duplicate_detection",
    });

    logger.info("Starting duplicate detection", {
      totalFiles: files.length,
    });

    // Group files by property + filename + size
    // Key format: "{propertyId}|{filename}|{size}"
    const fileGroups = new Map<string, S3FileInfo[]>();

    for (const file of files) {
      const key = `${file.propertyId}|${file.filename}|${file.size}`;

      if (!fileGroups.has(key)) {
        fileGroups.set(key, []);
      }

      fileGroups.get(key)!.push(file);
    }

    // Identify duplicates and keep only the most recent
    const uniqueFiles: S3FileInfo[] = [];
    const duplicatesToRemove: S3FileInfo[] = [];

    for (const [groupKey, groupFiles] of fileGroups.entries()) {
      if (groupFiles.length === 1) {
        // No duplicates, keep the file
        uniqueFiles.push(groupFiles[0]);
      } else {
        // Found duplicates - sort by lastModified (most recent first)
        const sorted = groupFiles.sort(
          (a, b) => b.lastModified.getTime() - a.lastModified.getTime(),
        );

        // Keep the most recent
        const fileToKeep = sorted[0];
        uniqueFiles.push(fileToKeep);

        // Mark the rest as duplicates
        const duplicates = sorted.slice(1);
        duplicatesToRemove.push(...duplicates);

        logger.info("Duplicate files detected", {
          groupKey,
          totalCount: groupFiles.length,
          keepingFile: fileToKeep.key,
          keepingTimestamp: fileToKeep.lastModified.toISOString(),
          duplicateCount: duplicates.length,
          duplicateKeys: duplicates.map((d) => d.key),
        });
      }
    }

    // Move duplicates to duplicates/ folder (don't delete, keep for audit)
    if (duplicatesToRemove.length > 0) {
      logger.info("Moving duplicate files to archive", {
        duplicateCount: duplicatesToRemove.length,
      });

      for (const duplicate of duplicatesToRemove) {
        try {
          // Copy to duplicates/ folder with timestamp
          const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
          const duplicateKey = `duplicates/${duplicate.propertyId}/${duplicate.date}/${timestamp}_${duplicate.filename}`;

          // Copy the file
          await retryS3Operation(
            async () => {
              const getCommand = new GetObjectCommand({
                Bucket: this.incomingBucket,
                Key: duplicate.key,
              });
              const { Body } = await this.s3Client.send(getCommand);

              if (!Body) {
                throw new Error(`No content retrieved for ${duplicate.key}`);
              }

              const bodyBytes = await Body.transformToByteArray();

              const putCommand = new PutObjectCommand({
                Bucket: this.incomingBucket,
                Key: duplicateKey,
                Body: bodyBytes,
                Metadata: {
                  originalKey: duplicate.key,
                  originalLastModified: duplicate.lastModified.toISOString(),
                  markedAsDuplicate: new Date().toISOString(),
                  reason: "duplicate_file_detected",
                },
              });

              return this.s3Client.send(putCommand);
            },
            correlationId,
            "copy_duplicate",
          );

          // Delete the original (using DeleteObjectCommand imported at the top)
          await retryS3Operation(
            () =>
              this.s3Client.send(
                new PutObjectCommand({
                  Bucket: this.incomingBucket,
                  Key: duplicate.key,
                  Body: Buffer.from(""),
                  Metadata: {
                    deleted: "true",
                    reason: "duplicate",
                  },
                }),
              ),
            correlationId,
            "mark_duplicate",
          );

          logger.info("Duplicate file archived", {
            originalKey: duplicate.key,
            archiveKey: duplicateKey,
          });
        } catch (error) {
          logger.error("Failed to archive duplicate file", error as Error, {
            fileKey: duplicate.key,
          });
          // Continue processing even if archiving fails
        }
      }
    }

    logger.info("Duplicate detection completed", {
      totalFiles: files.length,
      uniqueFiles: uniqueFiles.length,
      duplicatesFound: duplicatesToRemove.length,
    });

    return {
      uniqueFiles,
      duplicatesFound: duplicatesToRemove.length,
      duplicatesRemoved: duplicatesToRemove,
    };
  }

  /**
   * Extract parsed file identities for post-parse duplicate detection
   *
   * This extracts propertyName and businessDate from each parsed file's content.
   * These values come directly from the PDF, making them authoritative for
   * identifying which property and date a report is for.
   */
  private extractParsedFileIdentities(
    processedFiles: ProcessedFileData[],
    correlationId: string,
  ): ParsedFileIdentity[] {
    const logger = createCorrelatedLogger(correlationId, {
      operation: "extract_parsed_file_identities",
    });

    const identities: ParsedFileIdentity[] = [];

    for (const file of processedFiles) {
      // Skip files with parsing errors
      if (file.errors.length > 0) {
        logger.warn(
          "Skipping file with parsing errors for identity extraction",
          {
            fileKey: file.fileKey,
            errors: file.errors,
          },
        );
        continue;
      }

      // Extract propertyName and businessDate from parsed content
      let propertyName = file.propertyId; // Default fallback
      let businessDate: string;

      try {
        const parsedData = JSON.parse(file.originalContent);
        if (parsedData.propertyName) {
          propertyName = parsedData.propertyName;
        }
        if (parsedData.businessDate) {
          businessDate = parsedData.businessDate;
        } else {
          // Fall back to yesterday's date if no business date in PDF
          const yesterday = new Date();
          yesterday.setDate(yesterday.getDate() - 1);
          businessDate = yesterday.toISOString().split("T")[0];
        }
      } catch {
        // If parsing fails, use fallback values
        const yesterday = new Date();
        yesterday.setDate(yesterday.getDate() - 1);
        businessDate = yesterday.toISOString().split("T")[0];
      }

      // For Opera and Choice files, include the file type in the key so the two
      // paired files for the same property/date are not treated as duplicates
      // of each other — they are a required pair, not copies of the same report.
      const fileName = file.fileKey.split("/").pop() ?? "";
      const operaFileType = fileName.startsWith("trial_balance")
        ? "trial_balance"
        : fileName.startsWith("stat_dmy_seg")
          ? "stat_dmy_seg"
          : null;
      const choiceType = getChoiceFileType(fileName);

      // HotelKey files are raw CSV text with no business date inside, so the
      // JSON parse above always falls back to "yesterday". Without this, every
      // HotelKey file for a property would share one key and all but the first
      // would be dropped as "duplicates" (e.g. a multi-day backfill). The real
      // business date is in the filename, so key on that instead.
      const hotelKeyType = getHotelKeyFileType(fileName);
      if (hotelKeyType) {
        businessDate = parseHotelKeyBusinessDate(fileName) ?? businessDate;
      }

      const deduplicationKey = operaFileType
        ? `${propertyName}|${businessDate}|${operaFileType}`
        : choiceType
          ? `${propertyName}|${businessDate}|${choiceType}`
          : hotelKeyType
            ? `${propertyName}|${businessDate}|${hotelKeyType}`
            : `${propertyName}|${businessDate}`;

      identities.push({
        file,
        propertyName,
        businessDate,
        deduplicationKey,
      });

      logger.debug("Extracted file identity", {
        fileKey: file.fileKey,
        propertyName,
        businessDate,
        deduplicationKey,
      });
    }

    return identities;
  }

  /**
   * Deduplicate parsed files based on propertyName and businessDate from PDF content
   *
   * This is the authoritative duplicate detection since it uses actual data from
   * the PDF rather than file metadata. Two files are considered duplicates if they
   * have the same property name AND business date extracted from the PDF content.
   *
   * When duplicates are found, keeps the first file encountered (could be enhanced
   * to keep the one with more account lines or most recent upload time).
   */
  private deduplicateByParsedContent(
    processedFiles: ProcessedFileData[],
    correlationId: string,
  ): ProcessedFileData[] {
    const logger = createCorrelatedLogger(correlationId, {
      operation: "deduplicate_by_parsed_content",
    });

    // Extract identities for all files
    const identities = this.extractParsedFileIdentities(
      processedFiles,
      correlationId,
    );

    // Group by deduplication key (propertyName|businessDate)
    const fileGroups = new Map<string, ParsedFileIdentity[]>();

    for (const identity of identities) {
      if (!fileGroups.has(identity.deduplicationKey)) {
        fileGroups.set(identity.deduplicationKey, []);
      }
      fileGroups.get(identity.deduplicationKey)!.push(identity);
    }

    // Keep only unique files (first occurrence of each property+date combination)
    const uniqueFiles: ProcessedFileData[] = [];
    let duplicatesSkipped = 0;

    for (const [deduplicationKey, group] of fileGroups.entries()) {
      if (group.length === 1) {
        // No duplicates for this property+date
        uniqueFiles.push(group[0].file);
      } else {
        // Found duplicates - keep the first one, log the rest
        uniqueFiles.push(group[0].file);
        duplicatesSkipped += group.length - 1;

        const keptFile = group[0];
        const skippedFiles = group.slice(1);

        logger.info("Post-parse duplicate detected - keeping first file", {
          deduplicationKey,
          propertyName: keptFile.propertyName,
          businessDate: keptFile.businessDate,
          keptFileKey: keptFile.file.fileKey,
          skippedFileKeys: skippedFiles.map((s) => s.file.fileKey),
          duplicateCount: group.length,
        });
      }
    }

    // Also include files that had parsing errors (they weren't in identities)
    const filesWithErrors = processedFiles.filter((f) => f.errors.length > 0);
    uniqueFiles.push(...filesWithErrors);

    logger.info("Post-parse deduplication completed", {
      totalFilesProcessed: processedFiles.length,
      filesWithIdentities: identities.length,
      uniquePropertyDateCombinations: fileGroups.size,
      uniqueFilesKept: uniqueFiles.length - filesWithErrors.length,
      filesWithErrors: filesWithErrors.length,
      duplicatesSkipped,
    });

    return uniqueFiles;
  }

  /**
   * Step 3: Process each property's files by parsing their content
   */
  private async processPropertyFiles(
    organizedFiles: OrganizedFiles,
    correlationId: string,
    validSourceCodes?: Set<string>,
  ): Promise<ProcessedFileData[]> {
    const logger = createCorrelatedLogger(correlationId, {
      operation: "process_property_files",
    });

    const processedFiles: ProcessedFileData[] = [];

    for (const [propertyId, dateFiles] of Object.entries(organizedFiles)) {
      for (const [date, files] of Object.entries(dateFiles)) {
        logger.info("Processing files for property", {
          propertyId,
          date,
          fileCount: files.length,
          operation: "process_property_start",
        });

        for (const file of files) {
          const startTime = Date.now();

          try {
            // Download file from S3
            const fileContent = await this.downloadFileFromS3(
              file.key,
              correlationId,
            );

            // Choice Hotels and HotelKey CSV files must be stored as raw text so
            // their respective parsers receive the original CSV content. Bypass
            // the generic CSV parser to avoid having the content JSON-stringified
            // into CSVParsedData — the generic parser also assumes a single
            // consistent column count per file, which HotelKey's combined,
            // multi-section report violates.
            if (
              getChoiceFileType(file.filename) !== null ||
              getHotelKeyFileType(file.filename) !== null
            ) {
              processedFiles.push({
                fileKey: file.key,
                originalContent: fileContent.toString("utf-8"),
                transformedData: [],
                errors: [],
                propertyId,
                processingTime: Date.now() - startTime,
              });
              continue;
            }

            // Determine file type and get appropriate parser
            const fileExtension = this.getFileExtension(file.filename);
            const supportedType =
              this.mapExtensionToSupportedType(fileExtension);
            const parser = ParserFactory.createParser(supportedType);

            // If it's a PDF parser and we have valid source codes, set them
            if (
              supportedType === "pdf" &&
              validSourceCodes &&
              validSourceCodes.size > 0
            ) {
              (parser as any).setValidSourceCodes(validSourceCodes);
            }

            // Parse the file content
            const parseResult = await parser.parseFromBuffer(
              fileContent,
              file.filename,
            );

            if (parseResult.success && parseResult.data) {
              logger.info(
                "Parse successful, checking for property name extraction",
                {
                  correlationId,
                  operation: "parse_success_check",
                  fileKey: file.key,
                  supportedType,
                  hasPropertyName:
                    typeof parseResult.data === "object" &&
                    parseResult.data !== null &&
                    "propertyName" in parseResult.data,
                },
              );

              // For PDF files, use extracted property name if available
              let finalPropertyId = propertyId;
              if (
                supportedType === "pdf" &&
                typeof parseResult.data === "object" &&
                parseResult.data !== null &&
                "propertyName" in parseResult.data &&
                parseResult.data.propertyName
              ) {
                finalPropertyId = parseResult.data.propertyName as string;

                logger.info("Using extracted property name from PDF", {
                  correlationId,
                  fileKey: file.key,
                  originalPropertyId: propertyId,
                  extractedPropertyName: finalPropertyId,
                  operation: "property_name_extracted",
                });
              } else if (supportedType === "pdf") {
                logger.info("PDF parsed but no property name extracted", {
                  correlationId,
                  operation: "property_name_not_extracted",
                  fileKey: file.key,
                  dataKeys:
                    typeof parseResult.data === "object" &&
                    parseResult.data !== null
                      ? Object.keys(parseResult.data)
                      : [],
                  hasPropertyNameField:
                    typeof parseResult.data === "object" &&
                    parseResult.data !== null &&
                    "propertyName" in parseResult.data,
                  propertyNameValue:
                    typeof parseResult.data === "object" &&
                    parseResult.data !== null &&
                    "propertyName" in parseResult.data
                      ? parseResult.data.propertyName
                      : "N/A",
                });
              }

              processedFiles.push({
                fileKey: file.key,
                originalContent:
                  typeof parseResult.data === "string"
                    ? parseResult.data
                    : JSON.stringify(parseResult.data),
                transformedData: [], // Will be populated in Step 4
                errors: [],
                propertyId: finalPropertyId,
                processingTime: Date.now() - startTime,
              });

              logger.info("File processed successfully", {
                fileKey: file.key,
                propertyId: finalPropertyId,
                fileType: fileExtension,
                processingTime: Date.now() - startTime,
                operation: "file_parse_success",
              });
            } else {
              const errorMsg =
                typeof parseResult.error === "string"
                  ? parseResult.error
                  : parseResult.error?.message || "Unknown parsing error";
              processedFiles.push({
                fileKey: file.key,
                originalContent: "",
                transformedData: [],
                errors: [errorMsg],
                propertyId, // Use original propertyId for failed parses
                processingTime: Date.now() - startTime,
              });

              logger.warn("File parsing failed", {
                fileKey: file.key,
                propertyId,
                error: errorMsg,
                operation: "file_parse_error",
              });
            }
          } catch (error) {
            const errorMsg = `Failed to process file: ${(error as Error).message}`;
            processedFiles.push({
              fileKey: file.key,
              originalContent: "",
              transformedData: [],
              errors: [errorMsg],
              propertyId,
              processingTime: Date.now() - startTime,
            });

            logger.error("File processing failed", error as Error, {
              fileKey: file.key,
              propertyId,
              operation: "file_process_error",
            });
          }
        }
      }
    }

    return processedFiles;
  }

  /**
   * Step 4: Apply account code mappings to processed files.
   * Routes Opera files (trial_balance*.txt / stat_dmy_seg*.txt) to the Opera
   * transformation path; all other files use the VisualMatrix path.
   * Includes duplicate detection (Phase 6).
   */
  private async applyAccountCodeMappings(
    processedFiles: ProcessedFileData[],
    organizedFiles: OrganizedFiles,
    correlationId: string,
    visualMatrixData?: VisualMatrixData | null,
    operaMapping?: OperaMapping | null,
    choiceMapping?: ChoiceMapping | null,
    hotelKeyMappings?: Map<string, HotelKeyMapping> | null,
  ): Promise<{
    reports: ConsolidatedReport[];
    skippedDuplicates: SkippedDuplicate[];
    missingOperaFiles: MissingOperaFile[];
    missingChoiceFiles: MissingChoiceFile[];
  }> {
    const logger = createCorrelatedLogger(correlationId, {
      operation: "apply_account_code_mappings",
    });

    // Load VisualMatrix mapping file if not already provided
    if (!visualMatrixData) {
      visualMatrixData = await this.loadVisualMatrixMapping(correlationId);
    }

    if (!visualMatrixData) {
      logger.error(
        "No VisualMatrix mapping data available - cannot process files",
      );
      return {
        reports: [],
        skippedDuplicates: [],
        missingOperaFiles: [],
        missingChoiceFiles: [],
      };
    }

    // Load override emails once for the entire batch (cached by Parameter Store)
    const overrideEmails = await this.parameterStore.getOverrideEmails();

    // Step 4.1: Post-parse duplicate detection
    // Deduplicate based on propertyName|businessDate from PDF content
    // This is more accurate than pre-parse detection since all files are named
    // "DailyReport.pdf" and sizes can overlap between different properties
    const deduplicatedFiles = this.deduplicateByParsedContent(
      processedFiles,
      correlationId,
    );

    logger.info("Processing deduplicated files", {
      originalCount: processedFiles.length,
      afterDeduplication: deduplicatedFiles.length,
      duplicatesRemoved: processedFiles.length - deduplicatedFiles.length,
    });

    const reportsByProperty: { [propertyId: string]: ConsolidatedReport } = {};
    const skippedDuplicates: SkippedDuplicate[] = [];
    const missingOperaFiles: MissingOperaFile[] = [];
    const missingChoiceFiles: MissingChoiceFile[] = [];

    // --- Opera file processing ---
    // Group Opera files by property+date and process pairs before the VM loop.
    const operaResults = await this.processOperaFilePairs(
      deduplicatedFiles,
      organizedFiles,
      operaMapping ?? null,
      overrideEmails,
      reportsByProperty,
      skippedDuplicates,
      missingOperaFiles,
      correlationId,
    );

    // --- Choice Hotels file processing ---
    await this.processChoiceFilePairs(
      deduplicatedFiles,
      organizedFiles,
      choiceMapping ?? null,
      overrideEmails,
      reportsByProperty,
      skippedDuplicates,
      missingChoiceFiles,
      correlationId,
    );

    // --- HotelKey file processing ---
    await this.processHotelKeyFiles(
      deduplicatedFiles,
      organizedFiles,
      hotelKeyMappings ?? new Map(),
      overrideEmails,
      reportsByProperty,
      skippedDuplicates,
      correlationId,
    );

    // Exclude Opera, Choice, and HotelKey files from the VM loop below
    const vmFiles = deduplicatedFiles.filter(
      (f) =>
        getOperaFileType(f.fileKey) === null &&
        getChoiceFileType(f.fileKey) === null &&
        getHotelKeyFileType(f.fileKey) === null,
    );

    for (const file of vmFiles) {
      if (file.errors.length > 0) {
        logger.warn("Skipping file with parsing errors", {
          fileKey: file.fileKey,
          errors: file.errors,
        });
        continue;
      }

      // Declare businessDate outside try block so it's available in catch for error reporting
      let businessDate: string | undefined;

      try {
        logger.info("Processing file with VisualMatrix mappings", {
          fileKey: file.fileKey,
          propertyId: file.propertyId,
        });

        // Extract property name and business date from the parsed data
        let propertyName = file.propertyId; // Default fallback
        let parsedData;
        try {
          parsedData = JSON.parse(file.originalContent);
          if (parsedData.propertyName) {
            propertyName = parsedData.propertyName;
          }
          if (parsedData.businessDate) {
            businessDate = parsedData.businessDate;
          }
        } catch {
          // Continue with fallback
        }

        // Use business date from PDF, or fall back to yesterday's date
        // (since reports are typically for the previous business day)
        const reportDate =
          businessDate ||
          (() => {
            const yesterday = new Date();
            yesterday.setDate(yesterday.getDate() - 1);
            return yesterday.toISOString().split("T")[0];
          })();

        logger.info("Extracted report date", {
          fileKey: file.fileKey,
          businessDate,
          reportDate,
          usedFallback: !businessDate,
        });

        // Phase 6: Duplicate detection
        // Check if this property+date has already been processed in a previous run
        const duplicateCheck = await this.duplicateDetector.checkIfProcessed(
          propertyName,
          reportDate,
          correlationId,
        );

        if (duplicateCheck.isAlreadyProcessed) {
          // Check if this file came from one of the override senders
          const senderEmail = await this.getSenderEmailFromMetadata(
            file.fileKey,
            correlationId,
          );
          const isOverride =
            overrideEmails.length > 0 &&
            senderEmail !== null &&
            overrideEmails.includes(senderEmail.toLowerCase());

          if (isOverride) {
            logger.info(
              "Duplicate detected but override sender - reprocessing",
              {
                fileKey: file.fileKey,
                propertyName,
                reportDate,
                senderEmail,
                operation: "override_reprocessing",
              },
            );
          } else {
            logger.info("Duplicate detected - skipping file", {
              fileKey: file.fileKey,
              propertyName,
              reportDate,
              markerKey: duplicateCheck.markerKey,
              operation: "duplicate_skipped",
            });

            skippedDuplicates.push({
              propertyName,
              businessDate: reportDate,
              fileKey: file.fileKey,
              reason: "already_processed",
            });
            continue;
          }
        }

        // Get property config
        const propertyConfigService = getPropertyConfigService();
        const propertyConfig =
          propertyConfigService.getPropertyConfigOrDefault(propertyName);

        // Apply account code mappings to the file data
        let mappedRecords = await this.applyVisualMatrixMappings(
          file,
          visualMatrixData,
          correlationId,
        );

        // Inject the static "Total Rooms" StatJE line from property config.
        // Not extracted from the PDF/mapping file — see
        // buildVisualMatrixTotalRoomsRecord() doc comment for why.
        const totalRoomsRecord = buildVisualMatrixTotalRoomsRecord(
          propertyConfig,
          file.propertyId,
        );
        if (totalRoomsRecord) {
          mappedRecords.push(totalRoomsRecord);
        }

        // Process credit cards: extract totals, remove duplicates, generate deposits
        const creditCardProcessor = new CreditCardProcessor();
        mappedRecords = creditCardProcessor.processCreditCards(
          mappedRecords,
          propertyConfig,
        );

        // Key by propertyId AND reportDate to handle multiple business dates from same property
        const reportKey = `${file.propertyId}|${reportDate}`;

        if (mappedRecords.length > 0) {
          // Initialize or update property report for this specific date
          if (!reportsByProperty[reportKey]) {
            reportsByProperty[reportKey] = {
              propertyId: file.propertyId,
              propertyName: propertyName, // Store property name
              reportDate: reportDate, // Use extracted business date
              totalFiles: 0,
              totalRecords: 0,
              data: [],
              summary: {
                processingTime: 0,
                errors: [],
                successfulFiles: 0,
                failedFiles: 0,
              },
            };
          }

          const report = reportsByProperty[reportKey];
          report.totalFiles++;
          report.totalRecords += mappedRecords.length;
          report.data.push(...mappedRecords);
          report.summary.successfulFiles++;
          report.summary.processingTime += file.processingTime;

          logger.info("File VisualMatrix mapping completed", {
            fileKey: file.fileKey,
            propertyId: file.propertyId,
            reportDate: reportDate,
            recordsMapped: mappedRecords.length,
            operation: "mapping_success",
          });
        } else {
          file.errors.push("VisualMatrix mapping failed - no records produced");

          if (reportsByProperty[reportKey]) {
            reportsByProperty[reportKey].summary.failedFiles++;
            reportsByProperty[reportKey].summary.errors.push(...file.errors);
          }

          logger.warn("File VisualMatrix mapping failed", {
            fileKey: file.fileKey,
            propertyId: file.propertyId,
            reportDate: reportDate,
            errors: file.errors,
            operation: "mapping_error",
          });
        }
      } catch (error) {
        const errorMsg = `Transformation error: ${(error as Error).message}`;
        file.errors.push(errorMsg);

        // Note: reportKey may not be defined if error occurred before it was set
        // In that case, we can't associate the error with a specific report
        const errorReportKey = `${file.propertyId}|${businessDate || "unknown"}`;
        if (reportsByProperty[errorReportKey]) {
          reportsByProperty[errorReportKey].summary.failedFiles++;
          reportsByProperty[errorReportKey].summary.errors.push(errorMsg);
        }

        logger.error("VisualMatrix mapping processing failed", error as Error, {
          fileKey: file.fileKey,
          propertyId: file.propertyId,
          operation: "mapping_process_error",
        });
      }
    }

    void operaResults; // result already merged into reportsByProperty
    return {
      reports: Object.values(reportsByProperty),
      skippedDuplicates,
      missingOperaFiles,
      missingChoiceFiles,
    };
  }

  /**
   * Write processed markers for all successfully processed property+date combinations.
   * Called after reports are generated so the marker points to the actual report keys.
   */
  private async writeProcessedMarkers(
    transformedData: ConsolidatedReport[],
    jeReportKey: string,
    statJEReportKey: string,
    correlationId: string,
  ): Promise<void> {
    for (const report of transformedData) {
      const metadata: ProcessedMarkerMetadata = {
        propertyName: report.propertyName || report.propertyId,
        businessDate: report.reportDate,
        processedAt: new Date().toISOString(),
        reportKeys: {
          je: jeReportKey,
          statJE: statJEReportKey,
        },
        recordCount: report.totalRecords,
        correlationId,
      };

      await this.duplicateDetector.markAsProcessed(metadata, correlationId);
    }
  }

  /**
   * Retrieve the sender email address from S3 object metadata.
   * The email processor stores senderEmail in object metadata when saving attachments.
   * Returns null if metadata is unavailable or the file has no sender info.
   */
  private async getSenderEmailFromMetadata(
    fileKey: string,
    correlationId: string,
  ): Promise<string | null> {
    const logger = createCorrelatedLogger(correlationId, {
      operation: "get_sender_email",
      fileKey,
    });

    try {
      const response = await this.s3Client.send(
        new HeadObjectCommand({
          Bucket: this.incomingBucket,
          Key: fileKey,
        }),
      );

      // AWS S3 lowercases all custom metadata keys on storage, so "senderEmail" → "senderemail"
      const senderEmail = response.Metadata?.senderemail || null;

      logger.debug("Retrieved sender email from S3 metadata", {
        fileKey,
        senderEmail,
      });

      return senderEmail;
    } catch (error) {
      logger.warn("Could not retrieve sender email from S3 metadata", {
        fileKey,
        error: (error as Error).message,
      });
      return null;
    }
  }

  /**
   * Find mapping for a property, trying property-specific first, then global
   */
  private findMappingForProperty(
    visualMatrixData: VisualMatrixData,
    sourceCode: string,
    propertyName: string,
  ): VisualMatrixMapping | undefined {
    // Normalize source code for case-insensitive comparison
    const normalizedSourceCode = sourceCode.toUpperCase().trim();

    /* c8 ignore next */
    console.log(
      `DEBUG MAPPING LOOKUP: Looking for sourceCode="${normalizedSourceCode}", propertyName="${propertyName}"`,
    );
    /* c8 ignore next */
    console.log(
      `DEBUG MAPPING LOOKUP: Total mappings available: ${visualMatrixData.mappings.length}`,
    );

    // First, try to find property-specific mapping by property name
    const propertySpecificMapping = visualMatrixData.mappings.find(
      (m) =>
        m.srcAcctCode.toUpperCase().trim() === normalizedSourceCode &&
        m.propertyName &&
        m.propertyName.toUpperCase().trim() ===
          propertyName.toUpperCase().trim(),
    );

    if (propertySpecificMapping) {
      /* c8 ignore next */
      console.log(
        `DEBUG MAPPING LOOKUP: Found property-specific mapping for "${normalizedSourceCode}"`,
      );
      return propertySpecificMapping;
    }

    // Fall back to global mapping (propertyId = 0)
    const globalMapping = visualMatrixData.mappings.find(
      (m) =>
        m.srcAcctCode.toUpperCase().trim() === normalizedSourceCode &&
        m.propertyId === 0,
    );

    if (globalMapping) {
      /* c8 ignore next */
      console.log(
        `DEBUG MAPPING LOOKUP: Found global mapping for "${normalizedSourceCode}"`,
      );
    } else {
      /* c8 ignore next */
      console.log(
        `DEBUG MAPPING LOOKUP: NO MAPPING FOUND for "${normalizedSourceCode}". Checking first 10 mappings:`,
      );
      /* c8 ignore next */
      console.log(
        visualMatrixData.mappings
          .slice(0, 10)
          .map(
            (m) =>
              `  - srcAcctCode="${m.srcAcctCode}", propertyId=${m.propertyId}`,
          )
          .join("\n"),
      );
    }

    return globalMapping;
  }

  /**
   * Apply VisualMatrix account code mappings to a processed file.
   * Maps source codes to NetSuite account codes using the mapping file.
   */
  private async applyVisualMatrixMappings(
    file: ProcessedFileData,
    visualMatrixData: VisualMatrixData,
    correlationId: string,
  ): Promise<any[]> {
    const logger = createCorrelatedLogger(correlationId, {
      operation: "apply_visual_matrix_mappings",
      fileKey: file.fileKey,
      propertyId: file.propertyId,
    });

    const mappedRecords: any[] = [];

    try {
      // Check if the file has account line data (from PDF parsing)
      const parsedData = JSON.parse(file.originalContent);

      if (parsedData.accountLines && Array.isArray(parsedData.accountLines)) {
        logger.info("Processing account lines from PDF", {
          accountLineCount: parsedData.accountLines.length,
        });

        // Extract property name for property-specific mapping lookup
        const propertyName = parsedData.propertyName || file.propertyId;

        // Process each account line
        for (const accountLine of parsedData.accountLines) {
          // Try to find mapping using property name first, then fall back to global
          // The VisualMatrix parser will:
          // 1. Look for property-specific mapping by name
          // 2. Fall back to global mapping (propertyId = 0)
          const mapping = this.findMappingForProperty(
            visualMatrixData,
            accountLine.sourceCode,
            propertyName,
          );

          if (mapping) {
            const mappedRecord = {
              sourceCode: accountLine.sourceCode,
              sourceDescription: accountLine.description,
              sourceAmount: accountLine.amount,
              targetCode: mapping.acctCode,
              targetDescription: mapping.acctName,
              mappedAmount: accountLine.amount * mapping.multiplier,
              paymentMethod: accountLine.paymentMethod,
              originalLine: accountLine.originalLine,
              propertyId: file.propertyId,
              processingDate: new Date().toISOString(),
            };

            mappedRecords.push(mappedRecord);

            logger.debug("Account line mapped", {
              sourceCode: accountLine.sourceCode,
              targetCode: mapping.acctCode,
              amount: accountLine.amount,
              mappedAmount: mappedRecord.mappedAmount,
              propertySpecific: mapping.propertyId > 0,
            });
          } else {
            // Per hotel requirements: If no mapping found, skip the record (don't include in report)
            logger.warn(
              `No mapping found for account code "${accountLine.sourceCode}" - skipping record per hotel requirements`,
              {
                sourceCode: accountLine.sourceCode,
                description: accountLine.description,
                amount: accountLine.amount,
                propertyName,
              },
            );
            // Record is NOT added to mappedRecords (skipped as requested)
          }
        }
      } else {
        logger.warn("No account lines found in parsed data", {
          parsedDataKeys: Object.keys(parsedData),
        });
      }

      logger.info("VisualMatrix mapping completed", {
        totalAccountLines: parsedData.accountLines?.length || 0,
        mappedRecords: mappedRecords.length,
        unmappedCount: mappedRecords.filter(
          (r) => r.mappingStatus === "UNMAPPED",
        ).length,
      });

      return mappedRecords;
    } catch (error) {
      logger.error("Failed to apply VisualMatrix mappings", error as Error, {
        fileContent: file.originalContent.substring(0, 200),
      });
      return [];
    }
  }

  /**
   * Step 5: Generate one consolidated report with all properties and store it in S3
   */
  private async generateConsolidatedReports(
    transformedData: ConsolidatedReport[],
    correlationId: string,
  ): Promise<string[]> {
    const logger = createCorrelatedLogger(correlationId, {
      operation: "generate_consolidated_reports",
    });

    // Calculate previous day's date (since we process data from the previous 24 hours)
    const previousDay = new Date();
    previousDay.setDate(previousDay.getDate() - 1);
    const previousDayStr = previousDay.toISOString().split("T")[0];

    // Always generate one consolidated report, even if empty
    // This ensures consistent output format for downstream consumers
    if (transformedData.length === 0) {
      logger.info("No transformed data - generating empty consolidated report");

      try {
        // Create empty report with current date for folder, previous day in filename
        const reportDate = new Date().toISOString().split("T")[0];
        const reportKey = `reports/${reportDate}/daily-consolidated-report-${previousDayStr}.csv`;
        const csvContent = "No data available\n";

        await retryS3Operation(
          () =>
            this.s3Client.send(
              new PutObjectCommand({
                Bucket: this.processedBucket,
                Key: reportKey,
                Body: csvContent,
                ContentType: "text/csv",
                Metadata: {
                  reportDate: reportDate,
                  processingDate: previousDayStr,
                  totalRecords: "0",
                  totalFiles: "0",
                  totalProperties: "0",
                  generatedAt: new Date().toISOString(),
                },
              }),
            ),
          correlationId,
          "put_empty_consolidated_report",
          {
            maxRetries: 3,
            baseDelay: 1000,
          },
        );

        logger.info("Empty consolidated report generated", {
          reportKey,
          reportDate,
          processingDate: previousDayStr,
        });

        return [reportKey];
      } catch (error) {
        logger.error(
          "Failed to upload empty consolidated report",
          error as Error,
          {
            operation: "empty_report_upload_error",
          },
        );

        // Return empty array to indicate no reports were generated
        // but don't throw - this allows the Lambda to continue and return success
        return [];
      }
    }

    try {
      // Generate TWO separate CSV files: JE and StatJE
      const { jeContent, statJEContent } =
        await this.generateSeparateCSVReports(transformedData, correlationId);

      // Use the first report's date (they should all be the same date)
      const reportDate = transformedData[0].reportDate;
      // Folder uses today's date (run date), filename uses previous day
      const todayStr = new Date().toISOString().split("T")[0];
      const jeReportKey = `reports/${todayStr}/${previousDayStr}_JE.csv`;
      const statJEReportKey = `reports/${todayStr}/${previousDayStr}_StatJE.csv`;

      // Calculate totals across all properties
      const totalRecords = transformedData.reduce(
        (sum, report) => sum + report.totalRecords,
        0,
      );
      const totalFiles = transformedData.reduce(
        (sum, report) => sum + report.totalFiles,
        0,
      );
      const totalProperties = transformedData.length;

      const metadata = {
        reportDate: reportDate,
        processingDate: previousDayStr,
        totalRecords: totalRecords.toString(),
        totalFiles: totalFiles.toString(),
        totalProperties: totalProperties.toString(),
        generatedAt: new Date().toISOString(),
      };

      // Upload JE file
      await retryS3Operation(
        () =>
          this.s3Client.send(
            new PutObjectCommand({
              Bucket: this.processedBucket,
              Key: jeReportKey,
              Body: jeContent,
              ContentType: "text/csv",
              Metadata: metadata,
            }),
          ),
        correlationId,
        "put_je_report",
        {
          maxRetries: 3,
          baseDelay: 1000,
        },
      );

      // Upload StatJE file
      await retryS3Operation(
        () =>
          this.s3Client.send(
            new PutObjectCommand({
              Bucket: this.processedBucket,
              Key: statJEReportKey,
              Body: statJEContent,
              ContentType: "text/csv",
              Metadata: metadata,
            }),
          ),
        correlationId,
        "put_statje_report",
        {
          maxRetries: 3,
          baseDelay: 1000,
        },
      );

      logger.info("Separate JE and StatJE reports generated", {
        jeReportKey,
        statJEReportKey,
        reportDate,
        processingDate: previousDayStr,
        totalRecords,
        totalFiles,
        totalProperties,
        properties: transformedData.map((r) => r.propertyId),
        operation: "separate_reports_generated",
      });

      return [jeReportKey, statJEReportKey];
    } catch (error) {
      logger.error(
        "Failed to generate separate JE/StatJE reports",
        error as Error,
        {
          operation: "separate_report_generation_error",
        },
      );
      return [];
    }
  }

  /**
   * Helper method to download file content from S3
   */
  private async downloadFileFromS3(
    fileKey: string,
    correlationId: string,
    bucket?: string,
  ): Promise<Buffer> {
    const targetBucket = bucket || this.incomingBucket;
    const response = await retryS3Operation(
      () =>
        this.s3Client.send(
          new GetObjectCommand({
            Bucket: targetBucket,
            Key: fileKey,
          }),
        ),
      correlationId,
      "download_file",
      {
        maxRetries: 3,
        baseDelay: 1000,
      },
    );

    if (!response.Body) {
      return Buffer.alloc(0);
    }

    // Try modern AWS SDK v3 transformToByteArray method
    if ("transformToByteArray" in response.Body) {
      return Buffer.from(await response.Body.transformToByteArray());
    }

    // Try readable stream approach
    if ("getReader" in response.Body) {
      const chunks: Uint8Array[] = [];
      const reader = (response.Body as any).getReader();
      let done = false;

      while (!done) {
        const { value, done: readerDone } = await reader.read();
        done = readerDone;
        if (value) {
          chunks.push(value);
        }
      }

      return Buffer.concat(chunks);
    }

    // Fallback for test environments - check if it's already a Buffer or Uint8Array
    if (Buffer.isBuffer(response.Body)) {
      return response.Body;
    }

    if (
      response.Body &&
      typeof response.Body === "object" &&
      "byteLength" in response.Body
    ) {
      // Likely a Uint8Array or similar
      return Buffer.from(response.Body as Uint8Array);
    }

    // Last resort - convert to string and back to buffer
    return Buffer.from(String(response.Body));
  }

  /**
   * Download and parse a single file from S3.
   * Returns ProcessedFileData with parsed content, or null if parsing fails.
   */
  private async downloadAndParseFile(
    file: S3FileInfo,
    correlationId: string,
  ): Promise<ProcessedFileData | null> {
    const logger = createCorrelatedLogger(correlationId, {
      operation: "download_and_parse_file",
    });

    try {
      // Download file from S3
      const fileContent = await this.downloadFileFromS3(
        file.key,
        correlationId,
      );

      // Determine file type and get appropriate parser
      const fileExtension = this.getFileExtension(file.filename);
      const supportedType = this.mapExtensionToSupportedType(fileExtension);
      const parser = ParserFactory.createParser(supportedType);

      // Parse the file content
      const parseResult = await parser.parseFromBuffer(
        fileContent,
        file.filename,
      );

      if (!parseResult.success || !parseResult.data) {
        logger.warn("Failed to parse file", {
          fileKey: file.key,
          error: parseResult.error,
          operation: "parse_failed",
        });
        return null;
      }

      // Extract property ID from the file key (e.g., daily-files/bards-inn/2026-01-13/...)
      const pathParts = file.key.split("/");
      const propertyId = pathParts[1] || "unknown";

      // Use extracted property name if available
      let finalPropertyId = propertyId;
      if (
        typeof parseResult.data === "object" &&
        parseResult.data !== null &&
        "propertyName" in parseResult.data &&
        parseResult.data.propertyName
      ) {
        finalPropertyId = parseResult.data.propertyName as string;
      }

      return {
        fileKey: file.key,
        propertyId: finalPropertyId,
        originalContent: JSON.stringify(parseResult.data),
        transformedData: [],
        processingTime: 0,
        errors: parseResult.error ? [parseResult.error.message] : [],
      };
    } catch (error) {
      logger.error("Error downloading/parsing file", error as Error, {
        fileKey: file.key,
        operation: "download_parse_error",
      });
      return null;
    }
  }

  /**
   * Extract raw text from a ProcessedFileData originalContent string.
   *
   * The txt parser stores its output as JSON ({ text, lines, ... }).
   * Opera parsers (parseTrialBalance, parseStatDmySeg) need the plain text,
   * so we unwrap it here. For files where originalContent is already plain
   * text (or not valid JSON), the value is returned as-is.
   */
  private extractRawText(originalContent: string): string {
    try {
      const parsed = JSON.parse(originalContent);
      if (parsed && typeof parsed.text === "string") {
        return parsed.text;
      }
    } catch {
      // Not JSON — already plain text
    }
    return originalContent;
  }

  /**
   * Helper method to get file extension from filename
   */
  private getFileExtension(filename: string): string {
    const ext = filename.toLowerCase().split(".").pop() || "";
    return ext;
  }

  /**
   * Helper method to map file extension to supported parser type
   */
  private mapExtensionToSupportedType(extension: string): SupportedFileType {
    switch (extension.toLowerCase()) {
      case "pdf":
        return "pdf";
      case "csv":
        return "csv";
      case "txt":
        return "txt";
      case "xlsx":
      case "xls":
        return "excel-mapping";
      default:
        return "txt"; // Default fallback
    }
  }

  /**
   * Helper method to create RawFileData from processed file
   */
  private createRawFileData(
    file: ProcessedFileData,
    propertyId: string,
  ): RawFileData {
    return {
      source: {
        filename: file.fileKey.split("/").pop() || "unknown",
        propertyId,
        fileType: this.getFileTypeFromKey(file.fileKey),
        parsedAt: new Date(),
      },
      content: this.parseContentToRecord(file.originalContent),
      metadata: {
        recordCount: 1,
        processingTimeMs: file.processingTime,
        warnings: file.errors,
      },
    };
  }

  /**
   * Helper method to get file type from S3 key
   */
  private getFileTypeFromKey(key: string): "pdf" | "csv" | "txt" {
    const extension = this.getFileExtension(key);
    switch (extension) {
      case "pdf":
        return "pdf";
      case "csv":
        return "csv";
      default:
        return "txt";
    }
  }

  /**
   * Helper method to convert content string to record format
   */
  private parseContentToRecord(content: string): Record<string, FieldValue> {
    try {
      // Try to parse as JSON first
      const parsed = JSON.parse(content);
      if (typeof parsed === "object" && parsed !== null) {
        return parsed;
      }
    } catch {
      // If not JSON, create a simple record structure
    }

    return {
      rawContent: content,
      lineCount: content.split("\n").filter((line) => line.trim()).length,
      firstLine: content.split("\n")[0] || "",
    };
  }

  /**
   * Load the Opera mapping from S3 only when at least one Opera file is present
   * in the current batch (avoids an unnecessary S3 call on VM-only batches).
   */
  private async loadOperaMappingIfNeeded(
    organizedFiles: OrganizedFiles,
    correlationId: string,
  ): Promise<OperaMapping | null> {
    const hasOperaFiles = Object.values(organizedFiles).some((dateMap) =>
      Object.values(dateMap).some((files) =>
        files.some((f) => getOperaFileType(f.filename) !== null),
      ),
    );

    if (!hasOperaFiles) return null;

    return loadOperaMapping(this.s3Client, this.mappingBucket, correlationId);
  }

  /**
   * Process Opera trial_balance / stat_dmy_seg file pairs for all properties.
   *
   * For each property+date that contains Opera files:
   *   - If both files are present → full JE + StatJE output
   *   - If only trial_balance → JE only, queue missing-file notice for stat
   *   - If only stat_dmy_seg → StatJE only, queue missing-file notice for trial balance
   *
   * Results are merged directly into `reportsByProperty`.
   */
  private async processOperaFilePairs(
    processedFiles: ProcessedFileData[],
    organizedFiles: OrganizedFiles,
    operaMapping: OperaMapping | null,
    overrideEmails: string[],
    reportsByProperty: { [key: string]: ConsolidatedReport },
    skippedDuplicates: SkippedDuplicate[],
    missingOperaFiles: MissingOperaFile[],
    correlationId: string,
  ): Promise<void> {
    const logger = createCorrelatedLogger(correlationId, {
      operation: "process_opera_file_pairs",
    });

    // Index processed files by S3 key for fast lookup
    const fileByKey = new Map<string, ProcessedFileData>(
      processedFiles.map((f) => [f.fileKey, f]),
    );

    // Iterate over organised structure to find Opera file pairs per property+date
    for (const [propertyId, dateMap] of Object.entries(organizedFiles)) {
      for (const [folderDate, s3Files] of Object.entries(dateMap)) {
        const trialBalanceS3 = s3Files.find(
          (f) => getOperaFileType(f.filename) === "trial_balance",
        );
        const statS3 = s3Files.find(
          (f) => getOperaFileType(f.filename) === "stat_dmy_seg",
        );

        if (!trialBalanceS3 && !statS3) continue; // no Opera files this day

        const trialBalanceFile = trialBalanceS3
          ? fileByKey.get(trialBalanceS3.key)
          : undefined;
        const statFile = statS3 ? fileByKey.get(statS3.key) : undefined;

        // Track missing files
        if (!trialBalanceS3) {
          missingOperaFiles.push({
            propertyName: propertyId,
            folderDate,
            missingFileType: "trial_balance",
          });
        }
        if (!statS3) {
          missingOperaFiles.push({
            propertyName: propertyId,
            folderDate,
            missingFileType: "stat_dmy_seg",
          });
        }

        // Need at least the trial balance to generate JE records
        if (!trialBalanceFile || trialBalanceFile.errors.length > 0) {
          logger.warn(
            "Opera trial balance file missing or failed — skipping JE generation",
            {
              propertyId,
              folderDate,
            },
          );
          // Still try to produce StatJE if stat file is present
          if (statFile && statFile.errors.length === 0 && operaMapping) {
            await this.processOperaStatOnly(
              statFile,
              propertyId,
              folderDate,
              reportsByProperty,
              correlationId,
            );
          }
          continue;
        }

        // Parse trial balance content (unwrap txt-parser JSON envelope first)
        let trialBalanceData;
        try {
          const rawText = this.extractRawText(trialBalanceFile.originalContent);
          logger.debug("Parsing Opera trial balance", {
            fileKey: trialBalanceFile.fileKey,
            contentLength: rawText.length,
          });
          trialBalanceData = parseTrialBalance(rawText);
          logger.debug("Opera trial balance parsed", {
            fileKey: trialBalanceFile.fileKey,
            businessDate: trialBalanceData.businessDate,
            transactionCount: trialBalanceData.transactions.length,
            summaryEntryCount: trialBalanceData.summaryEntries.size,
          });
        } catch (err) {
          logger.error("Failed to parse trial balance", err as Error, {
            fileKey: trialBalanceFile.fileKey,
          });
          continue;
        }

        const businessDate = trialBalanceData.businessDate;
        const reportKey = `${propertyId}|${businessDate}`;

        const duplicateCheck = await this.duplicateDetector.checkIfProcessed(
          propertyId,
          businessDate,
          correlationId,
        );

        if (duplicateCheck.isAlreadyProcessed) {
          const senderEmail = await this.getSenderEmailFromMetadata(
            trialBalanceFile.fileKey,
            correlationId,
          );
          const isOverride =
            overrideEmails.length > 0 &&
            senderEmail !== null &&
            overrideEmails.includes(senderEmail.toLowerCase());

          if (!isOverride) {
            skippedDuplicates.push({
              propertyName: propertyId,
              businessDate,
              fileKey: trialBalanceFile.fileKey,
              reason: "already_processed",
            });
            continue;
          }
        }

        // Get property config
        const propertyConfigService = getPropertyConfigService();
        const propertyConfig =
          propertyConfigService.getPropertyConfigOrDefault(propertyId);

        // Build JE records from trial balance
        const jeRecords = operaMapping
          ? transformTrialBalanceToJERecords(
              trialBalanceData,
              operaMapping,
              propertyConfig,
            )
          : [];

        // Build StatJE records from stat file (if present)
        const statJERecords: ReturnType<
          typeof transformStatDmySegToStatJERecords
        > = [];
        if (statFile && statFile.errors.length === 0) {
          try {
            const rawStatText = this.extractRawText(statFile.originalContent);
            logger.debug("Parsing Opera stat file", {
              fileKey: statFile.fileKey,
              contentLength: rawStatText.length,
            });
            const statData = parseStatDmySeg(rawStatText);
            logger.debug("Opera stat file parsed", {
              fileKey: statFile.fileKey,
              segmentCount: statData.segments.length,
              totalRoomsOccupied: statData.totalRoomsOccupied,
            });
            statJERecords.push(
              ...transformStatDmySegToStatJERecords(
                statData,
                propertyConfig,
                trialBalanceData,
              ),
            );
          } catch (err) {
            logger.error("Failed to parse stat file", err as Error, {
              fileKey: statFile.fileKey,
            });
          }
        }

        // Combine into the shape ConsolidatedReport.data uses (same as VM path)
        const allRecords = [
          ...jeRecords.map((r) => ({ ...r, propertyId })),
          ...statJERecords.map((r) => ({ ...r, propertyId })),
        ];

        if (allRecords.length > 0) {
          if (!reportsByProperty[reportKey]) {
            reportsByProperty[reportKey] = {
              propertyId,
              // Use propertyConfig.propertyName (the slug) so JournalEntryGenerator
              // can look it up by the same normalized key used in the config map.
              // locationName has spaces ("Holiday Inn Express - Clover Lane") which
              // does not match the hyphenated config key after normalization.
              propertyName: propertyConfig.propertyName,
              reportDate: businessDate,
              totalFiles: 0,
              totalRecords: 0,
              data: [],
              summary: {
                processingTime: 0,
                errors: [],
                successfulFiles: 0,
                failedFiles: 0,
              },
            };
          }
          const report = reportsByProperty[reportKey];
          report.totalFiles++;
          report.totalRecords += allRecords.length;
          report.data.push(...allRecords);
          report.summary.successfulFiles++;

          logger.info("Opera property processed", {
            propertyId,
            businessDate,
            jeRecords: jeRecords.length,
            statJERecords: statJERecords.length,
          });
        }
      }
    }
  }

  /**
   * Process a stat-only Opera file (no trial balance received).
   * Generates StatJE records without any JE records.
   */
  private async processOperaStatOnly(
    statFile: ProcessedFileData,
    propertyId: string,
    folderDate: string,
    reportsByProperty: { [key: string]: ConsolidatedReport },
    correlationId: string,
  ): Promise<void> {
    const logger = createCorrelatedLogger(correlationId, {
      operation: "process_opera_stat_only",
    });

    try {
      const rawStatText = this.extractRawText(statFile.originalContent);
      logger.debug("Parsing Opera stat-only file", {
        fileKey: statFile.fileKey,
        contentLength: rawStatText.length,
      });
      const statData = parseStatDmySeg(rawStatText);
      logger.debug("Opera stat-only file parsed", {
        fileKey: statFile.fileKey,
        segmentCount: statData.segments.length,
        totalRoomsOccupied: statData.totalRoomsOccupied,
      });
      const propertyConfigService = getPropertyConfigService();
      const propertyConfig =
        propertyConfigService.getPropertyConfigOrDefault(propertyId);

      const statJERecords = transformStatDmySegToStatJERecords(
        statData,
        propertyConfig,
      );

      if (statJERecords.length === 0) return;

      const reportKey = `${propertyId}|${folderDate}`;
      if (!reportsByProperty[reportKey]) {
        reportsByProperty[reportKey] = {
          propertyId,
          propertyName: propertyConfig.propertyName,
          reportDate: folderDate,
          totalFiles: 0,
          totalRecords: 0,
          data: [],
          summary: {
            processingTime: 0,
            errors: [],
            successfulFiles: 0,
            failedFiles: 0,
          },
        };
      }

      const report = reportsByProperty[reportKey];
      report.totalFiles++;
      report.totalRecords += statJERecords.length;
      report.data.push(...statJERecords.map((r) => ({ ...r, propertyId })));
      report.summary.successfulFiles++;

      logger.info("Opera stat-only processed", {
        propertyId,
        folderDate,
        statJERecords: statJERecords.length,
      });
    } catch (err) {
      logger.error("Failed to process Opera stat-only file", err as Error, {
        fileKey: statFile.fileKey,
      });
    }
  }

  /**
   * Load the Choice mapping from S3 only when at least one Choice Hotels file is
   * present in the current batch (avoids an unnecessary S3 call on non-Choice batches).
   */
  private async loadChoiceMappingIfNeeded(
    organizedFiles: OrganizedFiles,
    correlationId: string,
  ): Promise<ChoiceMapping | null> {
    const hasChoiceFiles = Object.values(organizedFiles).some((dateMap) =>
      Object.values(dateMap).some((files) =>
        files.some((f) => getChoiceFileType(f.filename) !== null),
      ),
    );

    if (!hasChoiceFiles) return null;

    return loadChoiceMapping(this.s3Client, this.mappingBucket, correlationId);
  }

  /**
   * Load HotelKey mappings for every property that has at least one HotelKey
   * file in this batch. Unlike Opera/Choice (a single shared mapping across
   * all properties), HotelKey resolves one mapping workbook PER PROPERTY —
   * see hotelkey-mapping-loader.ts doc comment for why: multiple properties
   * are expected on HotelKey over time, each with its own mapping workbook
   * under its own `hotelkey/{property-slug}/` S3 subfolder.
   */
  private async loadHotelKeyMappingsIfNeeded(
    organizedFiles: OrganizedFiles,
    correlationId: string,
  ): Promise<Map<string, HotelKeyMapping>> {
    const mappings = new Map<string, HotelKeyMapping>();

    for (const [propertyId, dateMap] of Object.entries(organizedFiles)) {
      const hasHotelKeyFiles = Object.values(dateMap).some((files) =>
        files.some((f) => getHotelKeyFileType(f.filename) !== null),
      );
      if (!hasHotelKeyFiles) continue;

      const mapping = await loadHotelKeyMapping(
        this.s3Client,
        this.mappingBucket,
        propertyId,
        correlationId,
      );
      if (mapping) mappings.set(propertyId, mapping);
    }

    return mappings;
  }

  /**
   * Process Choice Hotels journal-summary / hotel-statistics file pairs.
   *
   * For each property+date with Choice files:
   *   - Both present → full JE + StatJE output
   *   - Only hotel-statistics → StatJE only, missing-file notice for journal-summary
   *   - Only journal-summary → JE only, missing-file notice for hotel-statistics
   *
   * Results are merged directly into `reportsByProperty`.
   */
  private async processChoiceFilePairs(
    processedFiles: ProcessedFileData[],
    organizedFiles: OrganizedFiles,
    choiceMapping: ChoiceMapping | null,
    overrideEmails: string[],
    reportsByProperty: { [key: string]: ConsolidatedReport },
    skippedDuplicates: SkippedDuplicate[],
    missingChoiceFiles: MissingChoiceFile[],
    correlationId: string,
  ): Promise<void> {
    const logger = createCorrelatedLogger(correlationId, {
      operation: "process_choice_file_pairs",
    });

    const fileByKey = new Map<string, ProcessedFileData>(
      processedFiles.map((f) => [f.fileKey, f]),
    );

    for (const [propertyId, dateMap] of Object.entries(organizedFiles)) {
      for (const [folderDate, s3Files] of Object.entries(dateMap)) {
        const statsS3 = s3Files.find(
          (f) => getChoiceFileType(f.filename) === "hotel-statistics",
        );
        const journalS3 = s3Files.find(
          (f) => getChoiceFileType(f.filename) === "journal-summary",
        );

        if (!statsS3 && !journalS3) continue; // no Choice files this day

        const statsFile = statsS3 ? fileByKey.get(statsS3.key) : undefined;
        const journalFile = journalS3
          ? fileByKey.get(journalS3.key)
          : undefined;

        // Track missing files
        if (!statsS3) {
          missingChoiceFiles.push({
            propertyName: propertyId,
            folderDate,
            missingFileType: "hotel-statistics",
          });
        }
        if (!journalS3) {
          missingChoiceFiles.push({
            propertyName: propertyId,
            folderDate,
            missingFileType: "journal-summary",
          });
        }

        // Need the Hotel Statistics file to determine the business date
        if (!statsFile || statsFile.errors.length > 0) {
          logger.warn(
            "Choice Hotel Statistics file missing or failed — skipping StatJE generation",
            { propertyId, folderDate },
          );
          continue;
        }

        // Parse Hotel Statistics to get business date
        let statsData;
        try {
          const rawStats = this.extractRawText(statsFile.originalContent);
          statsData = parseHotelStats(rawStats);
          logger.debug("Choice Hotel Statistics parsed", {
            fileKey: statsFile.fileKey,
            businessDate: statsData.businessDate,
          });
        } catch (err) {
          logger.error(
            "Failed to parse Choice Hotel Statistics",
            err as Error,
            {
              fileKey: statsFile.fileKey,
            },
          );
          continue;
        }

        const businessDate = statsData.businessDate;
        const reportKey = `${propertyId}|${businessDate}`;

        // Duplicate detection
        const duplicateCheck = await this.duplicateDetector.checkIfProcessed(
          propertyId,
          businessDate,
          correlationId,
        );

        if (duplicateCheck.isAlreadyProcessed) {
          const senderEmail = await this.getSenderEmailFromMetadata(
            statsFile.fileKey,
            correlationId,
          );
          const isOverride =
            overrideEmails.length > 0 &&
            senderEmail !== null &&
            overrideEmails.includes(senderEmail.toLowerCase());

          if (!isOverride) {
            skippedDuplicates.push({
              propertyName: propertyId,
              businessDate,
              fileKey: statsFile.fileKey,
              reason: "already_processed",
            });
            continue;
          }
        }

        const propertyConfigService = getPropertyConfigService();
        const propertyConfig =
          propertyConfigService.getPropertyConfigOrDefault(propertyId);
        const mappingPropertyName = propertyConfig.choiceMappingName ?? "";

        // Build StatJE records from Hotel Statistics
        const statJERecords = choiceMapping
          ? transformHotelStatsToStatJERecords(statsData, choiceMapping)
          : [];

        // Build JE records from Journal Summary (if available)
        const jeRecords: ReturnType<typeof transformJournalSummaryToJERecords> =
          [];
        if (journalFile && journalFile.errors.length === 0) {
          try {
            const rawJournal = this.extractRawText(journalFile.originalContent);
            const journalData = parseJournalSummary(rawJournal);
            logger.debug("Choice Journal Summary parsed", {
              fileKey: journalFile.fileKey,
              transactionCount: journalData.transactions.length,
            });
            if (choiceMapping) {
              jeRecords.push(
                ...transformJournalSummaryToJERecords(
                  journalData,
                  choiceMapping,
                  mappingPropertyName,
                ),
              );
            }
          } catch (err) {
            logger.error(
              "Failed to parse Choice Journal Summary",
              err as Error,
              {
                fileKey: journalFile.fileKey,
              },
            );
          }
        }

        const allRecords = [
          ...jeRecords.map((r) => ({ ...r, propertyId })),
          ...statJERecords.map((r) => ({ ...r, propertyId })),
        ];

        if (allRecords.length > 0) {
          if (!reportsByProperty[reportKey]) {
            reportsByProperty[reportKey] = {
              propertyId,
              propertyName: propertyConfig.propertyName,
              reportDate: businessDate,
              totalFiles: 0,
              totalRecords: 0,
              data: [],
              summary: {
                processingTime: 0,
                errors: [],
                successfulFiles: 0,
                failedFiles: 0,
              },
            };
          }

          const report = reportsByProperty[reportKey];
          report.totalFiles += (statsFile ? 1 : 0) + (journalFile ? 1 : 0);
          report.totalRecords += allRecords.length;
          report.data.push(...allRecords);
          report.summary.successfulFiles +=
            (statsFile ? 1 : 0) + (journalFile ? 1 : 0);

          logger.info("Choice Hotels file pair processed", {
            propertyId,
            businessDate,
            jeRecords: jeRecords.length,
            statJERecords: statJERecords.length,
          });
        }
      }
    }
  }

  /**
   * Process HotelKey "...-final-audit.csv" files.
   *
   * Unlike Opera/Choice, HotelKey sends exactly ONE combined file per
   * property per day (both JE and StatJE data in the same CSV), so there's
   * no "pair matching" or "missing file" concept to track here — either the
   * file is present for a given property+date, or there's nothing to do.
   *
   * The business date comes from the FILENAME (one day before the embedded
   * date, per the hotel's own confirmation — see parseHotelKeyBusinessDate),
   * not from the file's content, since no date is embedded anywhere in the
   * report body itself.
   *
   * Results are merged directly into `reportsByProperty`.
   */
  private async processHotelKeyFiles(
    processedFiles: ProcessedFileData[],
    organizedFiles: OrganizedFiles,
    hotelKeyMappings: Map<string, HotelKeyMapping>,
    overrideEmails: string[],
    reportsByProperty: { [key: string]: ConsolidatedReport },
    skippedDuplicates: SkippedDuplicate[],
    correlationId: string,
  ): Promise<void> {
    const logger = createCorrelatedLogger(correlationId, {
      operation: "process_hotelkey_files",
    });

    const fileByKey = new Map<string, ProcessedFileData>(
      processedFiles.map((f) => [f.fileKey, f]),
    );
    const handledReportKeys = new Set<string>();

    for (const [propertyId, dateMap] of Object.entries(organizedFiles)) {
      for (const [folderDate, s3Files] of Object.entries(dateMap)) {
        // A folder can hold many HotelKey files for one property (e.g. a
        // multi-day backfill sent in one go), each for a different business
        // date — process all of them, not just the first.
        const hotelKeyS3Files = s3Files.filter(
          (f) => getHotelKeyFileType(f.filename) !== null,
        );

        for (const hotelKeyS3 of hotelKeyS3Files) {
          const hotelKeyFile = fileByKey.get(hotelKeyS3.key);
          if (!hotelKeyFile) {
            // Not in processedFiles: removed by post-parse duplicate detection
            // (same property + business date sent more than once in this run).
            logger.debug(
              "HotelKey file not in processed set (removed as in-run duplicate) — skipping",
              { propertyId, folderDate, fileKey: hotelKeyS3.key },
            );
            continue;
          }
          if (hotelKeyFile.errors.length > 0) {
            logger.warn("HotelKey file failed to parse — skipping", {
              propertyId,
              folderDate,
              fileKey: hotelKeyS3.key,
            });
            continue;
          }

          const parsedBusinessDate = parseHotelKeyBusinessDate(
            hotelKeyS3.filename,
          );
          const businessDate = parsedBusinessDate ?? folderDate;
          if (!parsedBusinessDate) {
            logger.warn(
              "Could not parse business date from HotelKey filename — falling back to folder date",
              { propertyId, filename: hotelKeyS3.filename, folderDate },
            );
          }

          const reportKey = `${propertyId}|${businessDate}`;

          // Guard against the same property+date being added twice in one run
          // (would double-count records in the consolidated report).
          if (handledReportKeys.has(reportKey)) {
            logger.debug(
              "HotelKey report already handled in this run — skipping",
              {
                propertyId,
                businessDate,
                fileKey: hotelKeyS3.key,
              },
            );
            continue;
          }

          // Duplicate detection
          const duplicateCheck = await this.duplicateDetector.checkIfProcessed(
            propertyId,
            businessDate,
            correlationId,
          );

          if (duplicateCheck.isAlreadyProcessed) {
            const senderEmail = await this.getSenderEmailFromMetadata(
              hotelKeyFile.fileKey,
              correlationId,
            );
            const isOverride =
              overrideEmails.length > 0 &&
              senderEmail !== null &&
              overrideEmails.includes(senderEmail.toLowerCase());

            if (!isOverride) {
              skippedDuplicates.push({
                propertyName: propertyId,
                businessDate,
                fileKey: hotelKeyFile.fileKey,
                reason: "already_processed",
              });
              continue;
            }
          }

          const mapping = hotelKeyMappings.get(propertyId);
          if (!mapping) {
            logger.warn("No HotelKey mapping loaded for property — skipping", {
              propertyId,
              folderDate,
            });
            continue;
          }

          let report;
          try {
            const rawText = this.extractRawText(hotelKeyFile.originalContent);
            report = parseHotelKeyReport(rawText);
          } catch (err) {
            logger.error("Failed to parse HotelKey report", err as Error, {
              fileKey: hotelKeyFile.fileKey,
            });
            continue;
          }

          const jeRecords = transformHotelKeyReportToJERecords(
            report,
            mapping,
            correlationId,
          );
          const statJERecords = transformHotelKeyReportToStatJERecords(
            report,
            mapping,
            correlationId,
          );

          const allRecords = [
            ...jeRecords.map((r) => ({ ...r, propertyId })),
            ...statJERecords.map((r) => ({ ...r, propertyId })),
          ];

          if (allRecords.length === 0) continue;

          const propertyConfigService = getPropertyConfigService();
          const propertyConfig =
            propertyConfigService.getPropertyConfigOrDefault(propertyId);

          if (!reportsByProperty[reportKey]) {
            reportsByProperty[reportKey] = {
              propertyId,
              propertyName: propertyConfig.propertyName,
              reportDate: businessDate,
              totalFiles: 0,
              totalRecords: 0,
              data: [],
              summary: {
                processingTime: 0,
                errors: [],
                successfulFiles: 0,
                failedFiles: 0,
              },
            };
          }

          const reportEntry = reportsByProperty[reportKey];
          reportEntry.totalFiles += 1;
          reportEntry.totalRecords += allRecords.length;
          reportEntry.data.push(...allRecords);
          reportEntry.summary.successfulFiles += 1;
          handledReportKeys.add(reportKey);

          logger.info("HotelKey file processed", {
            propertyId,
            businessDate,
            jeRecords: jeRecords.length,
            statJERecords: statJERecords.length,
          });
        }
      }
    }
  }

  /**
   * Helper method to load VisualMatrix mapping configuration
   */
  private async loadVisualMatrixMapping(
    correlationId: string,
  ): Promise<VisualMatrixData | null> {
    try {
      // Find the most recent VisualMatrix mapping file
      const listResult = await retryS3Operation(
        () =>
          this.s3Client.send(
            new ListObjectsV2Command({
              Bucket: this.mappingBucket,
              Prefix: "",
            }),
          ),
        correlationId,
        "list_mapping_files",
        {
          maxRetries: 3,
          baseDelay: 1000,
        },
      );

      const mappingFiles = (listResult.Contents || [])
        .filter(
          (obj) =>
            // Exclude Opera, Choice, and HotelKey mapping files (under their respective prefixes)
            !obj.Key?.startsWith("opera/") &&
            !obj.Key?.startsWith("choice/") &&
            !obj.Key?.startsWith("hotelkey/") &&
            (obj.Key?.toLowerCase().endsWith(".xlsx") ||
              obj.Key?.toLowerCase().endsWith(".xls") ||
              obj.Key?.toLowerCase().endsWith(".csv")), // Also support CSV files that are actually Excel
        )
        .sort(
          (a, b) =>
            (b.LastModified?.getTime() || 0) - (a.LastModified?.getTime() || 0),
        );

      if (mappingFiles.length === 0) {
        const logger = createCorrelatedLogger(correlationId, {
          operation: "load_visual_matrix_mapping",
        });
        logger.warn("No mapping files found in S3 bucket", {
          bucket: this.mappingBucket,
        });
        return null;
      }

      // Download and parse the most recent VisualMatrix mapping file
      const mappingFileBuffer = await this.downloadFileFromS3(
        mappingFiles[0].Key!,
        correlationId,
        this.mappingBucket,
      );

      const logger = createCorrelatedLogger(correlationId, {
        operation: "load_visual_matrix_mapping",
      });

      logger.info("Loading VisualMatrix mapping file", {
        fileName: mappingFiles[0].Key,
        fileSize: mappingFileBuffer.length,
      });

      const visualMatrixParser = new VisualMatrixParser();
      const parseResult = await visualMatrixParser.parseFromBuffer(
        mappingFileBuffer,
        mappingFiles[0].Key!,
      );

      if (parseResult.success && parseResult.data) {
        const data = parseResult.data as unknown as VisualMatrixData;
        logger.info("Successfully loaded VisualMatrix mapping", {
          totalMappings: data.metadata.totalMappings,
          uniqueSourceCodes: data.metadata.uniqueSourceCodes,
          uniqueTargetCodes: data.metadata.uniqueTargetCodes,
          hasPropertySpecificMappings:
            data.metadata.hasPropertySpecificMappings,
        });
        return data;
      }

      const errorMessage =
        parseResult.error?.message || "Unknown parsing error";
      logger.error(
        "Failed to parse VisualMatrix mapping file",
        new Error(errorMessage),
        {
          fileName: mappingFiles[0].Key,
          parseSuccess: parseResult.success,
        },
      );

      return null;
    } catch (error) {
      const logger = createCorrelatedLogger(correlationId, {
        operation: "load_visual_matrix_mapping",
      });

      logger.error("Failed to load VisualMatrix mapping", error as Error);
      return null;
    }
  }

  /**
   * Helper method to generate separate JE and StatJE CSV reports from all property data
   */
  private async generateSeparateCSVReports(
    reports: ConsolidatedReport[],
    correlationId: string,
  ): Promise<{ jeContent: string; statJEContent: string }> {
    if (reports.length === 0) {
      return {
        jeContent: "No data available\n",
        statJEContent: "No data available\n",
      };
    }

    // Convert ConsolidatedReport[] to TransformedData[] format expected by generators
    const transformedDataArray: any[] = [];

    for (const report of reports) {
      if (report.data && report.data.length > 0) {
        const transformedData = {
          propertyId: report.propertyId,
          propertyName: report.propertyName || report.propertyId, // Use extracted property name
          reportDate: report.reportDate,
          records: report.data.map((record: any) => ({
            sourceCode: record.sourceCode || "",
            sourceDescription: record.sourceDescription || "",
            sourceAmount: record.sourceAmount || 0,
            targetCode: record.targetCode || "",
            targetDescription: record.targetDescription || "",
            mappedAmount: record.mappedAmount || record.sourceAmount || 0,
            paymentMethod: record.paymentMethod || "",
            originalLine: record.originalLine || "",
          })),
        };
        transformedDataArray.push(transformedData);
      }
    }

    if (transformedDataArray.length === 0) {
      return {
        jeContent: "No data available\n",
        statJEContent: "No data available\n",
      };
    }

    // Use the new separate generators
    const jeGenerator = new JournalEntryGenerator();
    const statJEGenerator = new StatisticalEntryGenerator();

    try {
      const jeContent = await jeGenerator.generateJournalEntryCSV(
        transformedDataArray,
        correlationId,
      );
      const statJEContent = await statJEGenerator.generateStatisticalEntryCSV(
        transformedDataArray,
        correlationId,
      );

      return { jeContent, statJEContent };
    } catch (error) {
      const logger = createCorrelatedLogger(correlationId);
      logger.error(
        "Failed to generate separate JE/StatJE CSV",
        error as Error,
        {
          correlationId,
          reportCount: reports.length,
        },
      );
      return {
        jeContent: "Error generating JE CSV report\n",
        statJEContent: "Error generating StatJE CSV report\n",
      };
    }
  }

  /**
   * Build property details array from transformed data
   * Used for email summary with per-property breakdown
   */
  buildPropertyDetails(
    transformedData: Array<{
      propertyId: string;
      propertyName: string;
      reportDate: string;
      data?: Array<{ targetCode?: string; sourceCode?: string }>;
    }>,
  ): PropertyDetail[] {
    return transformedData.map((report) => {
      const jeCount = (report.data || []).filter((record) => {
        const code = record.targetCode || record.sourceCode || "";
        return !code.startsWith("90");
      }).length;

      const statJECount = (report.data || []).filter((record) => {
        const code = record.targetCode || record.sourceCode || "";
        return code.startsWith("90");
      }).length;

      return {
        propertyName: report.propertyName || report.propertyId,
        businessDate: report.reportDate,
        jeRecordCount: jeCount,
        statJERecordCount: statJECount,
      };
    });
  }

  /**
   * Calculate date range string from array of dates
   * Returns undefined if only one unique date
   */
  calculateDateRange(dates: string[]): string | undefined {
    const uniqueDates = [...new Set(dates)].sort();
    if (uniqueDates.length <= 1) {
      return undefined;
    }
    const formatDate = (d: string) => {
      const [year, month, day] = d.split("-");
      return `${month}/${day}/${year}`;
    };
    return `${formatDate(uniqueDates[0])} - ${formatDate(uniqueDates[uniqueDates.length - 1])}`;
  }

  /**
   * Resend email for existing reports without reprocessing files.
   * Looks for existing JE and StatJE reports in S3 for the given date and sends them.
   *
   * @param targetDate - Date to resend reports for (YYYY-MM-DD format)
   * @param correlationId - Correlation ID for logging
   * @returns Processing result
   */
  async resendEmailForDate(
    targetDate: string,
    correlationId: string,
  ): Promise<FileProcessingResult> {
    const startTime = Date.now();
    const logger = createCorrelatedLogger(correlationId, {
      operation: "resend_email",
    });

    logger.info("Starting email resend for existing reports", {
      targetDate,
      operation: "resend_email_start",
    });

    try {
      // Calculate the report folder date (reports are stored in folder for the day AFTER the business date)
      // e.g., reports for 2026-01-13 are in folder 2026-01-14
      const businessDate = new Date(targetDate);
      const reportFolderDate = new Date(businessDate);
      reportFolderDate.setDate(reportFolderDate.getDate() + 1);
      const reportFolderDateStr = reportFolderDate.toISOString().split("T")[0];

      // Construct expected report keys
      const jeReportKey = `reports/${reportFolderDateStr}/${targetDate}_JE.csv`;
      const statJEReportKey = `reports/${reportFolderDateStr}/${targetDate}_StatJE.csv`;

      logger.info("Looking for existing reports", {
        jeReportKey,
        statJEReportKey,
        operation: "check_existing_reports",
      });

      // Verify reports exist in S3
      const headCommand = new HeadObjectCommand({
        Bucket: this.processedBucket,
        Key: jeReportKey,
      });

      try {
        await this.s3Client.send(headCommand);
      } catch {
        logger.error(
          "JE report not found in S3",
          new Error("Report not found"),
          {
            jeReportKey,
            operation: "report_not_found",
          },
        );
        return {
          statusCode: 404,
          message: `Reports not found for date ${targetDate}. Expected: ${jeReportKey}`,
          processedFiles: 0,
          timestamp: new Date().toISOString(),
          summary: {
            filesFound: 0,
            propertiesProcessed: [],
            processingTimeMs: Date.now() - startTime,
            reportsGenerated: 0,
            skippedDuplicates: [],

            missingOperaFiles: [],
            missingChoiceFiles: [],
          },
        };
      }

      // Build a simple summary for the email
      const summary = {
        reportDate: targetDate,
        totalProperties: 0,
        propertyNames: [] as string[],
        totalFiles: 0,
        totalJERecords: 0,
        totalStatJERecords: 0,
        processingTimeMs: Date.now() - startTime,
        errors: [] as string[],
      };

      // Send the email
      await this.emailSender.sendReportEmail(
        jeReportKey,
        statJEReportKey,
        summary,
        correlationId,
      );

      logger.info("Email resent successfully", {
        targetDate,
        jeReportKey,
        statJEReportKey,
        processingTimeMs: Date.now() - startTime,
        operation: "resend_email_success",
      });

      return {
        statusCode: 200,
        message: `Email resent successfully for reports from ${targetDate}`,
        processedFiles: 0,
        timestamp: new Date().toISOString(),
        summary: {
          filesFound: 0,
          propertiesProcessed: [],
          processingTimeMs: Date.now() - startTime,
          reportsGenerated: 2,
          skippedDuplicates: [],

          missingOperaFiles: [],
          missingChoiceFiles: [],
        },
      };
    } catch (error) {
      logger.error("Failed to resend email", error as Error, {
        targetDate,
        operation: "resend_email_error",
      });

      return {
        statusCode: 500,
        message: `Failed to resend email: ${(error as Error).message}`,
        processedFiles: 0,
        timestamp: new Date().toISOString(),
        summary: {
          filesFound: 0,
          propertiesProcessed: [],
          processingTimeMs: Date.now() - startTime,
          reportsGenerated: 0,
          skippedDuplicates: [],

          missingOperaFiles: [],
          missingChoiceFiles: [],
        },
      };
    }
  }

  /**
   * Reprocess files for a specific business date.
   * Queries multiple folder dates, parses each file to extract the business date,
   * and filters to only process files matching the specified business date.
   *
   * @param businessDate - Business date to reprocess (YYYY-MM-DD format)
   * @param correlationId - Correlation ID for logging
   * @returns Processing result
   */
  async reprocessBusinessDate(
    businessDate: string,
    correlationId: string,
  ): Promise<FileProcessingResult> {
    const startTime = Date.now();
    const logger = createCorrelatedLogger(correlationId, {
      operation: "reprocess_business_date",
    });

    logger.info("Starting business date reprocessing", {
      businessDate,
      operation: "reprocess_business_date_start",
    });

    try {
      // Query files from multiple folder dates to catch all files for this business date
      // Files for business date X could be received on X (same-day senders) or X+1 (next-day senders)
      const folderDates = this.getFolderDatesToQuery(businessDate);
      logger.info("Querying folder dates", {
        businessDate,
        folderDates,
        operation: "query_folder_dates",
      });

      // Collect all files from the folder dates
      const allFiles: S3FileInfo[] = [];
      for (const folderDate of folderDates) {
        const files = await this.getFilesFromTargetDate(
          folderDate,
          correlationId,
        );
        allFiles.push(...files);
      }

      logger.info("Found files across folder dates", {
        businessDate,
        totalFiles: allFiles.length,
        operation: "files_found",
      });

      if (allFiles.length === 0) {
        return {
          statusCode: 200,
          message: `No files found for business date ${businessDate}`,
          processedFiles: 0,
          timestamp: new Date().toISOString(),
          summary: {
            filesFound: 0,
            propertiesProcessed: [],
            processingTimeMs: Date.now() - startTime,
            reportsGenerated: 0,
            skippedDuplicates: [],

            missingOperaFiles: [],
            missingChoiceFiles: [],
          },
        };
      }

      // Download and parse each file to extract business date, filter to matching files
      const matchingFiles: ProcessedFileData[] = [];
      for (const file of allFiles) {
        const processedFile = await this.downloadAndParseFile(
          file,
          correlationId,
        );
        if (processedFile) {
          // Extract business date from parsed content
          try {
            const parsedData = JSON.parse(processedFile.originalContent);
            const fileBusinessDate = parsedData.businessDate;
            if (fileBusinessDate === businessDate) {
              matchingFiles.push(processedFile);
              logger.info("File matches business date", {
                fileKey: file.key,
                fileBusinessDate,
                businessDate,
                operation: "file_matched",
              });
            } else {
              logger.info("File does not match business date, skipping", {
                fileKey: file.key,
                fileBusinessDate,
                businessDate,
                operation: "file_skipped",
              });
            }
          } catch {
            logger.warn("Could not extract business date from file", {
              fileKey: file.key,
              operation: "business_date_extraction_failed",
            });
          }
        }
      }

      logger.info("Filtered files by business date", {
        businessDate,
        totalFiles: allFiles.length,
        matchingFiles: matchingFiles.length,
        operation: "files_filtered",
      });

      if (matchingFiles.length === 0) {
        return {
          statusCode: 200,
          message: `No files found matching business date ${businessDate}`,
          processedFiles: 0,
          timestamp: new Date().toISOString(),
          summary: {
            filesFound: allFiles.length,
            propertiesProcessed: [],
            processingTimeMs: Date.now() - startTime,
            reportsGenerated: 0,
            skippedDuplicates: [],

            missingOperaFiles: [],
            missingChoiceFiles: [],
          },
        };
      }

      /* c8 ignore start - success path reuses already-tested components */
      // Load VisualMatrix mapping data
      const visualMatrixData =
        await this.loadVisualMatrixMapping(correlationId);

      // Apply account code mappings and transformations
      // reprocessBusinessDate uses an empty organizedFiles since files are already parsed
      const { reports: consolidatedReports } =
        await this.applyAccountCodeMappings(
          matchingFiles,
          {},
          correlationId,
          visualMatrixData,
        );

      // Generate CSV reports
      const { jeContent, statJEContent } =
        await this.generateSeparateCSVReports(
          consolidatedReports,
          correlationId,
        );

      // Save reports to S3
      const today = new Date().toISOString().split("T")[0];
      const jeKey = `reports/${today}/${businessDate}_JE.csv`;
      const statJEKey = `reports/${today}/${businessDate}_StatJE.csv`;

      await retryS3Operation(
        () =>
          this.s3Client.send(
            new PutObjectCommand({
              Bucket: this.processedBucket,
              Key: jeKey,
              Body: jeContent,
              ContentType: "text/csv",
            }),
          ),
        correlationId,
        "save_je_report",
      );
      await retryS3Operation(
        () =>
          this.s3Client.send(
            new PutObjectCommand({
              Bucket: this.processedBucket,
              Key: statJEKey,
              Body: statJEContent,
              ContentType: "text/csv",
            }),
          ),
        correlationId,
        "save_statje_report",
      );

      // Build property details for email
      const propertyDetails = this.buildPropertyDetails(
        consolidatedReports as Array<{
          propertyId: string;
          propertyName: string;
          reportDate: string;
          data?: Array<{ targetCode?: string; sourceCode?: string }>;
        }>,
      );
      const reportDates = consolidatedReports.map((r) => r.reportDate);
      const dateRange = this.calculateDateRange(reportDates);

      // Count records
      let totalJERecords = 0;
      let totalStatJERecords = 0;
      for (const report of consolidatedReports) {
        if (report.data) {
          for (const record of report.data as Array<{ targetCode?: string }>) {
            if (
              record.targetCode &&
              !record.targetCode.startsWith("STAT-") &&
              record.targetCode !== "EXCLUDE"
            ) {
              totalJERecords++;
            }
            if (record.targetCode && record.targetCode.startsWith("STAT-")) {
              totalStatJERecords++;
            }
          }
        }
      }

      // Build summary and send email
      const propertiesProcessed = [
        ...new Set(matchingFiles.map((f) => f.propertyId)),
      ];
      const summary = {
        reportDate: businessDate,
        dateRange,
        totalProperties: propertiesProcessed.length,
        propertyNames: propertiesProcessed,
        totalFiles: matchingFiles.length,
        totalJERecords,
        totalStatJERecords,
        processingTimeMs: Date.now() - startTime,
        errors: [] as string[],
        propertyDetails,
      };

      await this.emailSender.sendReportEmail(
        jeKey,
        statJEKey,
        summary,
        correlationId,
      );

      logger.info("Business date reprocessing completed", {
        businessDate,
        filesProcessed: matchingFiles.length,
        propertiesProcessed,
        jeKey,
        statJEKey,
        processingTimeMs: Date.now() - startTime,
        operation: "reprocess_business_date_complete",
      });

      return {
        statusCode: 200,
        message: `Reprocessed ${matchingFiles.length} files for business date ${businessDate}`,
        processedFiles: matchingFiles.length,
        timestamp: new Date().toISOString(),
        summary: {
          filesFound: allFiles.length,
          propertiesProcessed,
          processingTimeMs: Date.now() - startTime,
          reportsGenerated: 2,
          skippedDuplicates: [],

          missingOperaFiles: [],
          missingChoiceFiles: [],
        },
      };
      /* c8 ignore stop */
    } catch (error) {
      logger.error("Failed to reprocess business date", error as Error, {
        businessDate,
        operation: "reprocess_business_date_error",
      });

      return {
        statusCode: 500,
        message: `Failed to reprocess business date: ${(error as Error).message}`,
        processedFiles: 0,
        timestamp: new Date().toISOString(),
        summary: {
          filesFound: 0,
          propertiesProcessed: [],
          processingTimeMs: Date.now() - startTime,
          reportsGenerated: 0,
          skippedDuplicates: [],

          missingOperaFiles: [],
          missingChoiceFiles: [],
        },
      };
    }
  }

  /**
   * Get the folder dates to query for a given business date.
   * Returns the business date itself and the next day (to catch both same-day and next-day senders).
   */
  private getFolderDatesToQuery(businessDate: string): string[] {
    const date = new Date(businessDate);
    const nextDay = new Date(date);
    nextDay.setDate(nextDay.getDate() + 1);

    return [businessDate, nextDay.toISOString().split("T")[0]];
  }
}

/**
 * AWS Lambda handler function for processing files
 *
 * This function is triggered by EventBridge on a schedule to process
 * accumulated files and generate reports.
 *
 * @param event - EventBridge event containing processing instructions
 * @param context - Lambda context for tracking and timeout information
 * @returns Promise resolving to processing result
 */
export const handler = async (
  event: EventBridgeEvent<string, FileProcessingEvent>,
  context: Context,
): Promise<FileProcessingResult> => {
  // Generate correlation ID for request tracking
  const correlationId = generateCorrelationId();
  const logger = createCorrelatedLogger(correlationId, {
    requestId: context.awsRequestId,
    functionName: context.functionName,
    operation: "file_processing_handler",
  });

  logger.info("File processor Lambda invoked", {
    eventType: event["detail-type"],
    source: event.source,
    eventDetail: event.detail,
    remainingTimeMs: context.getRemainingTimeInMillis(),
  });

  const { detail } = event;
  const {
    processingType,
    environment,
    timestamp,
    targetDate,
    resendEmail,
    businessDate,
  } = detail;

  logger.info("Starting file processing handler", {
    processingType,
    environment,
    scheduledTimestamp: timestamp,
    targetDate: targetDate || "last-24-hours",
    resendEmail: resendEmail || false,
    businessDate: businessDate || "none",
    operation: "handler_start",
  });

  try {
    // Create file processor instance
    const processor = new FileProcessor();

    // If resendEmail is true, skip processing and just send email for existing reports
    if (resendEmail && targetDate) {
      logger.info("Resend email mode - skipping file processing", {
        targetDate,
        operation: "resend_email_mode",
      });
      const result = await processor.resendEmailForDate(
        targetDate,
        correlationId,
      );
      return result;
    }

    // If businessDate is set, reprocess files for that specific business date
    if (businessDate) {
      logger.info("Business date reprocess mode", {
        businessDate,
        operation: "business_date_reprocess_mode",
      });
      const result = await processor.reprocessBusinessDate(
        businessDate,
        correlationId,
      );
      return result;
    }

    // Normal processing
    const result = await processor.processFiles(
      processingType,
      correlationId,
      targetDate,
    );

    logger.info("File processing handler completed successfully", {
      statusCode: result.statusCode,
      processedFiles: result.processedFiles,
      processingTimeMs: result.summary.processingTimeMs,
      operation: "handler_success",
    });

    return result;
    /* c8 ignore start - handler-level error catch only triggers if FileProcessor constructor fails */
  } catch (error) {
    logger.error("File processing handler failed", error as Error, {
      operation: "handler_error",
      remainingTimeMs: context.getRemainingTimeInMillis(),
    });

    // Return error result instead of throwing to avoid DLQ
    return {
      statusCode: 500,
      message: `File processing handler failed: ${(error as Error).message}`,
      processedFiles: 0,
      timestamp: new Date().toISOString(),
      summary: {
        filesFound: 0,
        propertiesProcessed: [],
        processingTimeMs: 0,
        reportsGenerated: 0,
        skippedDuplicates: [],
        missingOperaFiles: [],
        missingChoiceFiles: [],
      },
    };
  }
  /* c8 ignore stop */
};

/**
 * Determine whether a filename is an Opera file and what type it is.
 * Returns "trial_balance", "stat_dmy_seg", or null.
 */
export function getOperaFileType(
  filenameOrKey: string,
): "trial_balance" | "stat_dmy_seg" | null {
  // Use only the final filename component (handles full S3 keys)
  const name = filenameOrKey.split("/").pop() ?? filenameOrKey;
  if (/^trial_balance.*\.txt$/i.test(name)) return "trial_balance";
  if (/^stat_dmy_seg.*\.txt$/i.test(name)) return "stat_dmy_seg";
  return null;
}

/**
 * Determine whether a filename is a Choice Hotels file and what type it is.
 * Returns "hotel-statistics", "journal-summary", or null.
 *
 * Expected filenames (after ZIP extraction):
 *   Hotel Statistics_YYYY-MM-DD.csv  → "hotel-statistics"
 *   Hotel Journal Summary_YYYY-MM-DD.csv → "journal-summary"
 *
 * Note: the email-processor's sanitizeFilename() replaces spaces with
 * underscores before storing files in S3 (e.g. "Hotel Statistics_..."
 * becomes "Hotel_Statistics_..."), so both the space and underscore
 * separators must be matched here.
 */
export function getChoiceFileType(
  filenameOrKey: string,
): "hotel-statistics" | "journal-summary" | null {
  const name = filenameOrKey.split("/").pop() ?? filenameOrKey;
  if (/^hotel[ _]statistics_.*\.csv$/i.test(name)) return "hotel-statistics";
  if (/^hotel[ _]journal[ _]summary_.*\.csv$/i.test(name))
    return "journal-summary";
  return null;
}

/**
 * Determine whether a filename is a HotelKey "final audit" report.
 * Returns "final-audit" or null.
 *
 * Expected filename (as sent by the PMS, generation-date-prefixed):
 *   "Nov 10, 2026-HSAOR-Holiday Inn Express and Suites Ashland-final-audit.csv"
 *
 * The email-processor's sanitizeFilename() replaces every non-alphanumeric/
 * dot/dash/underscore character with "_" and then collapses runs of 2+
 * underscores into one, so by the time this is checked in S3 the real name
 * is e.g. "Nov_10_2026-HSAOR-Holiday_Inn_Express_and_Suites_Ashland-final-audit.csv".
 *
 * The email-processor then also inserts an 8-character unique ID before the
 * extension (addUniqueIdentifier), so the name actually stored in S3 — and
 * checked here — is e.g.
 * "Nov_10_2026-HSAOR-Holiday_Inn_Express_and_Suites_Ashland-final-audit_3509012b.csv".
 * A browser-style copy suffix such as " (1)" can also appear before the ID
 * (becoming "_1_"). Matching is therefore intentionally loose: "-final-audit"
 * followed by anything, then ".csv". Missing the unique-ID suffix once caused
 * HotelKey files to be treated as Visual Matrix files and silently skipped.
 */
export function getHotelKeyFileType(
  filenameOrKey: string,
): "final-audit" | null {
  const name = filenameOrKey.split("/").pop() ?? filenameOrKey;
  if (/-final-audit.*\.csv$/i.test(name)) return "final-audit";
  return null;
}

/**
 * GL account for the Visual Matrix "Total Rooms" StatJE line.
 *
 * Same account number Opera/Choice use for their "Rooms Available" line
 * (90009-789) — the hotels' own mapping update (see property-config.ts
 * roomsAvailable doc comment) specified this exact code with the label
 * "Total Rooms" rather than "Rooms Available" for Visual Matrix properties.
 */
export const VM_TOTAL_ROOMS_ACCOUNT = {
  code: "90009-789",
  name: "Total Rooms",
} as const;

/**
 * Build the static "Total Rooms" StatJE record for a Visual Matrix property.
 *
 * Visual Matrix PDFs do contain a line literally called "Total Rooms", but
 * its value is an occupancy-tied daily statistic (verified identical to the
 * "Occupied" line on real reports — e.g. Occupied ÷ Occupancy% reliably
 * reproduces the hotel's true room count, while the PDF's own "Total Rooms"
 * line does not), not the hotel's actual room inventory. So, same as Opera's
 * roomsAvailable, this value must come from property-config.ts rather than
 * from mapping the PDF's "Total Rooms" line — which is intentionally left
 * unmapped (no Acct Code) in the Visual Matrix mapping workbook for exactly
 * this reason.
 *
 * @param propertyConfig - Property configuration (must have roomsAvailable set)
 * @param propertyId - File-level property identifier, for consistency with
 *   other VisualMatrix mapped records
 * @returns A mapped record ready to merge into the property's StatJE output,
 *   or null when the property has no roomsAvailable configured yet
 */
export function buildVisualMatrixTotalRoomsRecord(
  propertyConfig: PropertyConfig,
  propertyId: string,
): Record<string, unknown> | null {
  if (!propertyConfig.roomsAvailable) {
    return null;
  }

  return {
    sourceCode: "Total Rooms",
    sourceDescription: "Total Rooms",
    sourceAmount: propertyConfig.roomsAvailable,
    targetCode: VM_TOTAL_ROOMS_ACCOUNT.code,
    targetDescription: VM_TOTAL_ROOMS_ACCOUNT.name,
    mappedAmount: propertyConfig.roomsAvailable,
    propertyId,
    processingDate: new Date().toISOString(),
  };
}
