import { describe, it, expect, vi } from "vitest";

vi.mock("../utils/logger", () => ({
  createCorrelatedLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

import {
  transformHotelKeyReportToJERecords,
  transformHotelKeyReportToStatJERecords,
} from "./hotelkey-transformation";
import { HotelKeyReportData } from "./hotelkey-report-parser";
import {
  HotelKeyMapping,
  HotelKeyMappingEntry,
  HOTELKEY_NOT_MAPPED,
} from "./hotelkey-mapping-loader";

function buildEntry(
  overrides: Partial<HotelKeyMappingEntry>,
): HotelKeyMappingEntry {
  return {
    reportType: "Accounting",
    account: "1000",
    description: "ACCOMMODATION",
    column: "Net Today",
    multiplier: 1,
    subsidiary: "10",
    location: "5",
    subName: "Holiday Inn Express - Ashland",
    glAcctCode: "40110-634",
    glAcctName: "Room Revenue",
    ...overrides,
  };
}

function buildMapping(entries: HotelKeyMappingEntry[]): HotelKeyMapping {
  const mapping: HotelKeyMapping = new Map();
  for (const entry of entries) {
    const existing = mapping.get(entry.account);
    if (existing) existing.push(entry);
    else mapping.set(entry.account, [entry]);
  }
  return mapping;
}

function buildReport(
  overrides: Partial<HotelKeyReportData> = {},
): HotelKeyReportData {
  return {
    chargeTypesByCode: new Map(),
    namedSections: [],
    ...overrides,
  };
}

describe("transformHotelKeyReportToJERecords", () => {
  it("emits a JE record for a resolved Accounting mapping row", () => {
    const report = buildReport({
      chargeTypesByCode: new Map([["1000", { "Net Today": 175.5 }]]),
    });
    const mapping = buildMapping([buildEntry({})]);

    const records = transformHotelKeyReportToJERecords(
      report,
      mapping,
      "corr-1",
    );

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      sourceCode: "1000",
      sourceAmount: 175.5,
      targetCode: "40110-634",
      targetDescription: "Room Revenue",
      mappedAmount: 175.5,
    });
  });

  it("applies the multiplier to flip sign (e.g. payment methods)", () => {
    const report = buildReport({
      chargeTypesByCode: new Map([["VISA", { "Net Today": 2756.69 }]]),
    });
    const mapping = buildMapping([
      buildEntry({
        account: "VISA",
        multiplier: -1,
        glAcctCode: "10030-531",
        glAcctName: "Cash in Bank",
      }),
    ]);

    const records = transformHotelKeyReportToJERecords(
      report,
      mapping,
      "corr-2",
    );
    expect(records[0].mappedAmount).toBe(-2756.69);
  });

  it("skips rows with glAcctCode = Not Mapped", () => {
    const report = buildReport({
      chargeTypesByCode: new Map([["9999", { "Net Today": 100 }]]),
    });
    const mapping = buildMapping([
      buildEntry({ account: "9999", glAcctCode: HOTELKEY_NOT_MAPPED }),
    ]);

    const records = transformHotelKeyReportToJERecords(
      report,
      mapping,
      "corr-3",
    );
    expect(records).toHaveLength(0);
  });

  it("skips rows that resolve to a zero mapped amount", () => {
    const report = buildReport({
      chargeTypesByCode: new Map([["1000", { "Net Today": 0 }]]),
    });
    const mapping = buildMapping([buildEntry({})]);

    const records = transformHotelKeyReportToJERecords(
      report,
      mapping,
      "corr-4",
    );
    expect(records).toHaveLength(0);
  });

  it("skips and does not throw when a row can't be resolved in the report", () => {
    const report = buildReport(); // empty report, nothing to resolve
    const mapping = buildMapping([buildEntry({})]);

    const records = transformHotelKeyReportToJERecords(
      report,
      mapping,
      "corr-5",
    );
    expect(records).toHaveLength(0);
  });

  it("ignores Statistical entries entirely", () => {
    const report = buildReport({
      chargeTypesByCode: new Map([["1000", { "Net Today": 100 }]]),
    });
    const mapping = buildMapping([buildEntry({ reportType: "Statistical" })]);

    const records = transformHotelKeyReportToJERecords(
      report,
      mapping,
      "corr-6",
    );
    expect(records).toHaveLength(0);
  });

  describe("Visa/MC/Discover combining", () => {
    const cardEntry = (
      account: string,
      glAcctCode = "10030-531",
    ): HotelKeyMappingEntry =>
      buildEntry({
        account,
        description: account,
        multiplier: 1,
        glAcctCode,
        glAcctName: "Cash in Checking",
      });

    it("combines VISA, MASTER and DISCOVER into one Visa/MC/Discover row", () => {
      const report = buildReport({
        chargeTypesByCode: new Map([
          ["VISA", { "Net Today": 100 }],
          ["MASTER", { "Net Today": 50 }],
          ["DISCOVER", { "Net Today": 25 }],
        ]),
      });
      const mapping = buildMapping([
        cardEntry("VISA"),
        cardEntry("MASTER"),
        cardEntry("DISCOVER"),
      ]);

      const records = transformHotelKeyReportToJERecords(
        report,
        mapping,
        "corr-7",
      );

      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        sourceDescription: "Visa/MC/Discover",
        paymentMethod: "Visa/MC/Discover",
        targetCode: "10030-531",
        mappedAmount: 175,
      });
    });

    it("still combines when Discover is zero (Visa + MasterCard only)", () => {
      const report = buildReport({
        chargeTypesByCode: new Map([
          ["VISA", { "Net Today": 4978.58 }],
          ["MASTER", { "Net Today": 3115.44 }],
          ["DISCOVER", { "Net Today": 0 }],
        ]),
      });
      const mapping = buildMapping([
        cardEntry("VISA"),
        cardEntry("MASTER"),
        cardEntry("DISCOVER"),
      ]);

      const records = transformHotelKeyReportToJERecords(
        report,
        mapping,
        "corr-8",
      );

      expect(records).toHaveLength(1);
      expect(records[0].sourceDescription).toBe("Visa/MC/Discover");
      expect(records[0].mappedAmount).toBeCloseTo(8094.02, 2);
    });

    it("never combines AMEX and keeps it as its own row", () => {
      const report = buildReport({
        chargeTypesByCode: new Map([
          ["VISA", { "Net Today": 100 }],
          ["MASTER", { "Net Today": 50 }],
          ["AMEX", { "Net Today": 30 }],
        ]),
      });
      const mapping = buildMapping([
        cardEntry("VISA"),
        cardEntry("MASTER"),
        cardEntry("AMEX"),
      ]);

      const records = transformHotelKeyReportToJERecords(
        report,
        mapping,
        "corr-9",
      );

      expect(records).toHaveLength(2);
      const combined = records.find(
        (r) => r.sourceDescription === "Visa/MC/Discover",
      );
      const amex = records.find((r) => r.sourceCode === "AMEX");
      expect(combined?.mappedAmount).toBe(150);
      expect(amex?.mappedAmount).toBe(30);
    });

    it("keeps separate rows when the cards map to different GL accounts", () => {
      const report = buildReport({
        chargeTypesByCode: new Map([
          ["VISA", { "Net Today": 100 }],
          ["MASTER", { "Net Today": 50 }],
        ]),
      });
      const mapping = buildMapping([
        cardEntry("VISA", "10030-531"),
        cardEntry("MASTER", "10031-532"),
      ]);

      const records = transformHotelKeyReportToJERecords(
        report,
        mapping,
        "corr-10",
      );

      expect(records.map((r) => r.sourceCode).sort()).toEqual([
        "MASTER",
        "VISA",
      ]);
      expect(records.some((r) => r.paymentMethod)).toBe(false);
    });

    it("does not 'combine' a single card row", () => {
      const report = buildReport({
        chargeTypesByCode: new Map([["VISA", { "Net Today": 100 }]]),
      });
      const mapping = buildMapping([cardEntry("VISA")]);

      const records = transformHotelKeyReportToJERecords(
        report,
        mapping,
        "corr-11",
      );

      expect(records).toHaveLength(1);
      expect(records[0].sourceCode).toBe("VISA");
      expect(records[0].paymentMethod).toBeUndefined();
    });

    it("emits nothing when the combined amount nets to zero", () => {
      const report = buildReport({
        chargeTypesByCode: new Map([
          ["VISA", { "Net Today": 0 }],
          ["MASTER", { "Net Today": 0 }],
        ]),
      });
      const mapping = buildMapping([cardEntry("VISA"), cardEntry("MASTER")]);

      expect(
        transformHotelKeyReportToJERecords(report, mapping, "corr-12"),
      ).toHaveLength(0);
    });

    it("keeps the combined row at the position of the first card row", () => {
      const report = buildReport({
        chargeTypesByCode: new Map([
          ["1000", { "Net Today": 500 }],
          ["VISA", { "Net Today": 100 }],
          ["MASTER", { "Net Today": 50 }],
          ["AMEX", { "Net Today": 30 }],
        ]),
      });
      const mapping = buildMapping([
        buildEntry({ account: "1000" }),
        cardEntry("VISA"),
        cardEntry("MASTER"),
        cardEntry("AMEX"),
      ]);

      const records = transformHotelKeyReportToJERecords(
        report,
        mapping,
        "corr-13",
      );

      expect(records.map((r) => r.sourceDescription)).toEqual([
        "ACCOMMODATION",
        "Visa/MC/Discover",
        "AMEX",
      ]);
    });
  });
});

describe("transformHotelKeyReportToStatJERecords", () => {
  it("emits a StatJE record for a resolved Statistical mapping row", () => {
    const report = buildReport({
      namedSections: [
        {
          columns: [
            "Type",
            "Actual Today",
            "M-T-D",
            "LY-M-T-D",
            "Y-T-D",
            "LY-T-D",
          ],
          rowsByName: new Map([
            ["ADR With Down Rooms", { "Actual Today": 123.8, "M-T-D": 123.22 }],
          ]),
        },
      ],
    });
    const mapping = buildMapping([
      buildEntry({
        reportType: "Statistical",
        account: "ADR With Down Rooms",
        column: "Actual Today",
        glAcctCode: "90001-418",
        glAcctName: "ADR",
      }),
    ]);

    const records = transformHotelKeyReportToStatJERecords(
      report,
      mapping,
      "corr-8",
    );
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      sourceCode: "ADR With Down Rooms",
      sourceAmount: 123.8,
      targetCode: "90001-418",
      mappedAmount: 123.8,
    });
  });

  it("does NOT skip a zero-value Statistical row (zero occupancy is still meaningful)", () => {
    const report = buildReport({
      namedSections: [
        {
          columns: ["Type", "Actual Today"],
          rowsByName: new Map([["Out of Order", { "Actual Today": 0 }]]),
        },
      ],
    });
    const mapping = buildMapping([
      buildEntry({
        reportType: "Statistical",
        account: "Out of Order",
        column: "Actual Today",
        glAcctCode: "90005-424",
        glAcctName: "Out of Service",
      }),
    ]);

    const records = transformHotelKeyReportToStatJERecords(
      report,
      mapping,
      "corr-9",
    );
    expect(records).toHaveLength(1);
    expect(records[0].mappedAmount).toBe(0);
  });

  it("ignores Accounting entries entirely", () => {
    const report = buildReport({
      chargeTypesByCode: new Map([["1000", { "Net Today": 100 }]]),
    });
    const mapping = buildMapping([buildEntry({ reportType: "Accounting" })]);

    const records = transformHotelKeyReportToStatJERecords(
      report,
      mapping,
      "corr-10",
    );
    expect(records).toHaveLength(0);
  });
});
