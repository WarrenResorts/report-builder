import { describe, it, expect, vi, beforeEach, Mock } from "vitest";
import {
  handler,
  FileProcessingEvent,
  FileProcessor,
  getOperaFileType,
  getChoiceFileType,
  getHotelKeyFileType,
  buildVisualMatrixTotalRoomsRecord,
  VM_TOTAL_ROOMS_ACCOUNT,
} from "./file-processor";
import type { PropertyConfig } from "../config/property-config";
import { EventBridgeEvent, Context } from "aws-lambda";
import { S3Client } from "@aws-sdk/client-s3";
import { ParameterStoreConfig } from "../config/parameter-store";
import ExcelJS from "exceljs";

// Import types for testing
interface ConsolidatedReport {
  propertyId: string;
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

// Mock dependencies
vi.mock("@aws-sdk/client-s3");
vi.mock("../config/parameter-store");
vi.mock("../config/environment", () => ({
  environmentConfig: {
    environment: "test",
    awsRegion: "us-east-1",
    awsAccount: "",
  },
}));
vi.mock("../utils/retry");
vi.mock("../processors/duplicate-detector", () => ({
  DuplicateDetector: vi.fn().mockImplementation(function () {
    return {
      checkIfProcessed: vi.fn().mockResolvedValue({
        isAlreadyProcessed: false,
        markerKey: "test-marker",
      }),
      markAsProcessed: vi.fn().mockResolvedValue(undefined),
    };
  }),
}));

const mockS3Client = {
  send: vi.fn(),
};

const mockParameterStore = {
  getPropertyMapping: vi.fn(),
  getOverrideEmails: vi.fn().mockResolvedValue([]),
};

// Mock constructors
(S3Client as Mock).mockImplementation(function () {
  return mockS3Client;
});
(ParameterStoreConfig as Mock).mockImplementation(function () {
  return mockParameterStore;
});

// Mock retry utility
vi.mock("../utils/retry", () => ({
  retryS3Operation: vi.fn(),
}));

import { retryS3Operation } from "../utils/retry";
const mockRetryS3Operation = retryS3Operation as Mock;

// Helper function to create mock Lambda context
const createMockLambdaContext = (): Context => ({
  callbackWaitsForEmptyEventLoop: false,
  functionName: "file-processor",
  functionVersion: "1",
  invokedFunctionArn:
    "arn:aws:lambda:us-east-1:123456789012:function:file-processor",
  memoryLimitInMB: "512",
  awsRequestId: "test-request-id",
  logGroupName: "/aws/lambda/file-processor",
  logStreamName: "test-stream",
  getRemainingTimeInMillis: vi.fn().mockReturnValue(30000),
  done: vi.fn(),
  fail: vi.fn(),
  succeed: vi.fn(),
});

// Helper function to create mock EventBridge event
const createMockEventBridgeEvent = (
  processingType: "daily-batch" | "weekly-report" = "daily-batch",
  targetDate?: string,
  resendEmail?: boolean,
  businessDate?: string,
): EventBridgeEvent<string, FileProcessingEvent> => ({
  version: "0",
  id: "test-event-id",
  "detail-type": "Scheduled Event",
  source: "aws.events",
  account: "123456789012",
  time: "2024-01-15T10:00:00Z",
  region: "us-east-1",
  resources: [],
  detail: {
    processingType,
    environment: "test",
    timestamp: "2024-01-15T10:00:00Z",
    scheduleExpression: "rate(1 day)",
    targetDate,
    resendEmail,
    businessDate,
  },
});

// Sample S3 objects for testing - using recent dates
const createMockS3Objects = () => {
  const now = new Date();
  const recentTime1 = new Date(now.getTime() - 2 * 60 * 60 * 1000); // 2 hours ago
  const recentTime2 = new Date(now.getTime() - 4 * 60 * 60 * 1000); // 4 hours ago
  const recentTime3 = new Date(now.getTime() - 6 * 60 * 60 * 1000); // 6 hours ago
  const oldTime = new Date(now.getTime() - 25 * 60 * 60 * 1000); // 25 hours ago (should be filtered out)

  return [
    {
      Key: "daily-files/PROP123/2024-01-15/document1.pdf",
      LastModified: recentTime1,
      Size: 1024,
    },
    {
      Key: "daily-files/PROP123/2024-01-15/document2.csv",
      LastModified: recentTime2,
      Size: 2048,
    },
    {
      Key: "daily-files/PROP456/2024-01-15/report.txt",
      LastModified: recentTime3,
      Size: 512,
    },
    {
      Key: "daily-files/PROP456/2024-01-14/old-report.pdf",
      LastModified: oldTime, // Older file - should be filtered out
      Size: 1536,
    },
  ];
};

describe("File Processor Lambda", () => {
  beforeEach(() => {
    vi.clearAllMocks();

    // Set up environment variables
    process.env.INCOMING_FILES_BUCKET = "test-incoming-bucket";
    process.env.PROCESSED_FILES_BUCKET = "test-processed-bucket";
    process.env.MAPPING_FILES_BUCKET = "test-mapping-bucket";
  });

  describe("Handler Function", () => {
    it("should process daily-batch event successfully", async () => {
      const mockObjects = createMockS3Objects();

      // Mock S3 response with recent files
      mockRetryS3Operation.mockResolvedValue({
        Contents: mockObjects,
      });

      const event = createMockEventBridgeEvent("daily-batch");
      const context = createMockLambdaContext();

      const result = await handler(event, context);

      expect(result.statusCode).toBe(200);
      expect(result.message).toContain("daily-batch");
      expect(result.processedFiles).toBe(3); // 3 recent files (1 filtered out by 24h window)
      expect(result.summary.filesFound).toBe(3);
      expect(result.summary.propertiesProcessed).toEqual([
        "PROP123",
        "PROP456",
      ]);
      expect(result.summary.processingTimeMs).toBeGreaterThan(0);
    });

    it("should process weekly-report event successfully", async () => {
      mockRetryS3Operation.mockResolvedValue({
        Contents: createMockS3Objects(),
      });

      const event = createMockEventBridgeEvent("weekly-report");
      const context = createMockLambdaContext();

      const result = await handler(event, context);

      expect(result.statusCode).toBe(200);
      expect(result.message).toContain("weekly-report");
      expect(result.processedFiles).toBe(3); // 3 recent files (1 filtered out by 24h window)
    });

    it("should handle empty S3 response", async () => {
      mockRetryS3Operation.mockResolvedValue({
        Contents: [],
      });

      const event = createMockEventBridgeEvent();
      const context = createMockLambdaContext();

      const result = await handler(event, context);

      expect(result.statusCode).toBe(200);
      expect(result.processedFiles).toBe(0);
      expect(result.summary.filesFound).toBe(0);
      expect(result.summary.propertiesProcessed).toEqual([]);
    });

    it("should handle S3 query failure gracefully", async () => {
      const s3Error = new Error("S3 connection failed");
      mockRetryS3Operation.mockRejectedValue(s3Error);

      const event = createMockEventBridgeEvent();
      const context = createMockLambdaContext();

      const result = await handler(event, context);

      expect(result.statusCode).toBe(500);
      expect(result.message).toContain("S3 connection failed");
      expect(result.processedFiles).toBe(0);
      expect(result.summary.filesFound).toBe(0);
    });

    it("should call S3 with correct parameters", async () => {
      mockRetryS3Operation.mockResolvedValue({
        Contents: [],
      });

      const event = createMockEventBridgeEvent();
      const context = createMockLambdaContext();

      await handler(event, context);

      // Verify retryS3Operation was called with correct parameters
      expect(mockRetryS3Operation).toHaveBeenCalledWith(
        expect.any(Function),
        expect.any(String), // correlationId
        "list_daily_files",
      );

      // Verify the S3 command would be created correctly
      const s3OperationFn = mockRetryS3Operation.mock.calls[0][0];
      expect(s3OperationFn).toBeDefined();
    });

    it("should process files from specific targetDate when provided", async () => {
      const targetDate = "2026-01-12";

      // Mock S3 response with files from various dates
      mockRetryS3Operation.mockResolvedValue({
        Contents: [
          // Files matching target date
          {
            Key: `daily-files/PROP123/${targetDate}/DailyReport.pdf`,
            LastModified: new Date("2026-01-12T10:00:00Z"),
            Size: 1024,
          },
          {
            Key: `daily-files/PROP456/${targetDate}/Report.pdf`,
            LastModified: new Date("2026-01-12T11:00:00Z"),
            Size: 2048,
          },
          // Files from different dates (should be filtered out)
          {
            Key: "daily-files/PROP123/2026-01-11/OldReport.pdf",
            LastModified: new Date("2026-01-11T10:00:00Z"),
            Size: 1024,
          },
          {
            Key: "daily-files/PROP789/2026-01-13/FutureReport.pdf",
            LastModified: new Date("2026-01-13T10:00:00Z"),
            Size: 1024,
          },
        ],
      });

      const event = createMockEventBridgeEvent("daily-batch", targetDate);
      const context = createMockLambdaContext();

      const result = await handler(event, context);

      expect(result.statusCode).toBe(200);
      // Should only process files from target date (2 files)
      expect(result.processedFiles).toBe(2);
      expect(result.summary.filesFound).toBe(2);
      expect(result.summary.propertiesProcessed).toContain("PROP123");
      expect(result.summary.propertiesProcessed).toContain("PROP456");
      // Should NOT include files from other dates
      expect(result.summary.propertiesProcessed).not.toContain("PROP789");

      // Verify S3 was queried with target date operation
      expect(mockRetryS3Operation).toHaveBeenCalledWith(
        expect.any(Function),
        expect.any(String),
        "list_daily_files_target_date",
      );
    });

    it("should use last 24 hours when targetDate is not provided", async () => {
      mockRetryS3Operation.mockResolvedValue({
        Contents: createMockS3Objects(),
      });

      const event = createMockEventBridgeEvent("daily-batch"); // No targetDate
      const context = createMockLambdaContext();

      await handler(event, context);

      // Should use the 24-hour query, not target date query
      expect(mockRetryS3Operation).toHaveBeenCalledWith(
        expect.any(Function),
        expect.any(String),
        "list_daily_files", // Not "list_daily_files_target_date"
      );
    });

    it("should resend email without processing when resendEmail flag is set", async () => {
      const targetDate = "2026-01-13";

      // Mock S3 HeadObject to return success (report exists)
      mockS3Client.send.mockResolvedValueOnce({}); // HeadObjectCommand succeeds

      const event = createMockEventBridgeEvent("daily-batch", targetDate, true);
      const context = createMockLambdaContext();

      const result = await handler(event, context);

      // Should return success for email resend
      expect(result.statusCode).toBe(200);
      expect(result.message).toContain("Email resent successfully");
      expect(result.message).toContain(targetDate);
      // Should NOT call the file listing operation
      expect(mockRetryS3Operation).not.toHaveBeenCalledWith(
        expect.any(Function),
        expect.any(String),
        "list_daily_files",
      );
    });

    it("should return 404 when resendEmail is set but reports do not exist", async () => {
      const targetDate = "2026-01-13";

      // Mock S3 HeadObject to throw error (report doesn't exist)
      mockS3Client.send.mockRejectedValueOnce(new Error("Not Found"));

      const event = createMockEventBridgeEvent("daily-batch", targetDate, true);
      const context = createMockLambdaContext();

      const result = await handler(event, context);

      expect(result.statusCode).toBe(404);
      expect(result.message).toContain("Reports not found");
      expect(result.message).toContain(targetDate);
    });

    it("should use businessDate reprocessing when businessDate is provided", async () => {
      const businessDate = "2026-01-12";

      // Mock S3 list operations to return empty (no files found)
      mockRetryS3Operation.mockResolvedValue({ Contents: [] });

      const event = createMockEventBridgeEvent(
        "daily-batch",
        undefined,
        undefined,
        businessDate,
      );
      const context = createMockLambdaContext();

      const result = await handler(event, context);

      // Should return 200 with no files found message
      expect(result.statusCode).toBe(200);
      expect(result.message).toContain("No files found");
      expect(result.message).toContain(businessDate);
    });

    it("should query multiple folder dates when businessDate is provided", async () => {
      const businessDate = "2026-01-12";

      // Mock S3 list to return files
      mockRetryS3Operation.mockResolvedValue({
        Contents: [
          {
            Key: "daily-files/bards-inn/2026-01-12/DailyReport_abc.pdf",
            LastModified: new Date("2026-01-12T10:00:00Z"),
            Size: 1000,
          },
        ],
      });

      // Mock S3 GetObject for file download - return parseable PDF data
      const mockPdfData = {
        propertyName: "Bards Inn",
        businessDate: "2026-01-12",
        accountLines: [],
      };
      mockS3Client.send.mockResolvedValue({
        Body: {
          transformToByteArray: async () =>
            Buffer.from(JSON.stringify(mockPdfData)),
        },
      });

      const event = createMockEventBridgeEvent(
        "daily-batch",
        undefined,
        undefined,
        businessDate,
      );
      const context = createMockLambdaContext();

      await handler(event, context);

      // Should query both the business date folder and the next day's folder
      expect(mockRetryS3Operation).toHaveBeenCalledWith(
        expect.any(Function),
        expect.any(String),
        "list_daily_files_target_date",
      );
    });

    it("should return message when files exist but none match business date", async () => {
      const businessDate = "2026-01-12";

      // Mock S3 list to return files
      mockRetryS3Operation.mockResolvedValue({
        Contents: [
          {
            Key: "daily-files/bards-inn/2026-01-13/DailyReport_abc.pdf",
            LastModified: new Date("2026-01-13T10:00:00Z"),
            Size: 1000,
          },
        ],
      });

      // Mock S3 GetObject for file download - return PDF data with different business date
      const mockPdfData = {
        propertyName: "Bards Inn",
        businessDate: "2026-01-11", // Different from requested
        accountLines: [],
      };
      mockS3Client.send.mockResolvedValue({
        Body: {
          transformToByteArray: async () =>
            Buffer.from(JSON.stringify(mockPdfData)),
        },
      });

      const event = createMockEventBridgeEvent(
        "daily-batch",
        undefined,
        undefined,
        businessDate,
      );
      const context = createMockLambdaContext();

      const result = await handler(event, context);

      expect(result.statusCode).toBe(200);
      expect(result.message).toContain("No files found matching business date");
    });

    it("should handle error during businessDate reprocessing", async () => {
      const businessDate = "2026-01-12";

      // Mock S3 list to throw an error
      mockRetryS3Operation.mockRejectedValue(new Error("S3 connection failed"));

      const event = createMockEventBridgeEvent(
        "daily-batch",
        undefined,
        undefined,
        businessDate,
      );
      const context = createMockLambdaContext();

      const result = await handler(event, context);

      expect(result.statusCode).toBe(500);
      expect(result.message).toContain("Failed to reprocess business date");
    });
  });

  describe("downloadAndParseFile", () => {
    it("should download and parse a file successfully", async () => {
      const processor = new FileProcessor();

      // Mock retryS3Operation to return valid file content
      // The TXT parser expects simple text format, so return plain text
      const mockContent = `Property Name: Test Property
Business Date: 2026-01-12
Room Revenue: 500.00`;

      mockRetryS3Operation.mockResolvedValueOnce({
        Body: Buffer.from(mockContent),
      });

      const file = {
        key: "daily-files/test-property/2026-01-12/DailyReport.txt",
        filename: "DailyReport.txt",
        lastModified: new Date(),
        size: 1000,
      };

      const result = await (processor as any).downloadAndParseFile(
        file,
        "test-correlation-id",
      );

      // The txt parser should parse this successfully
      expect(result).not.toBeNull();
      expect(result?.fileKey).toBe(file.key);
    });

    it("should return null when file download fails", async () => {
      const processor = new FileProcessor();

      // Mock retryS3Operation to throw error
      mockRetryS3Operation.mockRejectedValueOnce(new Error("Download failed"));

      const file = {
        key: "daily-files/test-property/2026-01-12/DailyReport.txt",
        filename: "DailyReport.txt",
        lastModified: new Date(),
        size: 1000,
      };

      const result = await (processor as any).downloadAndParseFile(
        file,
        "test-correlation-id",
      );

      expect(result).toBeNull();
    });

    it("should extract property ID from file key path", async () => {
      const processor = new FileProcessor();

      // Simple content that parses successfully
      mockRetryS3Operation.mockResolvedValueOnce({
        Body: Buffer.from("Simple content"),
      });

      const file = {
        key: "daily-files/bards-inn/2026-01-12/DailyReport.txt",
        filename: "DailyReport.txt",
        lastModified: new Date(),
        size: 100,
      };

      const result = await (processor as any).downloadAndParseFile(
        file,
        "test-correlation-id",
      );

      // Should extract property ID from path when propertyName not in parsed data
      expect(result?.propertyId).toBe("bards-inn");
    });
  });

  describe("getFolderDatesToQuery", () => {
    it("should return the business date and next day", () => {
      const processor = new FileProcessor();

      const result = (processor as any).getFolderDatesToQuery("2026-01-12");

      expect(result).toEqual(["2026-01-12", "2026-01-13"]);
    });

    it("should handle month boundaries correctly", () => {
      const processor = new FileProcessor();

      const result = (processor as any).getFolderDatesToQuery("2026-01-31");

      expect(result).toEqual(["2026-01-31", "2026-02-01"]);
    });

    it("should handle year boundaries correctly", () => {
      const processor = new FileProcessor();

      const result = (processor as any).getFolderDatesToQuery("2025-12-31");

      expect(result).toEqual(["2025-12-31", "2026-01-01"]);
    });
  });

  describe("reprocessBusinessDate", () => {
    it("should filter files by business date and log matches correctly", async () => {
      const processor = new FileProcessor();
      const businessDate = "2026-01-12";

      // Mock S3 list operation to return files
      mockRetryS3Operation.mockImplementation(
        (fn, _correlationId, operation) => {
          if (operation === "list_daily_files_target_date") {
            return Promise.resolve({
              Contents: [
                {
                  Key: "daily-files/bards-inn/2026-01-12/DailyReport_abc.txt",
                  LastModified: new Date(),
                  Size: 100,
                },
                {
                  Key: "daily-files/crown-city/2026-01-13/DailyReport_def.txt",
                  LastModified: new Date(),
                  Size: 100,
                },
              ],
            });
          }
          return fn();
        },
      );

      // Mock file downloads - return content with business dates
      let downloadCount = 0;
      mockS3Client.send.mockImplementation(() => {
        downloadCount++;
        // First file has matching business date, second doesn't
        const content =
          downloadCount === 1
            ? `Property Name: Bards Inn\nBusiness Date: 2026-01-12\nRevenue: 100`
            : `Property Name: Crown City\nBusiness Date: 2026-01-11\nRevenue: 200`;
        return Promise.resolve({
          Body: Buffer.from(content),
        });
      });

      const result = await (processor as any).reprocessBusinessDate(
        businessDate,
        "test-correlation-id",
      );

      // Should find 2 files total but message should indicate filtering occurred
      expect(result.summary.filesFound).toBe(2);
    });

    it("should handle files with unparseable business date", async () => {
      const processor = new FileProcessor();
      const businessDate = "2026-01-12";

      // Mock S3 list operation
      mockRetryS3Operation.mockResolvedValue({
        Contents: [
          {
            Key: "daily-files/test/2026-01-12/DailyReport.txt",
            LastModified: new Date(),
            Size: 100,
          },
        ],
      });

      // Mock file download with content that won't have a valid businessDate after parsing
      mockS3Client.send.mockResolvedValue({
        Body: Buffer.from("Invalid content without business date"),
      });

      const result = await (processor as any).reprocessBusinessDate(
        businessDate,
        "test-correlation-id",
      );

      // Should complete but find no matching files
      expect(result.statusCode).toBe(200);
      expect(result.message).toContain("No files found matching business date");
    });
  });

  describe("File Processing Logic", () => {
    it("should filter files by 24-hour window", async () => {
      const now = new Date("2024-01-15T12:00:00Z");
      vi.setSystemTime(now);

      const mixedAgeFiles = [
        {
          Key: "daily-files/PROP123/2024-01-15/recent.pdf",
          LastModified: new Date("2024-01-15T10:00:00Z"), // 2 hours ago - should be included
          Size: 1024,
        },
        {
          Key: "daily-files/PROP123/2024-01-14/old.pdf",
          LastModified: new Date("2024-01-14T10:00:00Z"), // 26 hours ago - should be excluded
          Size: 1024,
        },
        {
          Key: "daily-files/PROP456/2024-01-15/borderline.pdf",
          LastModified: new Date("2024-01-14T12:30:00Z"), // 23.5 hours ago - should be included
          Size: 1024,
        },
      ];

      mockRetryS3Operation.mockResolvedValue({
        Contents: mixedAgeFiles,
      });

      const event = createMockEventBridgeEvent();
      const context = createMockLambdaContext();

      const result = await handler(event, context);

      expect(result.statusCode).toBe(200);
      expect(result.processedFiles).toBe(2); // Only recent and borderline files
      expect(result.summary.propertiesProcessed).toEqual([
        "PROP123",
        "PROP456",
      ]);

      vi.useRealTimers();
    });

    it("should organize files by property and date correctly", async () => {
      const now = new Date();
      const organizedFiles = [
        {
          Key: "daily-files/PROP123/2024-01-15/doc1.pdf",
          LastModified: new Date(now.getTime() - 2 * 60 * 60 * 1000), // 2 hours ago
          Size: 1024,
        },
        {
          Key: "daily-files/PROP123/2024-01-15/doc2.csv",
          LastModified: new Date(now.getTime() - 4 * 60 * 60 * 1000), // 4 hours ago
          Size: 2048,
        },
        {
          Key: "daily-files/PROP123/2024-01-14/doc3.txt",
          LastModified: new Date(now.getTime() - 6 * 60 * 60 * 1000), // 6 hours ago - recent but different date folder
          Size: 512,
        },
        {
          Key: "daily-files/PROP456/2024-01-15/report.pdf",
          LastModified: new Date(now.getTime() - 8 * 60 * 60 * 1000), // 8 hours ago
          Size: 1536,
        },
      ];

      mockRetryS3Operation.mockResolvedValue({
        Contents: organizedFiles,
      });

      const event = createMockEventBridgeEvent();
      const context = createMockLambdaContext();

      const result = await handler(event, context);

      expect(result.statusCode).toBe(200);
      expect(result.processedFiles).toBe(4); // All files are recent

      // Should have both properties
      expect(result.summary.propertiesProcessed).toContain("PROP123");
      expect(result.summary.propertiesProcessed).toContain("PROP456");
      expect(result.summary.propertiesProcessed.length).toBe(2);
    });

    it("should handle malformed file paths gracefully", async () => {
      const now = new Date();
      const malformedFiles = [
        {
          Key: "daily-files/PROP123/2024-01-15/valid.pdf",
          LastModified: new Date(now.getTime() - 2 * 60 * 60 * 1000), // 2 hours ago
          Size: 1024,
        },
        {
          Key: "wrong-prefix/PROP123/2024-01-15/invalid.pdf", // Wrong prefix
          LastModified: new Date(now.getTime() - 3 * 60 * 60 * 1000), // 3 hours ago
          Size: 1024,
        },
        {
          Key: "daily-files/PROP123/incomplete", // Missing date and filename
          LastModified: new Date(now.getTime() - 4 * 60 * 60 * 1000), // 4 hours ago
          Size: 1024,
        },
        {
          Key: "daily-files/PROP456/2024-01-15/valid2.csv",
          LastModified: new Date(now.getTime() - 5 * 60 * 60 * 1000), // 5 hours ago
          Size: 2048,
        },
      ];

      mockRetryS3Operation.mockResolvedValue({
        Contents: malformedFiles,
      });

      const event = createMockEventBridgeEvent();
      const context = createMockLambdaContext();

      const result = await handler(event, context);

      expect(result.statusCode).toBe(200);
      expect(result.processedFiles).toBe(2); // Only valid files counted
      expect(result.summary.propertiesProcessed).toEqual([
        "PROP123",
        "PROP456",
      ]);
    });

    it("should handle filenames with special characters and slashes", async () => {
      const now = new Date();
      const specialFiles = [
        {
          Key: "daily-files/PROP123/2024-01-15/document with spaces.pdf",
          LastModified: new Date(now.getTime() - 2 * 60 * 60 * 1000), // 2 hours ago
          Size: 1024,
        },
        {
          Key: "daily-files/PROP123/2024-01-15/subfolder/nested/file.csv",
          LastModified: new Date(now.getTime() - 3 * 60 * 60 * 1000), // 3 hours ago
          Size: 2048,
        },
        {
          Key: "daily-files/PROP456/2024-01-15/file@#$%^&*().txt",
          LastModified: new Date(now.getTime() - 4 * 60 * 60 * 1000), // 4 hours ago
          Size: 512,
        },
      ];

      mockRetryS3Operation.mockResolvedValue({
        Contents: specialFiles,
      });

      const event = createMockEventBridgeEvent();
      const context = createMockLambdaContext();

      const result = await handler(event, context);

      expect(result.statusCode).toBe(200);
      expect(result.processedFiles).toBe(3);
      expect(result.summary.propertiesProcessed).toEqual([
        "PROP123",
        "PROP456",
      ]);
    });
  });

  describe("Error Scenarios", () => {
    it("should handle missing environment variables", async () => {
      // Save original value
      const originalBucket = process.env.INCOMING_FILES_BUCKET;
      delete process.env.INCOMING_FILES_BUCKET;

      // Mock S3 operation to throw an error due to undefined bucket
      mockRetryS3Operation.mockRejectedValue(
        new Error("Cannot read properties of undefined"),
      );

      const event = createMockEventBridgeEvent();
      const context = createMockLambdaContext();

      const result = await handler(event, context);

      expect(result.statusCode).toBe(500);
      expect(result.message).toContain("failed");

      // Restore original value
      process.env.INCOMING_FILES_BUCKET = originalBucket;
    });

    it("should handle S3 timeout errors", async () => {
      const timeoutError = new Error("Request timed out");
      timeoutError.name = "TimeoutError";
      mockRetryS3Operation.mockRejectedValue(timeoutError);

      const event = createMockEventBridgeEvent();
      const context = createMockLambdaContext();

      const result = await handler(event, context);

      expect(result.statusCode).toBe(500);
      expect(result.message).toContain("Request timed out");
    });

    it("should handle S3 access denied errors", async () => {
      const accessError = new Error("Access Denied");
      accessError.name = "AccessDenied";
      mockRetryS3Operation.mockRejectedValue(accessError);

      const event = createMockEventBridgeEvent();
      const context = createMockLambdaContext();

      const result = await handler(event, context);

      expect(result.statusCode).toBe(500);
      expect(result.message).toContain("Access Denied");
    });
  });

  describe("Performance and Monitoring", () => {
    it("should track processing time accurately", async () => {
      // Mock a delay in S3 operation
      mockRetryS3Operation.mockImplementation(
        () =>
          new Promise((resolve) =>
            setTimeout(() => resolve({ Contents: [] }), 100),
          ),
      );

      const event = createMockEventBridgeEvent();
      const context = createMockLambdaContext();

      const result = await handler(event, context);

      expect(result.statusCode).toBe(200);
      expect(result.summary.processingTimeMs).toBeGreaterThan(90); // At least 90ms
    });

    it("should include comprehensive result summary", async () => {
      const testFiles = createMockS3Objects();
      mockRetryS3Operation.mockResolvedValue({
        Contents: testFiles,
      });

      const event = createMockEventBridgeEvent();
      const context = createMockLambdaContext();

      const result = await handler(event, context);

      expect(result).toHaveProperty("statusCode");
      expect(result).toHaveProperty("message");
      expect(result).toHaveProperty("processedFiles");
      expect(result).toHaveProperty("timestamp");
      expect(result).toHaveProperty("summary");

      expect(result.summary).toHaveProperty("filesFound");
      expect(result.summary).toHaveProperty("propertiesProcessed");
      expect(result.summary).toHaveProperty("processingTimeMs");

      expect(Array.isArray(result.summary.propertiesProcessed)).toBe(true);
      expect(typeof result.summary.processingTimeMs).toBe("number");
    });
  });

  describe("VisualMatrix Integration", () => {
    it("should load VisualMatrix mapping file successfully", async () => {
      // Mock S3 to return a valid Excel file
      const mockExcelBuffer = Buffer.from("mock-excel-content");

      mockRetryS3Operation
        .mockResolvedValueOnce({
          Contents: [
            {
              Key: "mapping.xlsx",
              LastModified: new Date("2024-01-15T10:00:00Z"),
              Size: 1024,
            },
          ],
        })
        .mockResolvedValueOnce({
          Body: mockExcelBuffer,
        });

      const event = createMockEventBridgeEvent("daily-batch");
      const context = createMockLambdaContext();

      const result = await handler(event, context);

      expect(result.statusCode).toBe(200);
      // Should attempt to load mapping file
      expect(mockRetryS3Operation).toHaveBeenCalledWith(
        expect.any(Function),
        expect.any(String),
        "list_mapping_files",
        expect.any(Object),
      );
    });

    it("should handle missing VisualMatrix mapping file gracefully", async () => {
      // Mock S3 to return no mapping files
      mockRetryS3Operation
        .mockResolvedValueOnce({
          Contents: [], // No mapping files
        })
        .mockResolvedValueOnce({
          Contents: [], // No data files either
        });

      const event = createMockEventBridgeEvent("daily-batch");
      const context = createMockLambdaContext();

      const result = await handler(event, context);

      expect(result.statusCode).toBe(200);
      expect(result.processedFiles).toBe(0);
    });

    it("should handle VisualMatrix parsing errors", async () => {
      // Mock S3 to return invalid Excel file
      const invalidBuffer = Buffer.from("invalid-excel-content");

      mockRetryS3Operation
        .mockResolvedValueOnce({
          Contents: [
            {
              Key: "mapping.xlsx",
              LastModified: new Date("2024-01-15T10:00:00Z"),
              Size: 1024,
            },
          ],
        })
        .mockResolvedValueOnce({
          Body: invalidBuffer,
        })
        .mockResolvedValueOnce({
          Contents: [], // No data files
        });

      const event = createMockEventBridgeEvent("daily-batch");
      const context = createMockLambdaContext();

      const result = await handler(event, context);

      expect(result.statusCode).toBe(200);
      // Should handle parsing error gracefully
      expect(result.processedFiles).toBe(0);
    });

    it("should generate consolidated report with single file", async () => {
      const mockObjects = createMockS3Objects();

      // Create a proper VisualMatrix mapping file
      const workbook = new ExcelJS.Workbook();
      const worksheet = workbook.addWorksheet("VisualMatrix");

      worksheet.addRow([
        "Rec Id",
        "Src Acct Code",
        "Src Acct Desc",
        "Xref Key",
        "Acct Id",
        "Property Id",
        "Property Name",
        "Acct Code",
        "Acct Suffix",
        "Acct Name",
        "Multiplier",
        "Created",
        "Updated",
      ]);

      // Add mapping data for the account codes that will be parsed
      worksheet.addRow([
        1,
        "1001",
        "Room Revenue",
        "ROOM-REV",
        101,
        0,
        "",
        "4010",
        "",
        "Room Revenue",
        1,
        new Date("2024-01-01"),
        new Date("2024-01-01"),
      ]);
      worksheet.addRow([
        2,
        "2001",
        "Visa Payment",
        "VISA-PAY",
        201,
        0,
        "",
        "4020",
        "",
        "Visa Payment",
        1,
        new Date("2024-01-01"),
        new Date("2024-01-01"),
      ]);

      const mappingBuffer = await workbook.xlsx.writeBuffer();

      // Mock successful file processing with mapping file
      mockRetryS3Operation
        .mockResolvedValueOnce({
          Contents: mockObjects, // First call: get data files from incoming bucket
        })
        .mockResolvedValueOnce({
          Body: Buffer.from(
            "1001    ROOM CHARGE    150.00\n2001    VISA PAYMENT    100.00",
          ), // Download first data file (will be parsed as PDF but fail, then as TXT)
        })
        .mockResolvedValueOnce({
          Body: Buffer.from(
            "1001,ROOM CHARGE,150.00\n2001,VISA PAYMENT,100.00",
          ), // Download second data file (CSV)
        })
        .mockResolvedValueOnce({
          Body: Buffer.from(
            "1001    ROOM CHARGE    150.00\n2001    VISA PAYMENT    100.00",
          ), // Download third data file (TXT)
        })
        .mockResolvedValueOnce({
          Contents: [
            {
              Key: "VMMapping092225.xlsx",
              LastModified: new Date("2024-01-15T10:00:00Z"),
              Size: mappingBuffer.byteLength,
            },
          ], // Query mapping files from mapping bucket
        })
        .mockResolvedValueOnce({
          Body: Buffer.from(mappingBuffer), // Download mapping file
        });

      const event = createMockEventBridgeEvent("daily-batch");
      const context = createMockLambdaContext();

      const result = await handler(event, context);

      expect(result.statusCode).toBe(200);
      expect(result.processedFiles).toBe(3);

      // Should generate consolidated report (single file combining all properties)
      // Always generates 1 report for consistent output, even if empty
      expect(result.summary.reportsGenerated).toBe(1);
    });
  });

  describe("Whitelist Validation Integration", () => {
    it("should use whitelist from mapping file for PDF parsing", async () => {
      const ExcelJS = await import("exceljs");
      const workbook = new ExcelJS.default.Workbook();
      const worksheet = workbook.addWorksheet("Mappings");

      // Add header row
      worksheet.addRow([
        "Rec Id",
        "Src Acct Code",
        "Src Acct Desc",
        "Xref Key",
        "Acct Id",
        "Property Id",
        "Property Name",
        "Acct Code",
        "Acct Suffix",
        "Acct Name",
        "Multiplier",
        "Created",
        "Updated",
      ]);

      // Add real mapping codes that should be in whitelist
      worksheet.addRow([
        1,
        "9",
        "City Lodging Tax",
        "TAX-9",
        101,
        0,
        "",
        "2010",
        "3",
        "Tax Payable",
        1,
        new Date("2024-01-01"),
        new Date("2024-01-01"),
      ]);
      worksheet.addRow([
        2,
        "91",
        "State Lodging Tax",
        "TAX-91",
        102,
        0,
        "",
        "2010",
        "3",
        "Tax Payable",
        1,
        new Date("2024-01-01"),
        new Date("2024-01-01"),
      ]);
      worksheet.addRow([
        3,
        "92",
        "State Lodging Tax 2",
        "TAX-92",
        103,
        0,
        "",
        "2010",
        "3",
        "Tax Payable",
        1,
        new Date("2024-01-01"),
        new Date("2024-01-01"),
      ]);
      worksheet.addRow([
        4,
        "RC",
        "Room Charge",
        "ROOM-RC",
        104,
        0,
        "",
        "4010",
        "0",
        "Room Revenue",
        -1,
        new Date("2024-01-01"),
        new Date("2024-01-01"),
      ]);

      const mappingBuffer = await workbook.xlsx.writeBuffer();

      const mockObjects = [
        {
          Key: "daily-files/test-property/2025-10-24/test.pdf",
          LastModified: new Date(),
          Size: 1024,
        },
      ];

      // Mock PDF content with GL/CL codes that need whitelist validation
      const pdfContent = Buffer.from("%PDF-1.4\nTest PDF");

      mockRetryS3Operation
        .mockResolvedValueOnce({
          Contents: mockObjects, // List data files
        })
        .mockResolvedValueOnce({
          Contents: [
            {
              Key: "VMMapping092225.xlsx",
              LastModified: new Date(),
              Size: mappingBuffer.byteLength,
            },
          ], // List mapping files
        })
        .mockResolvedValueOnce({
          Body: mappingBuffer, // Download mapping file
        })
        .mockResolvedValueOnce({
          Body: pdfContent, // Download PDF file
        })
        .mockResolvedValueOnce({
          // Upload consolidated report
        });

      const event = createMockEventBridgeEvent("daily-batch");
      const context = createMockLambdaContext();

      const result = await handler(event, context);

      // Should complete successfully with whitelist validation
      expect(result.statusCode).toBe(200);
      expect(result.processedFiles).toBe(1);
    });

    it("should handle whitelist validation with multiple PDF files", async () => {
      const ExcelJS = await import("exceljs");
      const workbook = new ExcelJS.default.Workbook();
      const worksheet = workbook.addWorksheet("Mappings");

      worksheet.addRow([
        "Rec Id",
        "Src Acct Code",
        "Src Acct Desc",
        "Xref Key",
        "Acct Id",
        "Property Id",
        "Property Name",
        "Acct Code",
        "Acct Suffix",
        "Acct Name",
        "Multiplier",
        "Created",
        "Updated",
      ]);

      // Add multiple codes for whitelist
      const codes = [
        "9",
        "91",
        "92",
        "P",
        "RC",
        "RD",
        "71",
        "GUEST LEDGER TOTAL",
      ];
      codes.forEach((code, idx) => {
        worksheet.addRow([
          idx + 1,
          code,
          `Description for ${code}`,
          `KEY-${code}`,
          100 + idx,
          0,
          "",
          "4010",
          "0",
          `Account ${code}`,
          1,
          new Date("2024-01-01"),
          new Date("2024-01-01"),
        ]);
      });

      const mappingBuffer = await workbook.xlsx.writeBuffer();

      const mockObjects = [
        {
          Key: "daily-files/prop1/2025-10-24/file1.pdf",
          LastModified: new Date(),
          Size: 1024,
        },
        {
          Key: "daily-files/prop2/2025-10-24/file2.pdf",
          LastModified: new Date(),
          Size: 2048,
        },
      ];

      const pdfContent = Buffer.from("%PDF-1.4\nTest");

      mockRetryS3Operation
        .mockResolvedValueOnce({ Contents: mockObjects })
        .mockResolvedValueOnce({
          Contents: [
            {
              Key: "VMMapping092225.xlsx",
              LastModified: new Date(),
              Size: mappingBuffer.byteLength,
            },
          ],
        })
        .mockResolvedValueOnce({ Body: mappingBuffer })
        .mockResolvedValueOnce({ Body: pdfContent })
        .mockResolvedValueOnce({ Body: pdfContent })
        .mockResolvedValueOnce({});

      const event = createMockEventBridgeEvent("daily-batch");
      const context = createMockLambdaContext();

      const result = await handler(event, context);

      expect(result.statusCode).toBe(200);
      expect(result.processedFiles).toBe(2);
    });
  });

  describe("Phase 3 File Processing Integration", () => {
    it("should process files with parsers and generate logs", async () => {
      const mockObjects = createMockS3Objects();

      // Mock S3 list operation with recent files
      mockRetryS3Operation.mockResolvedValueOnce({
        Contents: mockObjects,
      });

      // Mock file downloads (these will be called by processPropertyFiles)
      mockRetryS3Operation.mockResolvedValue({
        Body: Buffer.from("Sample file content"),
      });

      // Mock mapping file query (empty for now)
      mockRetryS3Operation.mockResolvedValue({
        Contents: [], // No mapping files
      });

      const event = createMockEventBridgeEvent("daily-batch");
      const context = createMockLambdaContext();

      const result = await handler(event, context);

      expect(result.statusCode).toBe(200);
      expect(result.processedFiles).toBe(3); // Should process 3 recent files

      // Verify the integration executed Phase 3 steps
      expect(result).toHaveProperty("summary");
      expect(result.summary).toHaveProperty("filesFound", 3);
      expect(result.summary).toHaveProperty("propertiesProcessed");
      expect(Array.isArray(result.summary.propertiesProcessed)).toBe(true);
    });

    it("should handle file processing errors gracefully", async () => {
      const mockObjects = createMockS3Objects();

      // Mock S3 list operation
      mockRetryS3Operation.mockResolvedValueOnce({
        Contents: mockObjects,
      });

      // Mock file download failures
      mockRetryS3Operation.mockRejectedValue(new Error("File download failed"));

      const event = createMockEventBridgeEvent("daily-batch");
      const context = createMockLambdaContext();

      const result = await handler(event, context);

      expect(result.statusCode).toBe(200); // Should still succeed overall
      expect(result.processedFiles).toBe(3); // Should report the files it attempted to process
    });

    it("should execute all Phase 3 steps in sequence", async () => {
      const mockObjects = createMockS3Objects();

      // Mock S3 operations
      mockRetryS3Operation.mockResolvedValue({
        Contents: mockObjects,
      });

      // Additional mocks for file downloads and mapping
      mockRetryS3Operation.mockResolvedValue({
        Body: Buffer.from("Test content"),
      });

      const event = createMockEventBridgeEvent("daily-batch");
      const context = createMockLambdaContext();

      const result = await handler(event, context);

      expect(result.statusCode).toBe(200);

      // The logs should show all Phase 3 steps executed:
      // - Files processed and parsed
      // - Data transformations applied
      // - Consolidated reports generated
      expect(result.summary).toHaveProperty("filesFound");
      expect(result.summary).toHaveProperty("propertiesProcessed");
      expect(result.summary).toHaveProperty("processingTimeMs");
    });

    it("should test file parsing edge cases and error paths", async () => {
      const now = new Date();
      const mockObjects = [
        {
          Key: "daily-files/PROP123/2024-01-15/test.pdf",
          LastModified: now, // Use current time to pass 24-hour filter
          Size: 100,
        },
        {
          Key: "daily-files/PROP123/2024-01-15/test.unknown",
          LastModified: now, // Use current time to pass 24-hour filter
          Size: 100,
        },
      ];

      // Mock S3 list operation
      mockRetryS3Operation.mockResolvedValueOnce({
        Contents: mockObjects,
      });

      // Mock file downloads - simulate PDF with different body types
      mockRetryS3Operation.mockResolvedValueOnce({
        Body: {
          transformToByteArray: () =>
            Promise.resolve(new Uint8Array([37, 80, 68, 70])), // PDF header
        },
      });

      mockRetryS3Operation.mockResolvedValueOnce({
        Body: new Uint8Array([65, 66, 67]), // ABC as bytes
      });

      // Mock mapping file operation - return empty
      mockRetryS3Operation.mockResolvedValueOnce({
        Contents: [],
      });

      const event = createMockEventBridgeEvent("daily-batch");
      const context = createMockLambdaContext();

      const result = await handler(event, context);

      expect(result.statusCode).toBe(200);
      expect(result.processedFiles).toBe(2);
    });

    it("should test Excel mapping integration with actual mapping file", async () => {
      const now = new Date();
      const mockObjects = [
        {
          Key: "daily-files/PROP123/2024-01-15/data.csv",
          LastModified: now, // Use current time to pass 24-hour filter
          Size: 100,
        },
      ];

      // Mock S3 list operation
      mockRetryS3Operation.mockResolvedValueOnce({
        Contents: mockObjects,
      });

      // Mock file download
      mockRetryS3Operation.mockResolvedValueOnce({
        Body: Buffer.from("name,age\\nJohn,30\\nJane,25"),
      });

      // Mock mapping file list - return mapping file
      mockRetryS3Operation.mockResolvedValueOnce({
        Contents: [{ Key: "mapping.xlsx", LastModified: new Date() }],
      });

      // Mock mapping file download
      mockRetryS3Operation.mockResolvedValueOnce({
        Body: Buffer.from("fake excel content"),
      });

      const event = createMockEventBridgeEvent("daily-batch");
      const context = createMockLambdaContext();

      const result = await handler(event, context);

      expect(result.statusCode).toBe(200);
      expect(result.processedFiles).toBe(1);
    });

    it("should test transformation engine with successful mapping", async () => {
      const now = new Date();
      const mockObjects = [
        {
          Key: "daily-files/PROP123/2024-01-15/valid.txt",
          LastModified: now, // Use current time to pass 24-hour filter
          Size: 100,
        },
      ];

      // Mock successful file parsing
      mockRetryS3Operation.mockResolvedValueOnce({
        Contents: mockObjects,
      });

      mockRetryS3Operation.mockResolvedValueOnce({
        Body: Buffer.from('{"records": [{"name": "test", "value": 123}]}'),
      });

      // Mock mapping with actual transformations
      mockRetryS3Operation.mockResolvedValueOnce({
        Contents: [{ Key: "mapping.xlsx", LastModified: new Date() }],
      });

      mockRetryS3Operation.mockResolvedValueOnce({
        Body: Buffer.from("excel mapping content"),
      });

      const event = createMockEventBridgeEvent("daily-batch");
      const context = createMockLambdaContext();

      const result = await handler(event, context);

      expect(result.statusCode).toBe(200);
      expect(result.processedFiles).toBe(1);
    });

    it("should test report generation edge cases", async () => {
      const mockObjects = createMockS3Objects();

      // Mock S3 operations for file processing
      mockRetryS3Operation.mockResolvedValueOnce({
        Contents: mockObjects,
      });

      // Mock all file downloads with JSON data
      mockRetryS3Operation.mockResolvedValue({
        Body: Buffer.from(
          '{"data": [{"field1": "value1", "field2": "value2"}]}',
        ),
      });

      // Mock mapping operations - empty mapping to trigger specific paths
      mockRetryS3Operation.mockResolvedValue({
        Contents: [],
      });

      const event = createMockEventBridgeEvent("daily-batch");
      const context = createMockLambdaContext();

      const result = await handler(event, context);

      expect(result.statusCode).toBe(200);
      expect(result.processedFiles).toBe(3);
    });
  });

  describe("Handler Error Scenarios", () => {
    it("should handle handler-level errors gracefully", async () => {
      // Mock retryS3Operation to throw an error that will bubble up to handler
      mockRetryS3Operation.mockRejectedValueOnce(
        new Error("S3 service unavailable"),
      );

      const event = createMockEventBridgeEvent("daily-batch");
      const context = createMockLambdaContext();

      const result = await handler(event, context);

      // Should return error result instead of throwing
      expect(result.statusCode).toBe(500);
      expect(result.message).toContain("File processing failed");
      expect(result.processedFiles).toBe(0);
      expect(result.summary.filesFound).toBe(0);
      expect(result.summary.propertiesProcessed).toEqual([]);
      expect(result.summary.processingTimeMs).toBeGreaterThanOrEqual(0);
      expect(result.summary.reportsGenerated).toBe(0);
    });

    it("should test generateSeparateCSVReports method", async () => {
      // Create test data that will trigger generateSeparateCSVReports
      const testReports: ConsolidatedReport[] = [
        {
          propertyId: "PROP1",
          propertyName: "THE BARD'S INN HOTEL",
          reportDate: "2025-07-14",
          totalFiles: 1,
          totalRecords: 2,
          data: [
            {
              sourceCode: "40110",
              sourceDescription: "ROOM CHRG REVENUE",
              sourceAmount: 150.0,
              targetCode: "40110-634",
              targetDescription: "Revenue - Direct Booking",
              mappedAmount: 150.0,
            },
            {
              sourceCode: "90001",
              sourceDescription: "ADR",
              sourceAmount: 200.0,
              targetCode: "90001-418",
              targetDescription: "ADR",
              mappedAmount: 200.0,
            },
          ],
          summary: {
            processingTime: 100,
            errors: [],
            successfulFiles: 1,
            failedFiles: 0,
          },
        },
      ];

      // Mock successful S3 operations for report generation
      mockRetryS3Operation.mockResolvedValueOnce({
        Contents: [], // Empty S3 query result
      });

      // Create a FileProcessor instance
      const processor = new FileProcessor();

      // Test the generateSeparateCSVReports method directly (now returns {jeContent, statJEContent})
      const correlationId = "test-correlation-id";
      const { jeContent, statJEContent } = await (
        processor as any
      ).generateSeparateCSVReports(testReports, correlationId);

      // JE file should contain JE header and financial record
      expect(jeContent).toContain('"Entry","Date","Sub Name","Subsidiary"');
      expect(jeContent).toContain("Revenue - Direct Booking");
      expect(jeContent).toContain("WR2420250714"); // Entry ID with location 24

      // StatJE file should contain StatJE header and statistical record
      expect(statJEContent).toContain(
        '"Transaction ID","Date","Subsidiary","Property Name","Unit of Measure Type"',
      );
      expect(statJEContent).toContain("ADR");
      expect(statJEContent).toContain("07/14/2025 WRH26"); // Transaction ID format with subsidiary ID
    });

    it("should test private utility methods", async () => {
      const processor = new FileProcessor();

      // Test getFileExtension
      expect((processor as any).getFileExtension("test.pdf")).toBe("pdf");
      expect((processor as any).getFileExtension("document.CSV")).toBe("csv");
      expect((processor as any).getFileExtension("report")).toBe("report");

      // Test mapExtensionToSupportedType
      expect((processor as any).mapExtensionToSupportedType("pdf")).toBe("pdf");
      expect((processor as any).mapExtensionToSupportedType("csv")).toBe("csv");
      expect((processor as any).mapExtensionToSupportedType("txt")).toBe("txt");
      expect((processor as any).mapExtensionToSupportedType("unknown")).toBe(
        "txt",
      );

      // Test getFileTypeFromKey
      expect(
        (processor as any).getFileTypeFromKey(
          "daily-files/prop/2024-01-15/report.pdf",
        ),
      ).toBe("pdf");
      expect(
        (processor as any).getFileTypeFromKey(
          "daily-files/prop/2024-01-15/data.csv",
        ),
      ).toBe("csv");
      expect(
        (processor as any).getFileTypeFromKey(
          "daily-files/prop/2024-01-15/log.txt",
        ),
      ).toBe("txt");
    });
  });

  describe("Post-Parse Duplicate Detection", () => {
    it("should extract file identities from parsed content", () => {
      const processor = new FileProcessor();

      const processedFiles = [
        {
          fileKey: "daily-files/prop1/2024-01-15/DailyReport.pdf",
          originalContent: JSON.stringify({
            propertyName: "Driftwood Inn",
            businessDate: "2025-07-14",
            accountLines: [],
          }),
          transformedData: [],
          errors: [],
          propertyId: "prop1",
          processingTime: 100,
        },
        {
          fileKey: "daily-files/prop2/2024-01-15/DailyReport.pdf",
          originalContent: JSON.stringify({
            propertyName: "Lakeside Lodge",
            businessDate: "2025-07-14",
            accountLines: [],
          }),
          transformedData: [],
          errors: [],
          propertyId: "prop2",
          processingTime: 100,
        },
      ];

      const identities = (processor as any).extractParsedFileIdentities(
        processedFiles,
        "test-correlation-id",
      );

      expect(identities).toHaveLength(2);
      expect(identities[0].propertyName).toBe("Driftwood Inn");
      expect(identities[0].businessDate).toBe("2025-07-14");
      expect(identities[0].deduplicationKey).toBe("Driftwood Inn|2025-07-14");
      expect(identities[1].propertyName).toBe("Lakeside Lodge");
      expect(identities[1].businessDate).toBe("2025-07-14");
    });

    it("should skip files with parsing errors during identity extraction", () => {
      const processor = new FileProcessor();

      const processedFiles = [
        {
          fileKey: "daily-files/prop1/2024-01-15/DailyReport.pdf",
          originalContent: JSON.stringify({
            propertyName: "Driftwood Inn",
            businessDate: "2025-07-14",
          }),
          transformedData: [],
          errors: [], // No errors
          propertyId: "prop1",
          processingTime: 100,
        },
        {
          fileKey: "daily-files/prop2/2024-01-15/DailyReport.pdf",
          originalContent: "",
          transformedData: [],
          errors: ["Failed to parse PDF"], // Has errors
          propertyId: "prop2",
          processingTime: 50,
        },
      ];

      const identities = (processor as any).extractParsedFileIdentities(
        processedFiles,
        "test-correlation-id",
      );

      // Only the file without errors should be included
      expect(identities).toHaveLength(1);
      expect(identities[0].propertyName).toBe("Driftwood Inn");
    });

    it("should use fallback values when propertyName or businessDate missing", () => {
      const processor = new FileProcessor();

      const processedFiles = [
        {
          fileKey: "daily-files/unknown-prop/2024-01-15/DailyReport.pdf",
          originalContent: JSON.stringify({
            // No propertyName or businessDate
            accountLines: [],
          }),
          transformedData: [],
          errors: [],
          propertyId: "unknown-prop",
          processingTime: 100,
        },
      ];

      const identities = (processor as any).extractParsedFileIdentities(
        processedFiles,
        "test-correlation-id",
      );

      expect(identities).toHaveLength(1);
      // Should fall back to propertyId when propertyName is missing
      expect(identities[0].propertyName).toBe("unknown-prop");
      // Should fall back to yesterday's date when businessDate is missing
      const yesterday = new Date();
      yesterday.setDate(yesterday.getDate() - 1);
      const expectedDate = yesterday.toISOString().split("T")[0];
      expect(identities[0].businessDate).toBe(expectedDate);
    });

    it("should deduplicate files with same propertyName and businessDate", () => {
      const processor = new FileProcessor();

      // Two files for the same property and date (duplicates)
      const processedFiles = [
        {
          fileKey: "daily-files/prop1/2024-01-15/DailyReport.pdf",
          originalContent: JSON.stringify({
            propertyName: "Driftwood Inn",
            businessDate: "2025-07-14",
            accountLines: [{ sourceCode: "RC" }],
          }),
          transformedData: [],
          errors: [],
          propertyId: "prop1",
          processingTime: 100,
        },
        {
          fileKey: "daily-files/prop1-resend/2024-01-15/DailyReport.pdf",
          originalContent: JSON.stringify({
            propertyName: "Driftwood Inn", // Same property
            businessDate: "2025-07-14", // Same date
            accountLines: [{ sourceCode: "RC" }],
          }),
          transformedData: [],
          errors: [],
          propertyId: "prop1-resend",
          processingTime: 100,
        },
        {
          fileKey: "daily-files/prop2/2024-01-15/DailyReport.pdf",
          originalContent: JSON.stringify({
            propertyName: "Lakeside Lodge", // Different property
            businessDate: "2025-07-14",
            accountLines: [{ sourceCode: "RC" }],
          }),
          transformedData: [],
          errors: [],
          propertyId: "prop2",
          processingTime: 100,
        },
      ];

      const uniqueFiles = (processor as any).deduplicateByParsedContent(
        processedFiles,
        "test-correlation-id",
      );

      // Should keep only one Driftwood Inn file and the Lakeside Lodge file
      expect(uniqueFiles).toHaveLength(2);

      // Check which files were kept
      const fileKeys = uniqueFiles.map((f: any) => f.fileKey);
      expect(fileKeys).toContain(
        "daily-files/prop1/2024-01-15/DailyReport.pdf",
      ); // First Driftwood kept
      expect(fileKeys).toContain(
        "daily-files/prop2/2024-01-15/DailyReport.pdf",
      ); // Lakeside kept
      expect(fileKeys).not.toContain(
        "daily-files/prop1-resend/2024-01-15/DailyReport.pdf",
      ); // Duplicate removed
    });

    it("should allow same property on different dates", () => {
      const processor = new FileProcessor();

      const processedFiles = [
        {
          fileKey: "daily-files/prop1/2025-07-14/DailyReport.pdf",
          originalContent: JSON.stringify({
            propertyName: "Driftwood Inn",
            businessDate: "2025-07-14", // First date
          }),
          transformedData: [],
          errors: [],
          propertyId: "prop1",
          processingTime: 100,
        },
        {
          fileKey: "daily-files/prop1/2025-07-15/DailyReport.pdf",
          originalContent: JSON.stringify({
            propertyName: "Driftwood Inn", // Same property
            businessDate: "2025-07-15", // Different date
          }),
          transformedData: [],
          errors: [],
          propertyId: "prop1",
          processingTime: 100,
        },
      ];

      const uniqueFiles = (processor as any).deduplicateByParsedContent(
        processedFiles,
        "test-correlation-id",
      );

      // Both should be kept - different dates
      expect(uniqueFiles).toHaveLength(2);
    });

    it("should include files with errors in the output (unchanged)", () => {
      const processor = new FileProcessor();

      const processedFiles = [
        {
          fileKey: "daily-files/prop1/2024-01-15/DailyReport.pdf",
          originalContent: JSON.stringify({
            propertyName: "Driftwood Inn",
            businessDate: "2025-07-14",
          }),
          transformedData: [],
          errors: [],
          propertyId: "prop1",
          processingTime: 100,
        },
        {
          fileKey: "daily-files/prop2/2024-01-15/CorruptedFile.pdf",
          originalContent: "",
          transformedData: [],
          errors: ["PDF parsing failed"], // Has errors
          propertyId: "prop2",
          processingTime: 50,
        },
      ];

      const uniqueFiles = (processor as any).deduplicateByParsedContent(
        processedFiles,
        "test-correlation-id",
      );

      // Both files should be included - one deduplicated, one with errors passed through
      expect(uniqueFiles).toHaveLength(2);
      expect(uniqueFiles.some((f: any) => f.errors.length > 0)).toBe(true);
    });

    it("should handle case when all files are from different properties", () => {
      const processor = new FileProcessor();

      const processedFiles = [
        {
          fileKey: "daily-files/prop1/2024-01-15/DailyReport.pdf",
          originalContent: JSON.stringify({
            propertyName: "Driftwood Inn",
            businessDate: "2025-07-14",
          }),
          transformedData: [],
          errors: [],
          propertyId: "prop1",
          processingTime: 100,
        },
        {
          fileKey: "daily-files/prop2/2024-01-15/DailyReport.pdf",
          originalContent: JSON.stringify({
            propertyName: "Lakeside Lodge",
            businessDate: "2025-07-14",
          }),
          transformedData: [],
          errors: [],
          propertyId: "prop2",
          processingTime: 100,
        },
        {
          fileKey: "daily-files/prop3/2024-01-15/DailyReport.pdf",
          originalContent: JSON.stringify({
            propertyName: "Ponderay Mountain Lodge",
            businessDate: "2025-07-14",
          }),
          transformedData: [],
          errors: [],
          propertyId: "prop3",
          processingTime: 100,
        },
      ];

      const uniqueFiles = (processor as any).deduplicateByParsedContent(
        processedFiles,
        "test-correlation-id",
      );

      // All files should be kept - no duplicates
      expect(uniqueFiles).toHaveLength(3);
    });
  });

  describe("Pre-Parse Duplicate Detection (S3 Metadata)", () => {
    // Note: Pre-parse detection uses propertyId|filename|size as key
    // This is a lightweight filter before parsing; post-parse is authoritative

    it("should detect duplicates with same property, filename, and size", async () => {
      const processor = new FileProcessor();

      // Mock S3 operations for archiving
      mockS3Client.send.mockImplementation((command: any) => {
        if (command.constructor.name === "GetObjectCommand") {
          return Promise.resolve({
            Body: {
              transformToByteArray: () =>
                Promise.resolve(new Uint8Array([1, 2, 3])),
            },
          });
        }
        return Promise.resolve({});
      });
      mockRetryS3Operation.mockImplementation((fn: any) => fn());

      const files = [
        {
          key: "daily-files/PROP123/2024-01-15/report.pdf",
          lastModified: new Date("2024-01-15T10:00:00Z"),
          size: 1000,
          propertyId: "PROP123",
          date: "2024-01-15",
          filename: "report.pdf",
        },
        {
          key: "daily-files/PROP123/2024-01-15/report.pdf",
          lastModified: new Date("2024-01-15T10:05:00Z"), // More recent
          size: 1000,
          propertyId: "PROP123",
          date: "2024-01-15",
          filename: "report.pdf",
        },
      ];

      const result = await (processor as any).detectAndRemoveDuplicates(
        files,
        "test-correlation-id",
      );

      expect(result.uniqueFiles).toHaveLength(1);
      expect(result.duplicatesFound).toBe(1);
      // Most recent file should be kept
      expect(result.uniqueFiles[0].lastModified).toEqual(
        new Date("2024-01-15T10:05:00Z"),
      );
    });

    it("should keep all files when no duplicates exist", async () => {
      const processor = new FileProcessor();

      const files = [
        {
          key: "daily-files/PROP123/2024-01-15/report1.pdf",
          lastModified: new Date("2024-01-15T10:00:00Z"),
          size: 1000,
          propertyId: "PROP123",
          date: "2024-01-15",
          filename: "report1.pdf",
        },
        {
          key: "daily-files/PROP123/2024-01-15/report2.pdf",
          lastModified: new Date("2024-01-15T10:05:00Z"),
          size: 2000,
          propertyId: "PROP123",
          date: "2024-01-15",
          filename: "report2.pdf",
        },
      ];

      const result = await (processor as any).detectAndRemoveDuplicates(
        files,
        "test-correlation-id",
      );

      expect(result.uniqueFiles).toHaveLength(2);
      expect(result.duplicatesFound).toBe(0);
    });

    it("should treat files with same name but different sizes as unique", async () => {
      const processor = new FileProcessor();

      const files = [
        {
          key: "daily-files/PROP123/2024-01-15/report.pdf",
          lastModified: new Date("2024-01-15T10:00:00Z"),
          size: 1000,
          propertyId: "PROP123",
          date: "2024-01-15",
          filename: "report.pdf",
        },
        {
          key: "daily-files/PROP123/2024-01-15/report.pdf",
          lastModified: new Date("2024-01-15T10:05:00Z"),
          size: 2000, // Different size
          propertyId: "PROP123",
          date: "2024-01-15",
          filename: "report.pdf",
        },
      ];

      const result = await (processor as any).detectAndRemoveDuplicates(
        files,
        "test-correlation-id",
      );

      // Different sizes = unique files
      expect(result.uniqueFiles).toHaveLength(2);
      expect(result.duplicatesFound).toBe(0);
    });

    it("should archive duplicates to duplicates/ folder", async () => {
      const processor = new FileProcessor();

      // Track S3 calls
      const s3Calls: any[] = [];
      mockS3Client.send.mockImplementation((command: any) => {
        s3Calls.push(command);
        if (command.constructor.name === "GetObjectCommand") {
          return Promise.resolve({
            Body: {
              transformToByteArray: () =>
                Promise.resolve(new Uint8Array([1, 2, 3])),
            },
          });
        }
        return Promise.resolve({});
      });
      mockRetryS3Operation.mockImplementation((fn: any) => fn());

      const files = [
        {
          key: "daily-files/PROP123/2024-01-15/report.pdf",
          lastModified: new Date("2024-01-15T10:00:00Z"),
          size: 1000,
          propertyId: "PROP123",
          date: "2024-01-15",
          filename: "report.pdf",
        },
        {
          key: "daily-files/PROP123/2024-01-15/report.pdf",
          lastModified: new Date("2024-01-15T10:05:00Z"),
          size: 1000,
          propertyId: "PROP123",
          date: "2024-01-15",
          filename: "report.pdf",
        },
      ];

      await (processor as any).detectAndRemoveDuplicates(
        files,
        "test-correlation-id",
      );

      // Should have called S3 to archive the duplicate
      expect(mockRetryS3Operation).toHaveBeenCalled();
    });

    it("should handle archiving errors gracefully", async () => {
      const processor = new FileProcessor();

      // Make archiving fail
      mockRetryS3Operation.mockImplementation(() => {
        throw new Error("S3 archive failed");
      });

      const files = [
        {
          key: "daily-files/PROP123/2024-01-15/report.pdf",
          lastModified: new Date("2024-01-15T10:00:00Z"),
          size: 1000,
          propertyId: "PROP123",
          date: "2024-01-15",
          filename: "report.pdf",
        },
        {
          key: "daily-files/PROP123/2024-01-15/report.pdf",
          lastModified: new Date("2024-01-15T10:05:00Z"),
          size: 1000,
          propertyId: "PROP123",
          date: "2024-01-15",
          filename: "report.pdf",
        },
      ];

      // Should not throw - errors are caught and logged
      const result = await (processor as any).detectAndRemoveDuplicates(
        files,
        "test-correlation-id",
      );

      // Still returns the deduplicated result even if archiving fails
      expect(result.uniqueFiles).toHaveLength(1);
      expect(result.duplicatesFound).toBe(1);
    });

    it("should handle missing body in S3 response", async () => {
      const processor = new FileProcessor();

      // Return null Body
      mockS3Client.send.mockResolvedValue({ Body: null });
      mockRetryS3Operation.mockImplementation((fn: any) => fn());

      const files = [
        {
          key: "daily-files/PROP123/2024-01-15/report.pdf",
          lastModified: new Date("2024-01-15T10:00:00Z"),
          size: 1000,
          propertyId: "PROP123",
          date: "2024-01-15",
          filename: "report.pdf",
        },
        {
          key: "daily-files/PROP123/2024-01-15/report.pdf",
          lastModified: new Date("2024-01-15T10:05:00Z"),
          size: 1000,
          propertyId: "PROP123",
          date: "2024-01-15",
          filename: "report.pdf",
        },
      ];

      // Should handle gracefully
      const result = await (processor as any).detectAndRemoveDuplicates(
        files,
        "test-correlation-id",
      );

      expect(result.uniqueFiles).toHaveLength(1);
    });
  });

  describe("Email Summary Building Logic", () => {
    let processor: FileProcessor;

    beforeEach(() => {
      processor = new FileProcessor();
    });

    it("should build property details with correct JE and StatJE counts", () => {
      const transformedData = [
        {
          propertyId: "prop-1",
          propertyName: "Windsor Inn",
          reportDate: "2025-01-06",
          data: [
            { targetCode: "40100" },
            { targetCode: "40200" },
            { targetCode: "90100" },
          ],
        },
        {
          propertyId: "prop-2",
          propertyName: "Lakeside Lodge",
          reportDate: "2025-01-07",
          data: [
            { targetCode: "40100" },
            { targetCode: "90200" },
            { targetCode: "90300" },
          ],
        },
      ];

      const propertyDetails = processor.buildPropertyDetails(transformedData);

      expect(propertyDetails).toHaveLength(2);
      expect(propertyDetails[0]).toEqual({
        propertyName: "Windsor Inn",
        businessDate: "2025-01-06",
        jeRecordCount: 2,
        statJERecordCount: 1,
      });
      expect(propertyDetails[1]).toEqual({
        propertyName: "Lakeside Lodge",
        businessDate: "2025-01-07",
        jeRecordCount: 1,
        statJERecordCount: 2,
      });
    });

    it("should use propertyId when propertyName is empty", () => {
      const transformedData = [
        {
          propertyId: "fallback-id",
          propertyName: "",
          reportDate: "2025-01-06",
          data: [],
        },
      ];

      const propertyDetails = processor.buildPropertyDetails(transformedData);

      expect(propertyDetails[0].propertyName).toBe("fallback-id");
    });

    it("should handle empty data array", () => {
      const transformedData = [
        {
          propertyId: "prop-1",
          propertyName: "Empty Hotel",
          reportDate: "2025-01-06",
          data: undefined,
        },
      ];

      const propertyDetails = processor.buildPropertyDetails(
        transformedData as any,
      );

      expect(propertyDetails[0].jeRecordCount).toBe(0);
      expect(propertyDetails[0].statJERecordCount).toBe(0);
    });

    it("should calculate date range for multiple business dates", () => {
      const dates = ["2025-01-05", "2025-01-07", "2025-01-06"];

      const dateRange = processor.calculateDateRange(dates);

      expect(dateRange).toBe("01/05/2025 - 01/07/2025");
    });

    it("should return undefined for single business date", () => {
      const dates = ["2025-01-06", "2025-01-06"];

      const dateRange = processor.calculateDateRange(dates);

      expect(dateRange).toBeUndefined();
    });

    it("should return undefined for empty dates array", () => {
      const dateRange = processor.calculateDateRange([]);

      expect(dateRange).toBeUndefined();
    });
  });

  describe("Multiple files from same property with different business dates", () => {
    it("should create separate reports for each business date from the same property", async () => {
      const processor = new FileProcessor();

      // Simulate 3 files from Sawtooth Inn received on the same day
      // but with different business dates (01/23, 01/24, 01/25)
      const mockFiles = [
        {
          fileKey: "daily-files/sawtooth-inn/2026-01-26/DailyReport_aaa.pdf",
          propertyId: "sawtooth-inn",
          originalContent: JSON.stringify({
            propertyName: "Best Western Sawtooth Inn & Suites",
            businessDate: "2026-01-24",
            accountLines: [
              {
                sourceCode: "RC",
                description: "ROOM CHARGE",
                amount: 2913.6,
                originalLine: "RC|ROOM CHARGE|33|$2,913.60",
                lineNumber: 1,
              },
            ],
          }),
          transformedData: null,
          errors: [],
          processingTime: 100,
        },
        {
          fileKey: "daily-files/sawtooth-inn/2026-01-26/DailyReport_bbb.pdf",
          propertyId: "sawtooth-inn",
          originalContent: JSON.stringify({
            propertyName: "Best Western Sawtooth Inn & Suites",
            businessDate: "2026-01-25",
            accountLines: [
              {
                sourceCode: "RC",
                description: "ROOM CHARGE",
                amount: 2278.28,
                originalLine: "RC|ROOM CHARGE|26|$2,278.28",
                lineNumber: 1,
              },
            ],
          }),
          transformedData: null,
          errors: [],
          processingTime: 100,
        },
        {
          fileKey: "daily-files/sawtooth-inn/2026-01-26/DailyReport_ccc.pdf",
          propertyId: "sawtooth-inn",
          originalContent: JSON.stringify({
            propertyName: "Best Western Sawtooth Inn & Suites",
            businessDate: "2026-01-23",
            accountLines: [
              {
                sourceCode: "RC",
                description: "ROOM CHARGE",
                amount: 7796.52,
                originalLine: "RC|ROOM CHARGE|74|$7,796.52",
                lineNumber: 1,
              },
            ],
          }),
          transformedData: null,
          errors: [],
          processingTime: 100,
        },
      ];

      // Mock property config
      mockParameterStore.getPropertyMapping.mockResolvedValue({
        "sawtooth-inn": {
          propertyName: "Best Western Sawtooth Inn & Suites",
          propertyId: "sawtooth-inn",
          subsidiaryId: "14",
          locationInternalId: "16",
          emailAddresses: [],
        },
      });

      // Mock the mapping file with basic mapping for RC (Room Charge)
      const mockWorkbook = new ExcelJS.Workbook();
      const mockWorksheet = mockWorkbook.addWorksheet("Sheet1");
      mockWorksheet.addRow([
        "Visual Matrix",
        "",
        "",
        "",
        "",
        "",
        "Xref Key",
        "Acct Code",
      ]);
      mockWorksheet.addRow(["RC", "", "", "", "", "", "RC", "40110"]);

      // Create mock VisualMatrix data to pass directly (avoids S3 mocking complexity)
      const mockMapping = {
        recId: 1,
        srcAcctCode: "RC",
        srcAcctDesc: "Room Charge Revenue",
        xrefKey: "RC",
        acctId: 1,
        propertyId: 0,
        propertyName: "",
        acctCode: "40110",
        acctSuffix: "",
        acctName: "Revenue - Direct Booking",
        multiplier: 1,
        created: new Date(),
        updated: new Date(),
      };
      const mockVisualMatrixData = {
        mappings: [mockMapping],
        metadata: {
          totalMappings: 1,
          uniqueSourceCodes: 1,
          uniqueTargetCodes: 1,
          lastUpdated: new Date(),
          hasPropertySpecificMappings: false,
        },
        sourceCodeMap: new Map([["RC", mockMapping]]),
        targetCodeMap: new Map([["40110", mockMapping]]),
      };

      // Call the internal applyAccountCodeMappings method directly
      const { reports: consolidatedReports, skippedDuplicates } = await (
        processor as any
      ).applyAccountCodeMappings(
        mockFiles,
        {}, // organizedFiles — empty; no Opera files in this test
        "test-correlation-id",
        mockVisualMatrixData,
      );

      // FIXED BEHAVIOR: Should have 3 separate reports, one for each business date
      // The keying is now by propertyId|businessDate instead of just propertyId
      expect(consolidatedReports.length).toBe(3);
      expect(skippedDuplicates).toEqual([]);

      // Each report should have the correct business date
      const reportDates = consolidatedReports.map((r: any) => r.reportDate);
      expect(reportDates).toContain("2026-01-23");
      expect(reportDates).toContain("2026-01-24");
      expect(reportDates).toContain("2026-01-25");

      // Each report should have 1 file (not 3 files consolidated incorrectly)
      consolidatedReports.forEach((r: any) => {
        expect(r.totalFiles).toBe(1);
      });
    });
  });

  describe("Opera file pair processing", () => {
    // Raw text content matching the real Opera trial balance file format.
    // Header must include TRX_TYPE, TRX_CODE, DESCRIPTION, TB_AMOUNT, TRX_DATE (required columns).
    // Summary block uses the real CS_ column names so the mapping lookup works.
    const TRIAL_BALANCE_RAW = [
      "TRX_TYPE_SORT,TRX_TYPE,TRX_TYPE_DESCRIPTION,IS_TB_TRX_TYPE_01,CS_TB_AMOUNT_TYPE,TRX_CODE_SORT,TRX_CODE,DESCRIPTION,TB_AMOUNT,TRX_DATE,NET_AMOUNT,GUEST_LED_DEBIT,GUEST_LED_CREDIT,AR_LED_DEBIT,AR_LED_CREDIT,DEP_LED_DEBIT,DEP_LED_CREDIT",
      "1,REVENUE,Revenue,1,4824.19,        1000        ,1000,*Accommodation,4824.19,07-APR-26,4824.19,4824.19,,0,,0,",
      "4,PAYMENT,Payment,1,-4767.4,        9003        ,9003,American Express,-146.72,07-APR-26,0,,-146.72,0,,0,",
      "4,PAYMENT,Payment,1,-4767.4,        9004        ,9004,Visa,-3865.12,07-APR-26,0,,-3865.12,0,,0,",
      "4,PAYMENT,Payment,1,-4767.4,        9005        ,9005,MasterCard,-712.35,07-APR-26,0,,-712.35,0,,0,",
      "CHK_BAL_GUEST_LEDGER,Guest Ledger is in balance",
      "CS_TB_AMOUNT_REP,CS_GUEST_LED_DEBIT_REP,CS_GUEST_LED_CREDIT_REP,CS_AR_LED_DEBIT_REP,CS_AR_LED_CREDIT_REP,CS_DEPOSIT_LED_DEBIT_REP,CS_DEPOSIT_LED_CREDIT_REP",
      "100,4824.19,-4724.19,0,0,0,0",
    ].join("\n");

    const STAT_RAW = [
      "GRP2_CODE,SUB_GRP_CODE_DESC,DESCRIPTION,ROOMS_DAY,EXTRA",
      "D,Discount,Discount - D,20,0",
      "S_DAY_ROOMS,S_DAY_PERSONS",
      "20,25",
    ].join("\n");

    // The TXTParser stores content as JSON({ text, lines, ... }) — mirror that here
    // so tests exercise the same extractRawText unwrapping that happens at runtime.
    const TRIAL_BALANCE_CONTENT = JSON.stringify({ text: TRIAL_BALANCE_RAW });
    const STAT_CONTENT = JSON.stringify({ text: STAT_RAW });

    it("produces JE and StatJE records from a complete Opera file pair", async () => {
      const processor = new FileProcessor();

      // Create mock S3 file metadata
      const trialBalanceS3File = {
        key: "daily-files/holiday-inn-express-clover-lane/2026-04-07/trial_balance123.txt",
        lastModified: new Date(),
        size: TRIAL_BALANCE_CONTENT.length,
        propertyId: "holiday-inn-express-clover-lane",
        date: "2026-04-07",
        filename: "trial_balance123.txt",
      };
      const statS3File = {
        key: "daily-files/holiday-inn-express-clover-lane/2026-04-07/stat_dmy_seg456.txt",
        lastModified: new Date(),
        size: STAT_CONTENT.length,
        propertyId: "holiday-inn-express-clover-lane",
        date: "2026-04-07",
        filename: "stat_dmy_seg456.txt",
      };

      // Processed file data (the TXTParser returns raw content for txt files)
      const processedFiles = [
        {
          fileKey: trialBalanceS3File.key,
          originalContent: TRIAL_BALANCE_CONTENT,
          transformedData: [],
          errors: [],
          propertyId: "holiday-inn-express-clover-lane",
          processingTime: 0,
        },
        {
          fileKey: statS3File.key,
          originalContent: STAT_CONTENT,
          transformedData: [],
          errors: [],
          propertyId: "holiday-inn-express-clover-lane",
          processingTime: 0,
        },
      ];

      // Organised files map mirrors the S3 structure
      const organizedFiles = {
        "holiday-inn-express-clover-lane": {
          "2026-04-07": [trialBalanceS3File, statS3File],
        },
      };

      // A minimal Opera mapping that covers TRX_CODE 1000
      const operaMapping = new Map([
        [
          "1000",
          [
            {
              tRXCode: "1000",
              description: "Accommodation",
              tRXType: "REVENUE",
              glAcctCode: "40110-634",
              glAcctName: "Room Revenue",
              multiplier: 1,
              xRefKey: "",
            },
          ],
        ],
      ]);

      // Dummy VisualMatrix data (required by applyAccountCodeMappings but unused for Opera)
      const dummyVisualMatrixData = {
        mappings: [
          {
            recId: 1,
            srcAcctCode: "RC",
            srcAcctDesc: "Room Charge",
            xrefKey: "RC",
            acctId: 1,
            propertyId: 0,
            propertyName: "",
            acctCode: "40110",
            acctSuffix: "",
            acctName: "Revenue - Direct Booking",
            multiplier: 1,
            created: new Date(),
            updated: new Date(),
          },
        ],
        metadata: {
          totalMappings: 1,
          uniqueSourceCodes: 1,
          uniqueTargetCodes: 1,
          lastUpdated: new Date(),
          hasPropertySpecificMappings: false,
        },
        sourceCodeMap: new Map(),
        targetCodeMap: new Map(),
      };

      mockRetryS3Operation.mockImplementation((_fn: () => Promise<unknown>) =>
        Promise.resolve({ Contents: [] }),
      );

      const { reports, missingOperaFiles } = await (
        processor as any
      ).applyAccountCodeMappings(
        processedFiles,
        organizedFiles,
        "test-correlation-id",
        dummyVisualMatrixData,
        operaMapping,
      );

      // Should have one report for the Opera property
      expect(reports.length).toBe(1);
      expect(reports[0].propertyId).toBe("holiday-inn-express-clover-lane");
      expect(reports[0].reportDate).toBe("2026-04-07");
      // No missing files — both were provided
      expect(missingOperaFiles).toEqual([]);
      // Should have JE records (from trial balance) + StatJE records (from stat)
      expect(reports[0].totalRecords).toBeGreaterThan(0);

      // Verify the report's propertyName is the slug (not locationName) so
      // JournalEntryGenerator can resolve the correct NetSuite config by key.
      expect(reports[0].propertyName).toBe("holiday-inn-express-clover-lane");
    });

    it("generates CSV with correct NetSuite IDs for Opera property", async () => {
      // This test guards against the JournalEntryGenerator config lookup failing
      // because locationName ("Holiday Inn Express - Clover Lane") does not match
      // the hyphenated config map key ("HOLIDAY-INN-EXPRESS-CLOVER-LANE").
      const processor = new FileProcessor();

      const testReports: ConsolidatedReport[] = [
        {
          propertyId: "holiday-inn-express-clover-lane",
          propertyName: "holiday-inn-express-clover-lane",
          reportDate: "2026-04-07",
          totalFiles: 1,
          totalRecords: 1,
          data: [
            {
              sourceCode: "40110",
              sourceDescription: "Accommodation",
              sourceAmount: 5000.0,
              targetCode: "40110-634",
              targetDescription: "Revenue - Direct Booking",
              mappedAmount: 5000.0,
              propertyId: "holiday-inn-express-clover-lane",
            },
          ],
          summary: {
            processingTime: 100,
            errors: [],
            successfulFiles: 1,
            failedFiles: 0,
          },
        },
      ];

      const { jeContent } = await (processor as any).generateSeparateCSVReports(
        testReports,
        "test-correlation-id",
      );

      // Subsidiary must be 10 (not 5, which is the default fallback)
      expect(jeContent).toContain('"10"');
      // Location must be 5 (not 1, which is the default fallback)
      expect(jeContent).toContain(',"5",');
      // Entry ID must start with WR5 (location 5), not WR1 (default location 1)
      expect(jeContent).toContain("WR520260407");
      // Sub Name must be the Clover Lane subsidiary, not the generic fallback
      expect(jeContent).toContain("Holiday Inn Express - Clover Lane");
    });

    it("processes stat-only Opera file when trial balance is absent", async () => {
      const processor = new FileProcessor();

      const statS3File = {
        key: "daily-files/holiday-inn-express-clover-lane/2026-04-09/stat_dmy_seg789.txt",
        lastModified: new Date(),
        size: STAT_CONTENT.length,
        propertyId: "holiday-inn-express-clover-lane",
        date: "2026-04-09",
        filename: "stat_dmy_seg789.txt",
      };

      const processedFiles = [
        {
          fileKey: statS3File.key,
          originalContent: STAT_CONTENT,
          transformedData: [],
          errors: [],
          propertyId: "holiday-inn-express-clover-lane",
          processingTime: 0,
        },
      ];

      const organizedFiles = {
        "holiday-inn-express-clover-lane": {
          "2026-04-09": [statS3File], // no trial balance file
        },
      };

      const operaMapping = new Map([
        [
          "1000",
          [
            {
              tRXCode: "1000",
              description: "Accommodation",
              tRXType: "REVENUE",
              glAcctCode: "40110-634",
              glAcctName: "Room Revenue",
              multiplier: 1,
              xRefKey: "",
            },
          ],
        ],
      ]);

      const dummyVisualMatrixData = {
        mappings: [],
        metadata: {
          totalMappings: 0,
          uniqueSourceCodes: 0,
          uniqueTargetCodes: 0,
          lastUpdated: new Date(),
          hasPropertySpecificMappings: false,
        },
        sourceCodeMap: new Map(),
        targetCodeMap: new Map(),
      };

      mockRetryS3Operation.mockImplementation(() =>
        Promise.resolve({ Contents: [] }),
      );

      const { reports, missingOperaFiles } = await (
        processor as any
      ).applyAccountCodeMappings(
        processedFiles,
        organizedFiles,
        "test-correlation-id",
        dummyVisualMatrixData,
        operaMapping,
      );

      // StatJE report should still be produced from the stat file alone
      expect(reports.length).toBe(1);
      expect(reports[0].totalRecords).toBeGreaterThan(0);
      // Should record the missing trial balance
      expect(missingOperaFiles.length).toBe(1);
      expect(missingOperaFiles[0].missingFileType).toBe("trial_balance");
    });

    it("skips an Opera property that was already processed (duplicate detection)", async () => {
      const processor = new FileProcessor();
      // Override the duplicate detector mock to say this day is already processed
      (
        processor as any
      ).duplicateDetector.checkIfProcessed.mockResolvedValueOnce({
        isAlreadyProcessed: true,
        markerKey: "processed/holiday-inn-express-clover-lane|2026-04-07.json",
      });
      // No override email — s3 HeadObject returns no senderemail
      mockS3Client.send.mockResolvedValueOnce({ Metadata: {} });

      const trialBalanceS3File = {
        key: "daily-files/holiday-inn-express-clover-lane/2026-04-07/trial_balance123.txt",
        lastModified: new Date(),
        size: TRIAL_BALANCE_CONTENT.length,
        propertyId: "holiday-inn-express-clover-lane",
        date: "2026-04-07",
        filename: "trial_balance123.txt",
      };

      const processedFiles = [
        {
          fileKey: trialBalanceS3File.key,
          originalContent: TRIAL_BALANCE_CONTENT,
          transformedData: [],
          errors: [],
          propertyId: "holiday-inn-express-clover-lane",
          processingTime: 0,
        },
      ];

      const organizedFiles = {
        "holiday-inn-express-clover-lane": {
          "2026-04-07": [trialBalanceS3File],
        },
      };

      const operaMapping = new Map([
        [
          "1000",
          [
            {
              tRXCode: "1000",
              description: "Accommodation",
              tRXType: "REVENUE",
              glAcctCode: "40110-634",
              glAcctName: "Room Revenue",
              multiplier: 1,
              xRefKey: "",
            },
          ],
        ],
      ]);

      const dummyVisualMatrixData = {
        mappings: [],
        metadata: {
          totalMappings: 0,
          uniqueSourceCodes: 0,
          uniqueTargetCodes: 0,
          lastUpdated: new Date(),
          hasPropertySpecificMappings: false,
        },
        sourceCodeMap: new Map(),
        targetCodeMap: new Map(),
      };

      mockRetryS3Operation.mockImplementation(() =>
        Promise.resolve({ Contents: [] }),
      );

      const { reports, skippedDuplicates, missingOperaFiles } = await (
        processor as any
      ).applyAccountCodeMappings(
        processedFiles,
        organizedFiles,
        "test-correlation-id",
        dummyVisualMatrixData,
        operaMapping,
      );

      // Report should be skipped
      expect(reports.length).toBe(0);
      expect(skippedDuplicates.length).toBe(1);
      expect(skippedDuplicates[0].propertyName).toBe(
        "holiday-inn-express-clover-lane",
      );
      expect(skippedDuplicates[0].businessDate).toBe("2026-04-07");
      expect(missingOperaFiles.length).toBe(1); // stat file still missing
    });

    it("reprocesses an already-processed Opera property when override email matches", async () => {
      const processor = new FileProcessor();
      // Already processed
      (
        processor as any
      ).duplicateDetector.checkIfProcessed.mockResolvedValueOnce({
        isAlreadyProcessed: true,
        markerKey: "processed/holiday-inn-express-clover-lane|2026-04-07.json",
      });
      // S3 HeadObject returns the override email (AWS lowercases all metadata keys)
      mockS3Client.send.mockResolvedValueOnce({
        Metadata: { senderemail: "override@example.com" },
      });
      // Override emails list contains that address
      mockParameterStore.getOverrideEmails.mockResolvedValueOnce([
        "override@example.com",
      ]);

      const trialBalanceS3File = {
        key: "daily-files/holiday-inn-express-clover-lane/2026-04-07/trial_balance123.txt",
        lastModified: new Date(),
        size: TRIAL_BALANCE_CONTENT.length,
        propertyId: "holiday-inn-express-clover-lane",
        date: "2026-04-07",
        filename: "trial_balance123.txt",
      };

      const processedFiles = [
        {
          fileKey: trialBalanceS3File.key,
          originalContent: TRIAL_BALANCE_CONTENT,
          transformedData: [],
          errors: [],
          propertyId: "holiday-inn-express-clover-lane",
          processingTime: 0,
        },
      ];

      const organizedFiles = {
        "holiday-inn-express-clover-lane": {
          "2026-04-07": [trialBalanceS3File],
        },
      };

      const operaMapping = new Map([
        [
          "1000",
          [
            {
              tRXCode: "1000",
              description: "Accommodation",
              tRXType: "REVENUE",
              glAcctCode: "40110-634",
              glAcctName: "Room Revenue",
              multiplier: 1,
              xRefKey: "",
            },
          ],
        ],
      ]);

      const dummyVisualMatrixData = {
        mappings: [],
        metadata: {
          totalMappings: 0,
          uniqueSourceCodes: 0,
          uniqueTargetCodes: 0,
          lastUpdated: new Date(),
          hasPropertySpecificMappings: false,
        },
        sourceCodeMap: new Map(),
        targetCodeMap: new Map(),
      };

      mockRetryS3Operation.mockImplementation(() =>
        Promise.resolve({ Contents: [] }),
      );

      const { reports, skippedDuplicates } = await (
        processor as any
      ).applyAccountCodeMappings(
        processedFiles,
        organizedFiles,
        "test-correlation-id",
        dummyVisualMatrixData,
        operaMapping,
      );

      // Override sender → should NOT be skipped, report should be produced
      expect(skippedDuplicates.length).toBe(0);
      expect(reports.length).toBe(1);
    });

    it("records a missing stat file notice when only trial balance is present", async () => {
      const processor = new FileProcessor();

      const trialBalanceS3File = {
        key: "daily-files/holiday-inn-express-clover-lane/2026-04-08/trial_balance999.txt",
        lastModified: new Date(),
        size: 100,
        propertyId: "holiday-inn-express-clover-lane",
        date: "2026-04-08",
        filename: "trial_balance999.txt",
      };

      const processedFiles = [
        {
          fileKey: trialBalanceS3File.key,
          originalContent: TRIAL_BALANCE_CONTENT,
          transformedData: [],
          errors: [],
          propertyId: "holiday-inn-express-clover-lane",
          processingTime: 0,
        },
      ];

      const organizedFiles = {
        "holiday-inn-express-clover-lane": {
          "2026-04-08": [trialBalanceS3File], // no stat file
        },
      };

      const operaMapping = new Map([
        [
          "1000",
          [
            {
              tRXCode: "1000",
              description: "Accommodation",
              tRXType: "REVENUE",
              glAcctCode: "40110-634",
              glAcctName: "Room Revenue",
              multiplier: 1,
              xRefKey: "",
            },
          ],
        ],
      ]);

      const dummyVisualMatrixData = {
        mappings: [],
        metadata: {
          totalMappings: 0,
          uniqueSourceCodes: 0,
          uniqueTargetCodes: 0,
          lastUpdated: new Date(),
          hasPropertySpecificMappings: false,
        },
        sourceCodeMap: new Map(),
        targetCodeMap: new Map(),
      };

      mockRetryS3Operation.mockImplementation(() =>
        Promise.resolve({ Contents: [] }),
      );

      const { reports, missingOperaFiles } = await (
        processor as any
      ).applyAccountCodeMappings(
        processedFiles,
        organizedFiles,
        "test-correlation-id",
        dummyVisualMatrixData,
        operaMapping,
      );

      // Should still generate JE report despite missing stat file
      expect(reports.length).toBe(1);
      // Should record that stat_dmy_seg was missing
      expect(missingOperaFiles.length).toBe(1);
      expect(missingOperaFiles[0].missingFileType).toBe("stat_dmy_seg");
      expect(missingOperaFiles[0].propertyName).toBe(
        "holiday-inn-express-clover-lane",
      );
    });
  });

  describe("HotelKey multi-file processing", () => {
    const SLUG = "holiday-inn-express-clover-lane";
    const FOLDER_DATE = "2026-12-22";

    const hotelKeyCsv = (roomRevenue: string) =>
      [
        '"Charge Type Name","Charge Type Code","Actual Today","Net Today"',
        `ACCOMMODATION,RR,${roomRevenue},${roomRevenue}`,
        `Totals,,${roomRevenue},${roomRevenue}`,
      ].join("\n");

    // Filename as stored in S3: sanitized, plus the email-processor's unique ID.
    // The filename date is the generation date = business date + 1 day.
    const makeFile = (monthDay: string, uniqueId: string, content: string) => {
      const filename = `${monthDay}_2026-HSAOR-Holiday_Inn_Express_and_Suites_Ashland-final-audit_${uniqueId}.csv`;
      const key = `daily-files/${SLUG}/${FOLDER_DATE}/${filename}`;
      return {
        s3: {
          key,
          lastModified: new Date(),
          size: content.length,
          propertyId: SLUG,
          date: FOLDER_DATE,
          filename,
        },
        processed: {
          fileKey: key,
          // HotelKey files are stored as raw CSV text (generic parser bypassed)
          originalContent: content,
          transformedData: [],
          errors: [] as string[],
          propertyId: SLUG,
          processingTime: 0,
        },
      };
    };

    const hotelKeyMappings = new Map([
      [
        SLUG,
        new Map([
          [
            "RR",
            [
              {
                reportType: "Accounting" as const,
                account: "RR",
                description: "ACCOMMODATION",
                column: "Net Today",
                multiplier: 1,
                subsidiary: "10",
                location: "5",
                subName: "Holiday Inn Express - Clover Lane",
                glAcctCode: "40110-634",
                glAcctName: "Room Revenue",
              },
            ],
          ],
        ]),
      ],
    ]);

    const dummyVisualMatrixData = {
      mappings: [
        {
          recId: 1,
          srcAcctCode: "RC",
          srcAcctDesc: "Room Charge",
          xrefKey: "RC",
          acctId: 1,
          propertyId: 0,
          propertyName: "",
          acctCode: "40110",
          acctSuffix: "",
          acctName: "Revenue - Direct Booking",
          multiplier: 1,
          created: new Date(),
          updated: new Date(),
        },
      ],
      metadata: {
        totalMappings: 1,
        uniqueSourceCodes: 1,
        uniqueTargetCodes: 1,
        lastUpdated: new Date(),
        hasPropertySpecificMappings: false,
      },
      sourceCodeMap: new Map(),
      targetCodeMap: new Map(),
    };

    const run = async (
      processor: FileProcessor,
      files: ReturnType<typeof makeFile>[],
      mappings: Map<string, unknown> = hotelKeyMappings,
    ) =>
      (processor as any).applyAccountCodeMappings(
        files.map((f) => f.processed),
        { [SLUG]: { [FOLDER_DATE]: files.map((f) => f.s3) } },
        "test-correlation-id",
        dummyVisualMatrixData,
        null,
        null,
        mappings,
      );

    it("processes every HotelKey file in a folder, one report per business date", async () => {
      const processor = new FileProcessor();
      // Three different days sent at once (a backfill): filename dates
      // Oct 29/30/31 => business dates Oct 28/29/30.
      const files = [
        makeFile("Oct_29", "aaaaaaaa", hotelKeyCsv("100.00")),
        makeFile("Oct_30", "bbbbbbbb", hotelKeyCsv("200.00")),
        makeFile("Oct_31", "cccccccc", hotelKeyCsv("300.00")),
      ];

      const { reports, skippedDuplicates } = await run(processor, files);

      expect(skippedDuplicates).toEqual([]);
      expect(
        reports.map((r: ConsolidatedReport) => r.reportDate).sort(),
      ).toEqual(["2026-10-28", "2026-10-29", "2026-10-30"]);
      for (const report of reports) {
        expect(report.propertyId).toBe(SLUG);
        expect(report.totalFiles).toBe(1);
        expect(report.totalRecords).toBe(1);
      }
      // Each date carries its own amount (not the first file's data repeated)
      const byDate = Object.fromEntries(
        reports.map((r: ConsolidatedReport) => [
          r.reportDate,
          (r.data[0] as { mappedAmount: number }).mappedAmount,
        ]),
      );
      expect(byDate).toEqual({
        "2026-10-28": 100,
        "2026-10-29": 200,
        "2026-10-30": 300,
      });
    });

    it("keeps only one report when the same business date is sent twice", async () => {
      const processor = new FileProcessor();
      const files = [
        makeFile("Oct_29", "aaaaaaaa", hotelKeyCsv("100.00")),
        makeFile("Oct_29", "dddddddd", hotelKeyCsv("100.00")),
        makeFile("Oct_30", "bbbbbbbb", hotelKeyCsv("200.00")),
      ];

      const { reports } = await run(processor, files);

      expect(
        reports.map((r: ConsolidatedReport) => r.reportDate).sort(),
      ).toEqual(["2026-10-28", "2026-10-29"]);
      // The repeated date must not be double counted
      const oct28 = reports.find(
        (r: ConsolidatedReport) => r.reportDate === "2026-10-28",
      );
      expect(oct28.totalFiles).toBe(1);
      expect(oct28.totalRecords).toBe(1);
    });

    it("skips only the dates that were already processed", async () => {
      const processor = new FileProcessor();
      // First lookup (Oct 28) already processed; the others are new.
      (
        processor as any
      ).duplicateDetector.checkIfProcessed.mockResolvedValueOnce({
        isAlreadyProcessed: true,
        markerKey: "processed-markers/2026-10-28/x.json",
      });
      // No override sender for the skipped file
      mockS3Client.send.mockResolvedValueOnce({ Metadata: {} });

      const files = [
        makeFile("Oct_29", "aaaaaaaa", hotelKeyCsv("100.00")),
        makeFile("Oct_30", "bbbbbbbb", hotelKeyCsv("200.00")),
        makeFile("Oct_31", "cccccccc", hotelKeyCsv("300.00")),
      ];

      const { reports, skippedDuplicates } = await run(processor, files);

      expect(skippedDuplicates).toHaveLength(1);
      expect(skippedDuplicates[0].businessDate).toBe("2026-10-28");
      expect(skippedDuplicates[0].reason).toBe("already_processed");
      expect(
        reports.map((r: ConsolidatedReport) => r.reportDate).sort(),
      ).toEqual(["2026-10-29", "2026-10-30"]);
    });

    it("skips a file that failed to parse and still processes the others", async () => {
      const processor = new FileProcessor();
      const bad = makeFile("Oct_29", "aaaaaaaa", hotelKeyCsv("100.00"));
      bad.processed.errors = ["download failed"];
      const good = makeFile("Oct_30", "bbbbbbbb", hotelKeyCsv("200.00"));

      const { reports } = await run(processor, [bad, good]);

      expect(reports).toHaveLength(1);
      expect(reports[0].reportDate).toBe("2026-10-29");
    });

    it("skips HotelKey files when no mapping is loaded for the property", async () => {
      const processor = new FileProcessor();
      const files = [makeFile("Oct_29", "aaaaaaaa", hotelKeyCsv("100.00"))];

      const { reports } = await run(processor, files, new Map());

      expect(reports).toEqual([]);
    });
  });
});

// ─── getOperaFileType ─────────────────────────────────────────────────────────

describe("getOperaFileType", () => {
  it("detects trial_balance file", () => {
    expect(getOperaFileType("trial_balance_2026-06-14.txt")).toBe(
      "trial_balance",
    );
  });

  it("detects stat_dmy_seg file", () => {
    expect(getOperaFileType("stat_dmy_seg_2026-06-14.txt")).toBe(
      "stat_dmy_seg",
    );
  });

  it("returns null for unrecognised filename", () => {
    expect(getOperaFileType("report.pdf")).toBeNull();
  });

  it("handles full S3 key by using only the final segment", () => {
    expect(
      getOperaFileType(
        "daily-files/holiday-inn/2026-06-14/trial_balance_abc.txt",
      ),
    ).toBe("trial_balance");
  });

  it("is case-insensitive", () => {
    expect(getOperaFileType("Trial_Balance_2026-06-14.TXT")).toBe(
      "trial_balance",
    );
  });
});

// ─── getChoiceFileType ────────────────────────────────────────────────────────

describe("getChoiceFileType", () => {
  it("detects hotel-statistics file", () => {
    expect(getChoiceFileType("Hotel Statistics_2026-06-14.csv")).toBe(
      "hotel-statistics",
    );
  });

  it("detects journal-summary file", () => {
    expect(getChoiceFileType("Hotel Journal Summary_2026-06-14.csv")).toBe(
      "journal-summary",
    );
  });

  it("returns null for unrecognised filename", () => {
    expect(getChoiceFileType("report.pdf")).toBeNull();
  });

  it("handles full S3 key by using only the final segment", () => {
    expect(
      getChoiceFileType(
        "daily-files/comfort-inn-missoula/2026-06-14/Hotel Statistics_2026-06-14.csv",
      ),
    ).toBe("hotel-statistics");
  });

  it("is case-insensitive", () => {
    expect(getChoiceFileType("HOTEL STATISTICS_2026-06-14.CSV")).toBe(
      "hotel-statistics",
    );
  });

  // These sanitized (underscore) forms are what email-processor's
  // sanitizeFilename() actually produces in S3 — this is the real-world
  // filename shape, and the regression that caused Choice reports to be
  // silently skipped in production.
  it("detects hotel-statistics file with sanitized (underscore) separators", () => {
    expect(getChoiceFileType("Hotel_Statistics_2026-07-07_550e7ef0.csv")).toBe(
      "hotel-statistics",
    );
  });

  it("detects journal-summary file with sanitized (underscore) separators", () => {
    expect(
      getChoiceFileType("Hotel_Journal_Summary_2026-07-07_1a348d85.csv"),
    ).toBe("journal-summary");
  });
});

// ─── getHotelKeyFileType ────────────────────────────────────────────────────────

describe("getHotelKeyFileType", () => {
  it("detects a final-audit file using the raw (unsanitized) filename", () => {
    expect(
      getHotelKeyFileType(
        "Nov 10, 2026-HSAOR-Holiday Inn Express and Suites Ashland-final-audit.csv",
      ),
    ).toBe("final-audit");
  });

  it("detects a final-audit file using the sanitized (underscore) filename", () => {
    expect(
      getHotelKeyFileType(
        "Nov_10_2026-HSAOR-Holiday_Inn_Express_and_Suites_Ashland-final-audit.csv",
      ),
    ).toBe("final-audit");
  });

  // Regression: email-processor's addUniqueIdentifier() inserts "_<8 hex>"
  // before the extension, so this is the real shape of the name stored in S3.
  // The matcher originally required the name to end in "-final-audit.csv" and
  // silently missed every HotelKey file in dev.
  it("detects a final-audit file with the email-processor unique ID suffix", () => {
    expect(
      getHotelKeyFileType(
        "Nov_10_2026-HSAOR-Holiday_Inn_Express_and_Suites_Ashland-final-audit_3509012b.csv",
      ),
    ).toBe("final-audit");
  });

  it("detects a final-audit file with a browser copy suffix and unique ID", () => {
    expect(
      getHotelKeyFileType(
        "daily-files/holiday-inn-express-clover-lane/2026-12-10/Nov_10_2026-HSAOR-Holiday_Inn_Express_and_Suites_Ashland-final-audit_1__3509012b.csv",
      ),
    ).toBe("final-audit");
  });

  it("returns null for unrecognised filename", () => {
    expect(getHotelKeyFileType("report.pdf")).toBeNull();
  });

  it("returns null for a non-csv file containing final-audit", () => {
    expect(getHotelKeyFileType("Nov_10_2026-HSAOR-final-audit.pdf")).toBeNull();
  });

  it("returns null for an Opera/Choice-shaped filename", () => {
    expect(getHotelKeyFileType("trial_balance_2026-06-14.txt")).toBeNull();
    expect(getHotelKeyFileType("Hotel Statistics_2026-06-14.csv")).toBeNull();
  });

  it("handles full S3 key by using only the final segment", () => {
    expect(
      getHotelKeyFileType(
        "daily-files/holiday-inn-express-clover-lane/2026-11-10/Nov_10_2026-HSAOR-Holiday_Inn_Express_and_Suites_Ashland-final-audit.csv",
      ),
    ).toBe("final-audit");
  });

  it("is case-insensitive", () => {
    expect(getHotelKeyFileType("SOMEHOTEL-FINAL-AUDIT.CSV")).toBe(
      "final-audit",
    );
  });
});

// ─── buildVisualMatrixTotalRoomsRecord ─────────────────────────────────────────

describe("buildVisualMatrixTotalRoomsRecord", () => {
  const basePropertyConfig: PropertyConfig = {
    propertyName: "THE BARD'S INN HOTEL",
    locationInternalId: "24",
    subsidiaryInternalId: "26",
    subsidiaryFullName: "THE BARD'S INN HOTEL",
    locationName: "Bard's Inn",
    creditCardDepositAccount: "10070-696",
  };

  it("returns null when roomsAvailable is not configured", () => {
    const record = buildVisualMatrixTotalRoomsRecord(
      basePropertyConfig,
      "bards-inn",
    );
    expect(record).toBeNull();
  });

  it("returns null when roomsAvailable is zero", () => {
    const record = buildVisualMatrixTotalRoomsRecord(
      { ...basePropertyConfig, roomsAvailable: 0 },
      "bards-inn",
    );
    expect(record).toBeNull();
  });

  it("builds a static StatJE record from property config, not the PDF", () => {
    const record = buildVisualMatrixTotalRoomsRecord(
      { ...basePropertyConfig, roomsAvailable: 90 },
      "bards-inn",
    );

    expect(record).not.toBeNull();
    expect(record).toMatchObject({
      sourceCode: "Total Rooms",
      sourceDescription: "Total Rooms",
      sourceAmount: 90,
      targetCode: VM_TOTAL_ROOMS_ACCOUNT.code,
      targetDescription: VM_TOTAL_ROOMS_ACCOUNT.name,
      mappedAmount: 90,
      propertyId: "bards-inn",
    });
  });

  it("uses GL account 90009-789, matching the hotels' own mapping update", () => {
    expect(VM_TOTAL_ROOMS_ACCOUNT).toEqual({
      code: "90009-789",
      name: "Total Rooms",
    });
  });

  it("routes to StatJE (not JE) via the 90xxx account code convention", () => {
    const record = buildVisualMatrixTotalRoomsRecord(
      { ...basePropertyConfig, roomsAvailable: 90 },
      "bards-inn",
    );
    expect(record?.targetCode).toMatch(/^90/);
  });

  it("produces distinct values per property, matching each hotel's real room count", () => {
    const sawtooth = buildVisualMatrixTotalRoomsRecord(
      { ...basePropertyConfig, roomsAvailable: 76 },
      "sawtooth-inn",
    );
    const windsor = buildVisualMatrixTotalRoomsRecord(
      { ...basePropertyConfig, roomsAvailable: 91 },
      "windsor-inn",
    );

    expect(sawtooth?.mappedAmount).toBe(76);
    expect(windsor?.mappedAmount).toBe(91);
  });
});
