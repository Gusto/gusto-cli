import { afterEach, describe, expect, test } from "bun:test";
import { routeFetch, TEST_AUTH, TEST_CONTEXT } from "../lib/test-support.ts";
import { payrollListHandler, renderPayrollList } from "./payroll.ts";

const processed = {
  uuid: "pr-1",
  payroll_uuid: "pr-1",
  check_date: "2026-01-16",
  pay_period: { start_date: "2026-01-01", end_date: "2026-01-15" },
  off_cycle: false,
  processed: true,
};
const draft = {
  payroll_uuid: "pr-2",
  check_date: "2026-01-30",
  pay_period: { start_date: "2026-01-16", end_date: "2026-01-31" },
  off_cycle: true,
  processed: false,
};

describe("renderPayrollList", () => {
  test("shows one row per payroll with type and status", () => {
    expect(renderPayrollList([processed, draft]).split("\n")).toEqual([
      "UUID  Check date  Pay period                Type       Status",
      "pr-1  2026-01-16  2026-01-01 to 2026-01-15  regular    processed",
      "pr-2  2026-01-30  2026-01-16 to 2026-01-31  off-cycle  unprocessed",
    ]);
  });

  test("labels external payrolls as external", () => {
    expect(renderPayrollList([{ ...processed, external: true, off_cycle: true }]).split("\n")[1]).toBe(
      "pr-1  2026-01-16  2026-01-01 to 2026-01-15  external  processed",
    );
  });

  test("adds a Gross column only when totals are included", () => {
    const out = renderPayrollList([{ ...processed, totals: { gross_pay: "1234.56" } }, draft]);
    expect(out.split("\n")).toEqual([
      "UUID  Check date  Pay period                Type       Status       Gross",
      "pr-1  2026-01-16  2026-01-01 to 2026-01-15  regular    processed    1234.56",
      "pr-2  2026-01-30  2026-01-16 to 2026-01-31  off-cycle  unprocessed",
    ]);
  });

  test("marks a calculated draft and leaves missing fields blank", () => {
    expect(renderPayrollList([{ uuid: "pr-3", processed: false, calculated_at: "2026-01-28T10:00:00Z" }])).toBe(
      "UUID  Check date  Pay period  Type  Status\npr-3                                calculated",
    );
  });

  test("says so when no payrolls match", () => {
    expect(renderPayrollList([])).toBe("No payrolls match these filters.");
  });
});

describe("payrollListHandler", () => {
  let restore: () => void = () => {};
  afterEach(() => restore());

  test("attaches the list renderer without changing the data", async () => {
    const routed = routeFetch([{ match: "/payrolls", status: 200, body: [processed] }]);
    restore = routed.restore;
    const result = await payrollListHandler({ ...TEST_AUTH })(TEST_CONTEXT);
    if (!result.ok) throw new Error("expected ok");
    expect(result.data).toEqual([processed]);
    expect(result.human?.()).toContain("pr-1  2026-01-16");
  });

  test("keeps the table when --include asks only for totals", async () => {
    const routed = routeFetch([{ match: "/payrolls", status: 200, body: [processed] }]);
    restore = routed.restore;
    const result = await payrollListHandler({ ...TEST_AUTH, include: "totals" })(TEST_CONTEXT);
    if (!result.ok) throw new Error("expected ok");
    expect(result.human).toBeDefined();
  });

  test("drops the table when --include asks for anything the table can't show", async () => {
    for (const include of ["risk_blockers", "totals,risk_blockers", "taxes", "payroll_status_meta", "reversals"]) {
      const routed = routeFetch([{ match: "/payrolls", status: 200, body: [processed] }]);
      const result = await payrollListHandler({ ...TEST_AUTH, include })(TEST_CONTEXT);
      routed.restore();
      if (!result.ok) throw new Error("expected ok");
      expect(result.data).toEqual([processed]);
      expect(result.human).toBeUndefined();
    }
  });
});
