import { describe, it, expect } from "vitest";
import { parseCsvMatrix, validateGuestCsv } from "../../src/domain/guests/csv";

describe("Unit — CSV Parser & Validator", () => {
  it("parses UTF-8 Vietnamese CSV with BOM, quoted commas, and escaped quotes", () => {
    const csv =
      '\uFEFFdisplay_name,salutation,party_size_limit,event_slugs,notes\n"Nguyễn, Minh Phương","Thân mời ""VIP""",3,vu-quy|thanh-hon,Bạn đại học\n';
    const matrix = parseCsvMatrix(csv);
    expect(matrix).toHaveLength(2);
    expect(matrix[1]).toEqual([
      "Nguyễn, Minh Phương",
      'Thân mời "VIP"',
      "3",
      "vu-quy|thanh-hon",
      "Bạn đại học",
    ]);
  });

  it("detects row errors and duplicate name warnings without auto-merging", () => {
    const csv = [
      "display_name,salutation,party_size_limit,event_slugs,facebook_url",
      "Nguyễn Minh Phương,Thân mời,2,vu-quy,https://facebook.com/demo1",
      "Nguyễn Minh Phương,Kính mời,1,thanh-hon,",
      ",Thân mời,2,vu-quy,",
      "Trần Bảo,Thân mời,99,vu-quy,",
      "Lê Hoa,Thân mời,2,unknown-evt,",
      "Phạm An,Thân mời,2,vu-quy,javascript:alert(1)",
    ].join("\n");

    const res = validateGuestCsv(csv, new Set(["vu-quy", "thanh-hon"]), new Map());
    expect(res.totalRows).toBe(6);
    expect(res.validRows).toHaveLength(2);
    expect(res.duplicateWarnings).toHaveLength(1);
    expect(res.duplicateWarnings[0]!.rowNumber).toBe(3);
    expect(res.errors).toHaveLength(4);
    expect(res.errors.map((e) => e.rowNumber)).toEqual([4, 5, 6, 7]);
  });
});
