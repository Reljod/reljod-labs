import { describe, expect, it } from "vitest";
import { areaName } from "./regions";

const nameOf = (c: string) =>
  ({ NL: "Netherlands", DE: "Germany", AU: "Australia" })[c] ?? c;

describe("areaName", () => {
  it("names one country by its name", () => {
    expect(areaName(["NL"], nameOf, new Set())).toBe("Netherlands");
  });
  it("names countries in one region by the region", () => {
    expect(areaName(["NL", "DE"], nameOf, new Set())).toBe("Europe");
  });
  it("prefers the countries that have Applications", () => {
    expect(areaName(["NL", "DE", "FR"], nameOf, new Set(["DE"]))).toBe(
      "Germany",
    );
  });
  it("counts countries across regions", () => {
    expect(areaName(["NL", "AU"], nameOf, new Set())).toBe("2 countries");
  });
});
