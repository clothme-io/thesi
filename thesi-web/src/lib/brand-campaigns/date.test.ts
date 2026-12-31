import { describe, expect, it } from "vitest";
import { oneMonthFromDateInputValue, toDateInputValue } from "./date";

describe("toDateInputValue", () => {
  it("keeps YYYY-MM-DD values", () => {
    expect(toDateInputValue("2026-08-14")).toBe("2026-08-14");
  });

  it("strips time from ISO timestamps", () => {
    expect(toDateInputValue("2026-08-14T00:00:00.000Z")).toBe("2026-08-14");
  });
});

it.each([
  ["2027-01-31", "2027-02-28"],
  ["2028-01-31", "2028-02-29"],
  ["2027-12-31", "2028-01-31"],
])("defaults one calendar month after %s to %s", (start, end) => {
  expect(oneMonthFromDateInputValue(start)).toBe(end);
});
