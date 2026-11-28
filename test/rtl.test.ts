import { describe, expect, it } from "vitest";
import { flipStyle, formatNumber, isRTL } from "../src/rtl";

describe("isRTL", () => {
  it("knows which languages read right to left", () => {
    expect(isRTL("ar")).toBe(true);
    expect(isRTL("ar-SA")).toBe(true);
    expect(isRTL("ur_PK")).toBe(true);
    expect(isRTL("he")).toBe(true);
    expect(isRTL("en-US")).toBe(false);
  });
});

describe("flipStyle", () => {
  it("mirrors left and right", () => {
    expect(flipStyle({ marginLeft: 8, paddingRight: 4, textAlign: "left", left: 0, color: "#111" })).toEqual({
      marginRight: 8,
      paddingLeft: 4,
      textAlign: "right",
      right: 0,
      color: "#111",
    });
  });

  it("swaps both sides when both are set", () => {
    expect(flipStyle({ marginLeft: 8, marginRight: 16 })).toEqual({ marginLeft: 16, marginRight: 8 });
  });
});

describe("formatNumber", () => {
  it("uses the locale's digits", () => {
    expect(formatNumber(12, "ar-u-nu-arab")).toBe("١٢");
    expect(formatNumber(1234.5, "en-US")).toBe("1,234.5");
  });
});
