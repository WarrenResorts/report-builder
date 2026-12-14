import { describe, it, expect } from "vitest";
import {
  parseHotelKeyReport,
  resolveHotelKeyValue,
  parseHotelKeyAmount,
  parseHotelKeyCsvRow,
  parseHotelKeyBusinessDate,
} from "./hotelkey-report-parser";

describe("parseHotelKeyCsvRow", () => {
  it("splits plain comma-separated values", () => {
    expect(parseHotelKeyCsvRow("CASH,0.00,167.92")).toEqual([
      "CASH",
      "0.00",
      "167.92",
    ]);
  });

  it("keeps commas inside quoted fields intact", () => {
    expect(parseHotelKeyCsvRow('ACCOMMODATION,RR,"2,571.06",-22.41')).toEqual([
      "ACCOMMODATION",
      "RR",
      "2,571.06",
      "-22.41",
    ]);
  });

  it("handles escaped double quotes inside a quoted field", () => {
    expect(parseHotelKeyCsvRow('"Say ""hi""",1')).toEqual(['Say "hi"', "1"]);
  });
});

describe("parseHotelKeyAmount", () => {
  it("parses plain decimals", () => {
    expect(parseHotelKeyAmount("0.00")).toBe(0);
    expect(parseHotelKeyAmount("175.00")).toBe(175);
  });

  it("strips thousands-separator commas", () => {
    expect(parseHotelKeyAmount("2,571.06")).toBe(2571.06);
    expect(parseHotelKeyAmount("40,636.75")).toBe(40636.75);
  });

  it("handles negative values", () => {
    expect(parseHotelKeyAmount("-22.41")).toBe(-22.41);
  });

  it("returns 0 for empty or non-numeric input", () => {
    expect(parseHotelKeyAmount("")).toBe(0);
    expect(parseHotelKeyAmount("   ")).toBe(0);
  });
});

describe("parseHotelKeyBusinessDate", () => {
  it("extracts the business date as one day before the filename date (raw form)", () => {
    expect(
      parseHotelKeyBusinessDate(
        "Nov 10, 2026-HSAOR-Holiday Inn Express and Suites Ashland-final-audit.csv",
      ),
    ).toBe("2026-11-09");
  });

  it("extracts the business date from the sanitized (underscored) form", () => {
    expect(
      parseHotelKeyBusinessDate(
        "Nov_10_2026-HSAOR-Holiday_Inn_Express_and_Suites_Ashland-final-audit.csv",
      ),
    ).toBe("2026-11-09");
  });

  it("extracts the business date from the name as stored in S3 (copy suffix + unique ID)", () => {
    expect(
      parseHotelKeyBusinessDate(
        "daily-files/holiday-inn-express-clover-lane/2026-12-10/Nov_10_2026-HSAOR-Holiday_Inn_Express_and_Suites_Ashland-final-audit_1__3509012b.csv",
      ),
    ).toBe("2026-11-09");
  });

  it("works from a full S3 key, not just a bare filename", () => {
    expect(
      parseHotelKeyBusinessDate(
        "daily-files/holiday-inn-express-clover-lane/2026-11-10/Nov_10_2026-HSAOR-final-audit.csv",
      ),
    ).toBe("2026-11-09");
  });

  it("handles month-end rollover correctly", () => {
    expect(parseHotelKeyBusinessDate("Mar_1_2026-final-audit.csv")).toBe(
      "2026-02-28",
    );
  });

  it("returns null for a filename with no leading date", () => {
    expect(parseHotelKeyBusinessDate("final-audit.csv")).toBeNull();
  });

  it("returns null for an unrecognized month abbreviation", () => {
    expect(parseHotelKeyBusinessDate("Xyz_10_2026-final-audit.csv")).toBeNull();
  });
});

describe("parseHotelKeyReport", () => {
  it("merges charge-type-code rows across multiple repeated header blocks", () => {
    const csv = [
      '"Charge Type Name","Charge Type Code","Actual Today","Adjusted","Adjusted Transferred","Net Today","M-T-D","LY-M-T-D","Variance","Y-T-D","LY-T-D","Variance"',
      "ACCOMMODATION,1000,0.00,0.00,0.00,0.00,161.15,0.00,161.15,171.15,0.00,171.15",
      'ACCOMMODATION,RR,"2,571.06",-22.41,0.00,"2,548.65","40,636.75",0.00,"40,636.75","61,160.75",0.00,"61,160.75"',
      'Totals,,"2,746.06",-22.41,0.00,"2,723.65","42,388.67",0.00,"42,388.67","63,629.07",0.00,"63,629.07"',
      "",
      '"Charge Type Name","Charge Type Code","Actual Today","Adjusted","Adjusted Transferred","Net Today","M-T-D","LY-M-T-D","Variance","Y-T-D","LY-T-D","Variance"',
      "",
      '"Charge Type Name","Charge Type Code","Actual Today","Adjusted","Adjusted Transferred","Net Today","M-T-D","LY-M-T-D","Variance","Y-T-D","LY-T-D","Variance"',
      "BAD DEBT WRITE OFF,7600,0.00,0.00,0.00,0.00,0.00,0.00,0.00,0.00,0.00,0.00",
      "Totals,,0.00,0.00,0.00,0.00,0.00,0.00,0.00,0.00,0.00,0.00",
    ].join("\n");

    const report = parseHotelKeyReport(csv);

    expect(report.chargeTypesByCode.get("1000")?.["Net Today"]).toBe(0);
    expect(report.chargeTypesByCode.get("RR")?.["Net Today"]).toBe(2548.65);
    expect(report.chargeTypesByCode.get("7600")?.["Net Today"]).toBe(0);
    // the empty stray header block contributes nothing and doesn't crash
    expect(report.chargeTypesByCode.size).toBe(3);
  });

  it("skips grand-total rows", () => {
    const csv = [
      '"Charge Type Name","Charge Type Code","Net Today"',
      "ACCOMMODATION,1000,100.00",
      "Totals,,100.00",
    ].join("\n");

    const report = parseHotelKeyReport(csv);
    expect(report.chargeTypesByCode.has("")).toBe(false);
    expect(report.chargeTypesByCode.get("1000")?.["Net Today"]).toBe(100);
  });

  it("keeps the first occurrence when a header has a duplicate column name", () => {
    const csv = [
      '"Charge Type Name","Charge Type Code","Net Today","Variance","Y-T-D","Variance"',
      "ACCOMMODATION,1000,5.00,1.00,9.00,2.00",
    ].join("\n");

    const report = parseHotelKeyReport(csv);
    // first "Variance" (index 3, value 1.00) must win, not the second (2.00)
    expect(report.chargeTypesByCode.get("1000")?.["Variance"]).toBe(1);
  });
});

describe("resolveHotelKeyValue — section-aware disambiguation", () => {
  // This reproduces the three real collisions confirmed in the sample HotelKey
  // report: identical row names appearing in two structurally different
  // blocks with different numbers. See hotelkey-report-parser.ts module doc.
  const csv = [
    // Charge-type-code block: "BAD DEBT WRITE OFF" as a code row (7600)
    '"Charge Type Name","Charge Type Code","Net Today"',
    "BAD DEBT WRITE OFF,7600,0.00",
    "",
    // Payment Method block: "BAD DEBT WRITE OFF" as a payment-method name
    '"PAYMENT METHOD:","Net Today","M-T-D"',
    "BAD DEBT WRITE OFF,0.00,169.48",
    "",
    // Cash-drawer reconciliation block: "In House"/"Advance Deposit"/"Direct Bill"
    // with NO "Net Change" column at all
    '"Type","Actual Today","Adjusted","Net Today","M-T-D"',
    "In House,0.00,0.00,0.00,167.92",
    "Advance Deposit,0.00,0.00,0.00,0.00",
    "Direct Bill,0.00,0.00,0.00,0.00",
    "",
    // Ledger Balances block: same names, "Net Change" column, different numbers
    '"Ledger Name","Opening Balance","Net Change","Closing Balance"',
    'In House,"3,195.20",-706.26,"2,488.94"',
    "Advance Deposit,-107.80,0.00,-107.80",
    'Direct Bill,"19,571.61",103.86,"19,675.47"',
  ].join("\n");

  const report = parseHotelKeyReport(csv);

  it("resolves 'In House' + Net Change to the Ledger Balances block, not the cash-recon block", () => {
    expect(resolveHotelKeyValue(report, "In House", "Net Change")).toBe(
      -706.26,
    );
  });

  it("resolves 'Advance Deposit' + Net Change to the Ledger Balances block", () => {
    expect(resolveHotelKeyValue(report, "Advance Deposit", "Net Change")).toBe(
      0,
    );
  });

  it("resolves 'Direct Bill' + Net Change to the Ledger Balances block", () => {
    expect(resolveHotelKeyValue(report, "Direct Bill", "Net Change")).toBe(
      103.86,
    );
  });

  it("resolves 'In House' + Net Today to the cash-recon block (no Net Change column there)", () => {
    expect(resolveHotelKeyValue(report, "In House", "Net Today")).toBe(0);
  });

  it("resolves charge-code 7600 (not the name) to the charge-type block", () => {
    expect(resolveHotelKeyValue(report, "7600", "Net Today")).toBe(0);
  });

  it("resolves the literal name 'BAD DEBT WRITE OFF' to the Payment Method block, never the charge-type block", () => {
    // Code-keyed map is indexed by code only ("7600"), so the literal name
    // never matches there — only the name-keyed Payment Method block does.
    expect(resolveHotelKeyValue(report, "BAD DEBT WRITE OFF", "M-T-D")).toBe(
      169.48,
    );
  });

  it("returns undefined when neither the name nor the column can be resolved", () => {
    expect(resolveHotelKeyValue(report, "NOT A REAL ROW", "Net Today")).toBe(
      undefined,
    );
    expect(resolveHotelKeyValue(report, "In House", "Not A Real Column")).toBe(
      undefined,
    );
  });
});
