import { describe, it, expect, vi, beforeEach, type Mock } from "vitest";
import {
  loadHotelKeyMapping,
  parseHotelKeyMappingWorkbook,
  hotelKeyMappingPrefix,
  HOTELKEY_NOT_MAPPED,
} from "./hotelkey-mapping-loader";
import * as ExcelJS from "exceljs";

vi.mock("@aws-sdk/client-s3");
vi.mock("../utils/retry");
vi.mock("../utils/logger", () => ({
  createCorrelatedLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

import { retryS3Operation } from "../utils/retry";
const mockRetryS3 = retryS3Operation as Mock;

const stubS3Client = {} as Parameters<typeof loadHotelKeyMapping>[0];

// ---- Helper: build an in-memory XLSX workbook matching the real 10-column layout ----
// Sheet is deliberately named something other than "Opera" to prove the
// loader picks the first worksheet by position, not by name.
async function buildTestWorkbook(
  rows: Array<{
    reportType?: "Accounting" | "Statistical";
    account: string | number;
    descr?: string;
    column?: string;
    multiplier?: number;
    subsidiary?: string | number;
    location?: string | number;
    subName?: string;
    glAcctCode?: string;
    glAcctName?: string;
  }>,
  sheetName = "HotelKey",
): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(sheetName);

  ws.addRow([
    "Report Type",
    "Account",
    "Descr",
    "Column",
    "Multiplier",
    "Subsidiary",
    "Location",
    "Sub Name",
    "Glacct Code",
    "Glacct Name",
  ]);

  for (const r of rows) {
    ws.addRow([
      r.reportType ?? "Accounting",
      r.account,
      r.descr ?? String(r.account),
      r.column ?? "Net Today",
      r.multiplier ?? 1,
      r.subsidiary ?? 10,
      r.location ?? 5,
      r.subName ?? "Holiday Inn Express - Ashland",
      r.glAcctCode ?? HOTELKEY_NOT_MAPPED,
      r.glAcctName ?? "",
    ]);
  }

  const buffer = await wb.xlsx.writeBuffer();
  return Buffer.from(buffer);
}

describe("hotelKeyMappingPrefix", () => {
  it("builds a per-property S3 subfolder prefix", () => {
    expect(hotelKeyMappingPrefix("holiday-inn-express-clover-lane")).toBe(
      "hotelkey/holiday-inn-express-clover-lane/",
    );
  });
});

describe("loadHotelKeyMapping", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns null when the property's subfolder has no XLSX files", async () => {
    mockRetryS3.mockResolvedValueOnce({ Contents: [] });

    const result = await loadHotelKeyMapping(
      stubS3Client,
      "test-bucket",
      "holiday-inn-express-clover-lane",
      "corr-1",
    );
    expect(result).toBeNull();
  });

  it("downloads the most-recent XLSX for that property and returns the parsed mapping", async () => {
    const xlsxBuffer = await buildTestWorkbook([
      {
        account: 1000,
        glAcctCode: "40110-634",
        glAcctName: "Room Revenue",
      },
    ]);

    mockRetryS3
      .mockResolvedValueOnce({
        Contents: [
          {
            Key: "hotelkey/holiday-inn-express-clover-lane/HIEX Mapping.xlsx",
            LastModified: new Date("2026-11-10"),
            Size: xlsxBuffer.length,
          },
        ],
      })
      .mockResolvedValueOnce({
        Body: {
          transformToByteArray: async () => new Uint8Array(xlsxBuffer),
        },
      });

    const result = await loadHotelKeyMapping(
      stubS3Client,
      "test-bucket",
      "holiday-inn-express-clover-lane",
      "corr-3",
    );

    expect(result).not.toBeNull();
    expect(result!.get("1000")?.[0].glAcctCode).toBe("40110-634");
  });

  it("selects the most recent XLSX when multiple are present for the same property", async () => {
    const olderBuffer = await buildTestWorkbook([
      { account: "OLD", glAcctCode: "99999-001" },
    ]);
    const newerBuffer = await buildTestWorkbook([
      { account: "NEW", glAcctCode: "40110-634" },
    ]);

    mockRetryS3
      .mockResolvedValueOnce({
        Contents: [
          {
            Key: "hotelkey/holiday-inn-express-clover-lane/older.xlsx",
            LastModified: new Date("2025-01-01"),
            Size: olderBuffer.length,
          },
          {
            Key: "hotelkey/holiday-inn-express-clover-lane/newer.xlsx",
            LastModified: new Date("2026-11-10"),
            Size: newerBuffer.length,
          },
        ],
      })
      .mockResolvedValueOnce({
        Body: {
          transformToByteArray: async () => new Uint8Array(newerBuffer),
        },
      });

    const result = await loadHotelKeyMapping(
      stubS3Client,
      "test-bucket",
      "holiday-inn-express-clover-lane",
      "corr-4",
    );
    expect(result!.has("NEW")).toBe(true);
    expect(result!.has("OLD")).toBe(false);
  });

  it("returns null when the S3 download body is undefined", async () => {
    mockRetryS3
      .mockResolvedValueOnce({
        Contents: [
          {
            Key: "hotelkey/holiday-inn-express-clover-lane/file.xlsx",
            LastModified: new Date(),
            Size: 100,
          },
        ],
      })
      .mockResolvedValueOnce({ Body: undefined });

    const result = await loadHotelKeyMapping(
      stubS3Client,
      "test-bucket",
      "holiday-inn-express-clover-lane",
      "corr-5",
    );
    expect(result).toBeNull();
  });

  it("returns null when retryS3Operation throws an error", async () => {
    mockRetryS3.mockRejectedValueOnce(new Error("S3 network failure"));

    const result = await loadHotelKeyMapping(
      stubS3Client,
      "test-bucket",
      "holiday-inn-express-clover-lane",
      "corr-6",
    );
    expect(result).toBeNull();
  });
});

describe("parseHotelKeyMappingWorkbook", () => {
  it("parses a basic mapping workbook regardless of sheet name", async () => {
    const buf = await buildTestWorkbook(
      [
        {
          reportType: "Accounting",
          account: 1000,
          column: "Net Today",
          glAcctCode: "40110-634",
          glAcctName: "Room Revenue",
        },
        {
          reportType: "Statistical",
          account: "ADR With Down Rooms",
          column: "Actual Today",
          multiplier: 1,
          glAcctCode: "90001-418",
          glAcctName: "ADR",
        },
      ],
      "SomeUnrelatedSheetName",
    );

    const mapping = await parseHotelKeyMappingWorkbook(buf);
    expect(mapping.size).toBe(2);

    const room = mapping.get("1000")![0];
    expect(room.reportType).toBe("Accounting");
    expect(room.column).toBe("Net Today");
    expect(room.glAcctCode).toBe("40110-634");

    const adr = mapping.get("ADR With Down Rooms")![0];
    expect(adr.reportType).toBe("Statistical");
    expect(adr.glAcctCode).toBe("90001-418");
  });

  it("stringifies numeric Account cells so they match CSV string codes", async () => {
    const buf = await buildTestWorkbook([{ account: 1306 }]);
    const mapping = await parseHotelKeyMappingWorkbook(buf);
    expect(mapping.has("1306")).toBe(true);
  });

  it("marks empty Glacct Code as Not Mapped", async () => {
    const buf = await buildTestWorkbook([{ account: "XYZ", glAcctCode: "" }]);
    const mapping = await parseHotelKeyMappingWorkbook(buf);
    expect(mapping.get("XYZ")?.[0].glAcctCode).toBe(HOTELKEY_NOT_MAPPED);
  });

  it("defaults Report Type to Accounting when the cell is blank or unrecognized", async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("HotelKey");
    ws.addRow([
      "Report Type",
      "Account",
      "Descr",
      "Column",
      "Multiplier",
      "Subsidiary",
      "Location",
      "Sub Name",
      "Glacct Code",
      "Glacct Name",
    ]);
    ws.addRow(["", "9999", "", "Net Today", 1, 10, 5, "", "40000-000", ""]);
    const buffer = Buffer.from(await wb.xlsx.writeBuffer());

    const mapping = await parseHotelKeyMappingWorkbook(buffer);
    expect(mapping.get("9999")?.[0].reportType).toBe("Accounting");
  });

  it("collects multiple entries for the same Account (dual mapping)", async () => {
    const buf = await buildTestWorkbook([
      { account: "CS_DEP", glAcctCode: "24000-263" },
      { account: "CS_DEP", glAcctCode: "10006-654" },
    ]);
    const mapping = await parseHotelKeyMappingWorkbook(buf);
    expect(mapping.size).toBe(1);
    const entries = mapping.get("CS_DEP")!;
    expect(entries.length).toBe(2);
    expect(entries[0].glAcctCode).toBe("24000-263");
    expect(entries[1].glAcctCode).toBe("10006-654");
  });

  it("skips rows with a blank Account", async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("HotelKey");
    ws.addRow([
      "Report Type",
      "Account",
      "Descr",
      "Column",
      "Multiplier",
      "Subsidiary",
      "Location",
      "Sub Name",
      "Glacct Code",
      "Glacct Name",
    ]);
    ws.addRow(["Accounting", "", "", "Net Today", 1, 10, 5, "", "", ""]);
    const buffer = Buffer.from(await wb.xlsx.writeBuffer());

    const mapping = await parseHotelKeyMappingWorkbook(buffer);
    expect(mapping.size).toBe(0);
  });

  it("throws when the workbook has no worksheets at all", async () => {
    const wb = new ExcelJS.Workbook();
    const buffer = Buffer.from(await wb.xlsx.writeBuffer());
    await expect(parseHotelKeyMappingWorkbook(buffer)).rejects.toThrow(
      /no worksheets/,
    );
  });
});
