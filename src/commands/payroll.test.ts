import { afterEach, describe, expect, test } from "bun:test";
import { Command } from "commander";
import { type ApiClient, PollTimeoutError } from "../lib/api-client.ts";
import { ExitCode } from "../lib/exit-codes.ts";
import { routeFetch, stubApiClient, stubGlobalFetch, TEST_CONTEXT } from "../lib/test-support.ts";
import {
  buildPayrollListQuery,
  buildPayrollReceiptQuery,
  buildPayrollShowQuery,
  buildPayrollUpdateFromCsv,
  employeesNeedingJobUuidInference,
  executePayrollCalculate,
  inferMissingJobUuids,
  isPayrollCalculated,
  isPayrollCalculationFailed,
  payrollReceiptHandler,
  type PayrollUpdateBody,
  registerPayrollCommand,
  renderPayrollShow,
} from "./payroll.ts";

let restore: () => void = () => {};
afterEach(() => restore());

describe("buildPayrollShowQuery", () => {
  test("no include yields an empty query", () => {
    expect(buildPayrollShowQuery({})).toEqual({ ok: true, query: {} });
  });

  test("passes a valid include through verbatim", () => {
    expect(buildPayrollShowQuery({ include: "totals,taxes" })).toEqual({
      ok: true,
      query: { include: "totals,taxes" },
    });
  });

  test("accepts whitespace-padded tokens (the server strips them)", () => {
    const result = buildPayrollShowQuery({ include: "totals, taxes" });
    expect(result.ok).toBe(true);
  });

  test("rejects an unknown include token with a blocked_on entry", () => {
    const result = buildPayrollShowQuery({ include: "totals,bogus" });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.blocked[0]?.field).toBe("include");
    expect(result.blocked[0]?.reason).toContain("'bogus'");
  });

  test("rejects employee_compensations (not a valid show include)", () => {
    const result = buildPayrollShowQuery({ include: "employee_compensations" });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.blocked[0]?.reason).toContain("employee_compensations");
  });

  test("drops a tokenless-truthy --include rather than leaking it to the API", () => {
    for (const raw of [",", " ", "\n", ", ,"]) {
      expect(buildPayrollShowQuery({ include: raw })).toEqual({ ok: true, query: {} });
    }
  });
});

describe("payroll show --help", () => {
  function showHelp(): string {
    const program = new Command();
    registerPayrollCommand(program);
    const show = program.commands.find((c) => c.name() === "payroll")?.commands.find((c) => c.name() === "show");
    expect(show).toBeDefined();
    let out = "";
    show?.configureOutput({ writeOut: (str) => (out += str) });
    show?.outputHelp();
    return out;
  }

  test("says totals come back by default once calculated, not only via --include", () => {
    const help = showHelp();
    expect(help).toContain("totals come back once calculated");
    expect(help).toContain("totals come back by default once the payroll has been calculated");
    expect(help).toContain("An uncalculated draft returns");
    expect(help).not.toContain("returned only when you request them with --include");
    expect(help).not.toContain("totals and taxes are opt-in");
  });
});

describe("renderPayrollShow", () => {
  test("renders overview, totals, and a compensation table", () => {
    const out = renderPayrollShow({
      uuid: "pay-1",
      processed: true,
      check_date: "2026-07-15",
      pay_period: { start_date: "2026-07-01", end_date: "2026-07-15" },
      totals: { gross_pay: "1600.00", net_pay: "1200.00", employer_taxes: "150.00" },
      employee_compensations: [{ employee_uuid: "ee-1", gross_pay: "1600.00", net_pay: "1200.00" }],
    });
    expect(out).toContain("pay-1");
    expect(out).toContain("processed");
    expect(out).toContain("2026-07-01 to 2026-07-15");
    expect(out).toContain("Gross pay");
    expect(out).toContain("1600.00");
    expect(out).toContain("ee-1");
  });

  test("derives status from processed/calculated_at (no processing_status field exists)", () => {
    // Give each a comp so the empty-state hint (which mentions "calculated") can't pollute the
    // status assertion.
    const comp = [{ employee_uuid: "ee-1" }];
    expect(renderPayrollShow({ uuid: "pay-1", processed: false, employee_compensations: comp })).toMatch(
      /Status\s+unprocessed/,
    );
    expect(
      renderPayrollShow({
        uuid: "pay-1",
        processed: false,
        calculated_at: "2026-07-01T00:00:00Z",
        employee_compensations: comp,
      }),
    ).toMatch(/Status\s+calculated/);
    expect(renderPayrollShow({ uuid: "pay-1", processed: true, employee_compensations: comp })).toMatch(
      /Status\s+processed/,
    );
  });

  test("omits the totals block when totals are absent", () => {
    const out = renderPayrollShow({ uuid: "pay-1", employee_compensations: [{ employee_uuid: "ee-1" }] });
    expect(out).not.toContain("Totals");
    expect(out).toContain("ee-1");
  });

  test("omits the pay period line when only one date is present", () => {
    const out = renderPayrollShow({ uuid: "pay-1", pay_period: { start_date: "2026-07-01" } });
    expect(out).not.toContain("Pay period");
    expect(out).toContain("pay-1");
  });

  test("filters out non-object compensation entries without crashing", () => {
    const out = renderPayrollShow({ uuid: "pay-1", employee_compensations: [null, "nope"] });
    expect(out).toContain("has been calculated");
    expect(out).toContain("pay-1");
  });

  test("coerces non-string scalar compensation values instead of crashing", () => {
    const out = renderPayrollShow({
      uuid: "pay-1",
      employee_compensations: [{ employee_uuid: "ee-1", gross_pay: 1600, net_pay: null }],
    });
    expect(out).toContain("ee-1");
    expect(out).toContain("1600");
  });

  test("names each compensation row and keeps the UUID alongside it", () => {
    const out = renderPayrollShow({
      uuid: "pay-1",
      employee_compensations: [
        { employee_uuid: "ee-1", first_name: "Alex", last_name: "Rivera", gross_pay: "1600.00", net_pay: "1200.00" },
      ],
    });
    expect(out).toMatch(/Employee\s+UUID\s+Gross\s+Net/);
    expect(out).toMatch(/Alex Rivera\s+ee-1\s+1600\.00\s+1200\.00/);
  });

  test("prefers the preferred first name, matching employee list", () => {
    const out = renderPayrollShow({
      uuid: "pay-1",
      employee_compensations: [
        { employee_uuid: "ee-1", first_name: "Alexander", preferred_first_name: "Alex", last_name: "Rivera" },
        { employee_uuid: "ee-2", first_name: "Samuel", preferred_first_name: " ", last_name: "Chen" },
        { employee_uuid: "ee-3", first_name: "Jordan", preferred_first_name: "\u001b", last_name: "Lee" },
      ],
    });
    expect(out).toMatch(/^Alex Rivera +ee-1$/m);
    expect(out).not.toContain("Alexander");
    expect(out).toMatch(/^Samuel Chen +ee-2$/m);
    expect(out).toMatch(/^Jordan Lee +ee-3$/m);
  });

  test("uses whichever name part is present", () => {
    const out = renderPayrollShow({
      uuid: "pay-1",
      employee_compensations: [
        { employee_uuid: "ee-1", first_name: "Alex", last_name: " " },
        { employee_uuid: "ee-2", last_name: "Rivera" },
        { employee_uuid: "ee-3", first_name: " ", last_name: "Chen" },
      ],
    });
    expect(out).toMatch(/^Alex +ee-1$/m);
    expect(out).toMatch(/^Rivera +ee-2$/m);
    expect(out).toMatch(/^Chen +ee-3$/m);
  });

  test("leaves the Employee cell blank when the name is missing or not a string", () => {
    const out = renderPayrollShow({
      uuid: "pay-1",
      employee_compensations: [
        { employee_uuid: "ee-1", first_name: "Alex", gross_pay: "10.00" },
        { employee_uuid: "ee-2", gross_pay: "20.00" },
        { employee_uuid: "ee-3", first_name: "", last_name: null, gross_pay: "30.00" },
        { employee_uuid: "ee-4", first_name: 42, gross_pay: "40.00" },
      ],
    });
    expect(out).toMatch(/^ +ee-2 +20\.00$/m);
    expect(out).toMatch(/^ +ee-3 +30\.00$/m);
    expect(out).toMatch(/^ +ee-4 +40\.00$/m);
  });

  test("replaces control, line-separator and bidi characters in names", () => {
    const out = renderPayrollShow({
      uuid: "pay-1",
      employee_compensations: [
        { employee_uuid: "ee-1", first_name: "\u001b[31mAlex", last_name: "Ri\nvera", gross_pay: "10.00" },
        { employee_uuid: "ee-2", first_name: "\u001b\r\t", gross_pay: "20.00" },
        { employee_uuid: "ee-3", first_name: "\u202eSam", last_name: "Ch\u2028en", gross_pay: "30.00" },
      ],
    });
    for (const ch of ["\u001b", "\r", "\t", "\u202e", "\u2028"]) expect(out).not.toContain(ch);
    expect(out).toMatch(/^Sam Ch en +ee-3 +30\.00$/m);
    expect(out).toMatch(/^\[31mAlex Ri vera +ee-1 +10\.00$/m);
    expect(out).toMatch(/^ +ee-2 +20\.00$/m);
  });

  test("strips invisible format characters so look-alike names render identically", () => {
    const out = renderPayrollShow({
      uuid: "pay-1",
      employee_compensations: [
        { employee_uuid: "ee-1", first_name: "Al\u200bex", last_name: "Rivera\ufeff", gross_pay: "10.00" },
      ],
    });
    expect(out).toMatch(/^Alex Rivera +ee-1 +10\.00$/m);
  });

  test("renders a named row with no UUID", () => {
    const out = renderPayrollShow({
      uuid: "pay-1",
      employee_compensations: [{ first_name: "Alex", last_name: "Rivera", gross_pay: "10.00", net_pay: "8.00" }],
    });
    expect(out).toMatch(/^Alex Rivera +10\.00 +8\.00$/m);
  });

  test("still renders gross and net when there is neither a name nor a UUID", () => {
    const out = renderPayrollShow({
      uuid: "pay-1",
      employee_compensations: [{ gross_pay: "10.00", net_pay: "8.00" }],
    });
    expect(out).toContain("Employee compensations");
    expect(out).toMatch(/^ +10\.00 +8\.00$/m);
  });

  test("shows a not-yet-calculated hint when there are no compensations", () => {
    const out = renderPayrollShow({ uuid: "pay-1", processed: false, employee_compensations: [] });
    expect(out).toContain("has been calculated");
  });

  test("tolerates a malformed (non-array) compensations body", () => {
    const out = renderPayrollShow({ uuid: "pay-1", employee_compensations: "nope" });
    expect(out).toContain("has been calculated");
    expect(out).toContain("pay-1");
  });
});

describe("buildPayrollListQuery", () => {
  test("no options applies the client-side defaults: both statuses and regular payroll type", () => {
    expect(buildPayrollListQuery({})).toEqual({
      ok: true,
      query: { processing_statuses: "processed,unprocessed", payroll_types: "regular" },
    });
  });

  test("an explicit --processing-status overrides the default", () => {
    expect(buildPayrollListQuery({ processingStatus: "processed" })).toEqual({
      ok: true,
      query: { processing_statuses: "processed", payroll_types: "regular" },
    });
  });

  test("an explicit unprocessed-only filter is preserved", () => {
    expect(buildPayrollListQuery({ processingStatus: "unprocessed" })).toEqual({
      ok: true,
      query: { processing_statuses: "unprocessed", payroll_types: "regular" },
    });
  });

  test("an explicit --payroll-type overrides the regular default", () => {
    expect(buildPayrollListQuery({ payrollType: "off_cycle" })).toEqual({
      ok: true,
      query: { processing_statuses: "processed,unprocessed", payroll_types: "off_cycle" },
    });
  });

  test("an empty filter value falls back to its default instead of dropping the param", () => {
    expect(buildPayrollListQuery({ processingStatus: "", payrollType: "" })).toEqual({
      ok: true,
      query: { processing_statuses: "processed,unprocessed", payroll_types: "regular" },
    });
  });

  test("a tokenless-truthy filter value falls back to its default (same as the empty-string case)", () => {
    for (const raw of [",", " ", "\n", ", ,"]) {
      expect(buildPayrollListQuery({ processingStatus: raw, payrollType: raw })).toEqual({
        ok: true,
        query: { processing_statuses: "processed,unprocessed", payroll_types: "regular" },
      });
    }
  });

  test("a tokenless-truthy value on a passthrough flag is dropped rather than leaking to the API", () => {
    expect(buildPayrollListQuery({ sortOrder: " ", include: ",", dateFilterBy: "\n" })).toEqual({
      ok: true,
      query: { processing_statuses: "processed,unprocessed", payroll_types: "regular" },
    });
  });

  test("a whitespace-only --date-filter-by does not narrow the processing_statuses default", () => {
    for (const raw of ["", " ", "\n"]) {
      expect(buildPayrollListQuery({ dateFilterBy: raw })).toEqual({
        ok: true,
        query: { processing_statuses: "processed,unprocessed", payroll_types: "regular" },
      });
    }
  });

  test("a bare comma on a single-value flag is invalid (the whole string is one token, not tokenless)", () => {
    const result = buildPayrollListQuery({ sortOrder: "," });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.blocked).toContainEqual(expect.objectContaining({ field: "sort-order" }));
  });

  test("maps every flag to its API param name", () => {
    const result = buildPayrollListQuery({
      processingStatus: "processed",
      payrollType: "regular,off_cycle",
      startDate: "2026-01-01",
      endDate: "2026-03-01",
      dateFilterBy: "check_date",
      include: "taxes",
      sortOrder: "desc",
    });
    expect(result).toEqual({
      ok: true,
      query: {
        processing_statuses: "processed",
        payroll_types: "regular,off_cycle",
        start_date: "2026-01-01",
        end_date: "2026-03-01",
        date_filter_by: "check_date",
        include: "taxes",
        sort_order: "desc",
      },
    });
  });

  test("omits unsupplied flags but still applies the processing_statuses and payroll_types defaults", () => {
    expect(buildPayrollListQuery({ startDate: "2026-01-01" })).toEqual({
      ok: true,
      query: { processing_statuses: "processed,unprocessed", payroll_types: "regular", start_date: "2026-01-01" },
    });
  });

  test("rejects a malformed start-date with a blocked_on entry", () => {
    const result = buildPayrollListQuery({ startDate: "01-01-2026" });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.blocked).toContainEqual(expect.objectContaining({ field: "start-date" }));
  });

  test("rejects a malformed end-date with a blocked_on entry", () => {
    const result = buildPayrollListQuery({ endDate: "2026/03/01" });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.blocked).toContainEqual(expect.objectContaining({ field: "end-date" }));
  });

  test("reports both dates when both are malformed", () => {
    const result = buildPayrollListQuery({ startDate: "nope", endDate: "also-nope" });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.blocked).toContainEqual(expect.objectContaining({ field: "start-date" }));
    expect(result.blocked).toContainEqual(expect.objectContaining({ field: "end-date" }));
  });

  test("accepts a valid ISO date", () => {
    expect(buildPayrollListQuery({ startDate: "2026-07-03" })).toEqual({
      ok: true,
      query: { processing_statuses: "processed,unprocessed", payroll_types: "regular", start_date: "2026-07-03" },
    });
  });

  // The API's range rules are measured against defaults this layer can't see (an absent
  // end_date becomes today) and the thresholds belong to the API, so a well-formed range
  // is passed through even when the API will reject it. Re-adding the checks here means
  // guessing those thresholds and blocking requests the API would have accepted.
  test("passes well-formed dates through without mirroring the API's range rules", () => {
    expect(buildPayrollListQuery({ startDate: "2020-01-01", endDate: "2026-07-16" }).ok).toBe(true);
    expect(buildPayrollListQuery({ startDate: "2020-01-01" }).ok).toBe(true);
    expect(buildPayrollListQuery({ endDate: "2099-01-01" }).ok).toBe(true);
  });

  test("accepts every valid enum value (incl. external payroll type and index-only includes)", () => {
    const result = buildPayrollListQuery({
      processingStatus: "processed,unprocessed",
      payrollType: "regular,off_cycle,external",
      include: "taxes,totals,risk_blockers,reversals,payroll_status_meta",
      sortOrder: "asc",
    });
    expect(result.ok).toBe(true);
  });

  test("accepts check_date and rejects any other date-filter-by", () => {
    expect(buildPayrollListQuery({ dateFilterBy: "check_date" })).toEqual({
      ok: true,
      query: { processing_statuses: "processed", payroll_types: "regular", date_filter_by: "check_date" },
    });
    const bad = buildPayrollListQuery({ dateFilterBy: "checkdate" });
    expect(bad.ok).toBe(false);
    if (bad.ok) throw new Error("expected failure");
    expect(bad.blocked).toContainEqual(expect.objectContaining({ field: "date-filter-by" }));
  });

  test("date-filter-by narrows processing_statuses default to 'processed' (server rejects the both-default)", () => {
    const result = buildPayrollListQuery({
      dateFilterBy: "check_date",
      startDate: "2026-01-01",
      endDate: "2026-03-31",
    });
    expect(result).toEqual({
      ok: true,
      query: {
        processing_statuses: "processed",
        payroll_types: "regular",
        start_date: "2026-01-01",
        end_date: "2026-03-31",
        date_filter_by: "check_date",
      },
    });
  });

  test("date-filter-by with an explicit --processing-status processed passes through", () => {
    const result = buildPayrollListQuery({ dateFilterBy: "check_date", processingStatus: "processed" });
    expect(result).toEqual({
      ok: true,
      query: { processing_statuses: "processed", payroll_types: "regular", date_filter_by: "check_date" },
    });
  });

  test("date-filter-by with --processing-status unprocessed is blocked with a self-correcting hint", () => {
    const result = buildPayrollListQuery({ dateFilterBy: "check_date", processingStatus: "unprocessed" });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    const entry = result.blocked.find((b) => b.field === "processing-status");
    expect(entry?.reason).toContain("only valid with --processing-status processed");
  });

  test("date-filter-by with --processing-status 'processed,unprocessed' is blocked", () => {
    const result = buildPayrollListQuery({ dateFilterBy: "check_date", processingStatus: "processed,unprocessed" });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.blocked).toContainEqual(expect.objectContaining({ field: "processing-status" }));
  });

  test("date-filter-by with an empty --processing-status falls back to the 'processed' default", () => {
    const result = buildPayrollListQuery({ dateFilterBy: "check_date", processingStatus: "" });
    expect(result).toEqual({
      ok: true,
      query: { processing_statuses: "processed", payroll_types: "regular", date_filter_by: "check_date" },
    });
  });

  test("date-filter-by with a comma-only --processing-status falls back to the processed default", () => {
    const result = buildPayrollListQuery({ dateFilterBy: "check_date", processingStatus: "," });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected success");
    expect(result.query.processing_statuses).toBe("processed");
    expect(result.query.date_filter_by).toBe("check_date");
  });

  test("rejects an invalid sort-order", () => {
    const result = buildPayrollListQuery({ sortOrder: "sideways" });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.blocked).toContainEqual(expect.objectContaining({ field: "sort-order" }));
  });

  test("rejects an invalid processing-status token within a comma list", () => {
    const result = buildPayrollListQuery({ processingStatus: "processed,banana" });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    const entry = result.blocked.find((b) => b.field === "processing-status");
    expect(entry?.reason).toContain("banana");
  });

  test("rejects SHOW-only include values that the index endpoint ignores", () => {
    // benefits/deductions are valid on the show endpoint but NOT the index.
    const result = buildPayrollListQuery({ include: "benefits" });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.blocked).toContainEqual(expect.objectContaining({ field: "include" }));
  });

  test("ignores empty tokens from trailing commas", () => {
    expect(buildPayrollListQuery({ payrollType: "regular," })).toEqual({
      ok: true,
      query: { processing_statuses: "processed,unprocessed", payroll_types: "regular," },
    });
  });
});

describe("buildPayrollUpdateFromCsv", () => {
  test("maps hourly, fixed, and reimbursement columns to the API names", () => {
    const csv = [
      "employee_uuid,version,job_uuid,regular_hours,bonus,commission,paycheck_tips,cash_tips,reimbursement",
      "ee-1,v1,job-1,80,250,100,15,40,30",
    ].join("\n");
    const result = buildPayrollUpdateFromCsv(csv);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected success");
    expect(result.body).toEqual({
      employee_compensations: [
        {
          employee_uuid: "ee-1",
          version: "v1",
          hourly_compensations: [{ name: "Regular Hours", hours: 80, job_uuid: "job-1" }],
          fixed_compensations: [
            { name: "Bonus", amount: 250, job_uuid: "job-1" },
            { name: "Commission", amount: 100, job_uuid: "job-1" },
            { name: "Paycheck Tips", amount: 15, job_uuid: "job-1" },
            { name: "Cash Tips", amount: 40, job_uuid: "job-1" },
          ],
          reimbursements: [{ amount: 30, description: "Reimbursement" }],
        },
      ],
    });
  });

  test("omits blank cells but keeps an explicit zero (blanks don't override, zeros do)", () => {
    const result = buildPayrollUpdateFromCsv("employee_uuid,regular_hours,bonus\nee-1,0,");
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected success");
    const comp = result.body.employee_compensations[0];
    expect(comp?.hourly_compensations).toEqual([{ name: "Regular Hours", hours: 0 }]);
    // The blank bonus cell must not produce a fixed_compensations entry.
    expect(comp?.fixed_compensations).toBeUndefined();
  });

  test("omits job_uuid and version when those columns are absent", () => {
    const result = buildPayrollUpdateFromCsv("employee_uuid,bonus\nee-1,500");
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected success");
    expect(result.body.employee_compensations[0]).toEqual({
      employee_uuid: "ee-1",
      fixed_compensations: [{ name: "Bonus", amount: 500 }],
    });
  });

  test("builds one compensation per row", () => {
    const result = buildPayrollUpdateFromCsv("employee_uuid,bonus\nee-1,100\nee-2,200");
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected success");
    expect(result.body.employee_compensations.map((c) => c.employee_uuid)).toEqual(["ee-1", "ee-2"]);
  });

  test("ignores fully blank lines between rows", () => {
    const result = buildPayrollUpdateFromCsv("employee_uuid,bonus\nee-1,100\n\nee-2,200\n");
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected success");
    expect(result.body.employee_compensations).toHaveLength(2);
  });

  test("maps overtime and double-overtime columns to their default pay-type names", () => {
    const csv = ["employee_uuid,regular_hours,overtime_hours,double_overtime_hours", "ee-1,80,5,2"].join("\n");
    const result = buildPayrollUpdateFromCsv(csv);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected success");
    expect(result.body.employee_compensations[0]?.hourly_compensations).toEqual([
      { name: "Regular Hours", hours: 80 },
      { name: "Overtime", hours: 5 },
      { name: "Double overtime", hours: 2 },
    ]);
  });

  test("overtime columns parse like regular_hours: an explicit 0 is kept, a blank cell is omitted", () => {
    // ee-1: overtime 0 (kept), double-overtime blank (omitted).
    // ee-2: overtime blank (omitted), double-overtime 0 (kept).
    const csv = ["employee_uuid,regular_hours,overtime_hours,double_overtime_hours", "ee-1,80,0,", "ee-2,80,,0"].join(
      "\n",
    );
    const result = buildPayrollUpdateFromCsv(csv);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected success");
    expect(result.body.employee_compensations[0]?.hourly_compensations).toEqual([
      { name: "Regular Hours", hours: 80 },
      { name: "Overtime", hours: 0 },
    ]);
    expect(result.body.employee_compensations[1]?.hourly_compensations).toEqual([
      { name: "Regular Hours", hours: 80 },
      { name: "Double overtime", hours: 0 },
    ]);
  });

  test("merges regular and overtime across multiple jobs into one compensation", () => {
    const csv = ["employee_uuid,job_uuid,regular_hours,overtime_hours", "ee-1,job-a,30,5", "ee-1,job-b,20,3"].join(
      "\n",
    );
    const result = buildPayrollUpdateFromCsv(csv);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected success");
    expect(result.body.employee_compensations).toHaveLength(1);
    expect(result.body.employee_compensations[0]?.hourly_compensations).toEqual([
      { name: "Regular Hours", hours: 30, job_uuid: "job-a" },
      { name: "Overtime", hours: 5, job_uuid: "job-a" },
      { name: "Regular Hours", hours: 20, job_uuid: "job-b" },
      { name: "Overtime", hours: 3, job_uuid: "job-b" },
    ]);
  });

  test("rejects a negative overtime value like any other hours column", () => {
    const result = buildPayrollUpdateFromCsv("employee_uuid,overtime_hours\nee-1,-5");
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.blocked).toContainEqual(expect.objectContaining({ field: "row 2: overtime_hours" }));
  });

  test("rejects a negative double-overtime value like any other hours column", () => {
    const result = buildPayrollUpdateFromCsv("employee_uuid,double_overtime_hours\nee-1,-5");
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.blocked).toContainEqual(expect.objectContaining({ field: "row 2: double_overtime_hours" }));
  });

  test("rejects an unknown column", () => {
    const result = buildPayrollUpdateFromCsv("employee_uuid,holiday_hours\nee-1,5");
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.blocked).toContainEqual(expect.objectContaining({ field: "holiday_hours" }));
  });

  test("rejects a CSV missing the employee_uuid column", () => {
    const result = buildPayrollUpdateFromCsv("bonus\n100");
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.blocked).toContainEqual(expect.objectContaining({ field: "employee_uuid" }));
  });

  test("rejects a CSV with no input columns", () => {
    const result = buildPayrollUpdateFromCsv("employee_uuid,version\nee-1,v1");
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.blocked).toContainEqual(expect.objectContaining({ field: "input" }));
  });

  test("reports a row missing employee_uuid with its line number", () => {
    const result = buildPayrollUpdateFromCsv("employee_uuid,bonus\n,100");
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.blocked).toContainEqual(expect.objectContaining({ field: "row 2: employee_uuid" }));
  });

  test("reports the true file line number when a blank line precedes the bad row", () => {
    // header=line1, blank=line2, bad row=line3. The error must cite row 3, not row 2.
    const result = buildPayrollUpdateFromCsv("employee_uuid,bonus\n\nee-1,abc");
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.blocked).toContainEqual(expect.objectContaining({ field: "row 3: bonus" }));
  });

  test("reports the true file line number for a skipped (no-input) row after a blank line", () => {
    const result = buildPayrollUpdateFromCsv("employee_uuid,bonus\nee-1,100\n\nee-2,");
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected success");
    expect(result.skipped).toEqual([{ employee_uuid: "ee-2", line: 4 }]);
  });

  test("reports a non-numeric input value with its row and column", () => {
    const result = buildPayrollUpdateFromCsv("employee_uuid,bonus\nee-1,abc");
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.blocked).toContainEqual(expect.objectContaining({ field: "row 2: bonus" }));
  });

  test("rejects a negative amount", () => {
    const result = buildPayrollUpdateFromCsv("employee_uuid,bonus\nee-1,-5");
    expect(result.ok).toBe(false);
  });

  test("reports an invalid or negative reimbursement with its row and column", () => {
    for (const bad of ["nope", "-5"]) {
      const result = buildPayrollUpdateFromCsv(`employee_uuid,reimbursement\nee-1,${bad}`);
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected failure");
      expect(result.blocked).toContainEqual(expect.objectContaining({ field: "row 2: reimbursement" }));
    }
  });

  test("skips a no-input employee and reports it while importing the rest", () => {
    const result = buildPayrollUpdateFromCsv("employee_uuid,bonus,cash_tips\nee-1,250,\nee-2,,");
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected success");
    expect(result.body.employee_compensations.map((c) => c.employee_uuid)).toEqual(["ee-1"]);
    expect(result.skipped).toEqual([{ employee_uuid: "ee-2", line: 3 }]);
  });

  test("errors when every row has no input values", () => {
    const result = buildPayrollUpdateFromCsv("employee_uuid,bonus,cash_tips\nee-1,,\nee-2,,");
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.message).toBe("nothing to update");
  });

  test("does not report a blank row for an employee who has data on another row", () => {
    // ee-1 has data on row 2 (job-a) and a blank row 3 (job-b); the blank row is padding, not a skip.
    const csv = "employee_uuid,job_uuid,regular_hours\nee-1,job-a,30\nee-1,job-b,";
    const result = buildPayrollUpdateFromCsv(csv);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected success");
    expect(result.skipped).toEqual([]);
    expect(result.body.employee_compensations).toHaveLength(1);
  });

  test("rejects an empty file", () => {
    const result = buildPayrollUpdateFromCsv("");
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.blocked).toContainEqual(expect.objectContaining({ field: "input" }));
  });

  test("surfaces a malformed CSV (unterminated quote) as an input error", () => {
    const result = buildPayrollUpdateFromCsv('employee_uuid,bonus\nee-1,"oops');
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.blocked).toContainEqual(expect.objectContaining({ field: "input" }));
  });

  test("rejects a repeated employee with no job_uuid (ambiguous duplicate)", () => {
    const result = buildPayrollUpdateFromCsv("employee_uuid,bonus\nee-1,250\nee-1,300");
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.blocked).toContainEqual(expect.objectContaining({ field: "row 3: employee_uuid" }));
  });

  test("merges multiple rows for one employee (one per job) into a single compensation", () => {
    const csv = ["employee_uuid,job_uuid,regular_hours,cash_tips", "ee-1,job-a,30,40", "ee-1,job-b,25,"].join("\n");
    const result = buildPayrollUpdateFromCsv(csv);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected success");
    expect(result.body.employee_compensations).toHaveLength(1);
    const comp = result.body.employee_compensations[0];
    expect(comp?.employee_uuid).toBe("ee-1");
    expect(comp?.hourly_compensations).toEqual([
      { name: "Regular Hours", hours: 30, job_uuid: "job-a" },
      { name: "Regular Hours", hours: 25, job_uuid: "job-b" },
    ]);
    expect(comp?.fixed_compensations).toEqual([{ name: "Cash Tips", amount: 40, job_uuid: "job-a" }]);
  });

  test("rejects the same (employee_uuid, job_uuid) pair appearing twice", () => {
    const result = buildPayrollUpdateFromCsv("employee_uuid,job_uuid,regular_hours\nee-1,job-a,30\nee-1,job-a,25");
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.blocked).toContainEqual(expect.objectContaining({ field: "row 3: employee_uuid" }));
  });

  test("rejects conflicting version values across one employee's job rows", () => {
    const result = buildPayrollUpdateFromCsv(
      "employee_uuid,version,job_uuid,regular_hours\nee-1,v1,job-a,30\nee-1,v2,job-b,25",
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.blocked).toContainEqual(expect.objectContaining({ field: "row 3: version" }));
  });

  test("accepts a shared version across an employee's job rows", () => {
    const result = buildPayrollUpdateFromCsv(
      "employee_uuid,version,job_uuid,regular_hours\nee-1,v1,job-a,30\nee-1,v1,job-b,25",
    );
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected success");
    expect(result.body.employee_compensations[0]?.version).toBe("v1");
  });

  test("matches headers case-insensitively", () => {
    const result = buildPayrollUpdateFromCsv("Employee_UUID,Regular_Hours,Bonus\nee-1,80,250");
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected success");
    expect(result.body.employee_compensations[0]).toEqual({
      employee_uuid: "ee-1",
      hourly_compensations: [{ name: "Regular Hours", hours: 80 }],
      fixed_compensations: [{ name: "Bonus", amount: 250 }],
    });
  });

  test("trims surrounding whitespace in headers and values", () => {
    const result = buildPayrollUpdateFromCsv("employee_uuid, bonus ,regular_hours\nee-1, 250 , 80 ");
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected success");
    expect(result.body.employee_compensations[0]).toEqual({
      employee_uuid: "ee-1",
      hourly_compensations: [{ name: "Regular Hours", hours: 80 }],
      fixed_compensations: [{ name: "Bonus", amount: 250 }],
    });
  });

  test("rejects currency-formatted values ($ and thousands separators) with a clear message", () => {
    const result = buildPayrollUpdateFromCsv('employee_uuid,bonus,cash_tips\nee-1,$500,"1,000"');
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.blocked).toContainEqual(expect.objectContaining({ field: "row 2: bonus" }));
    expect(result.blocked).toContainEqual(expect.objectContaining({ field: "row 2: cash_tips" }));
  });

  test("accepts decimal hours and amounts", () => {
    const result = buildPayrollUpdateFromCsv("employee_uuid,regular_hours,bonus\nee-1,80.5,12.75");
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected success");
    const comp = result.body.employee_compensations[0];
    expect(comp?.hourly_compensations).toEqual([{ name: "Regular Hours", hours: 80.5 }]);
    expect(comp?.fixed_compensations).toEqual([{ name: "Bonus", amount: 12.75 }]);
  });

  test("pads a short row (fewer cells than the header) with blanks", () => {
    // Exporters often drop trailing empty columns; the missing trailing cells are treated as blank.
    const result = buildPayrollUpdateFromCsv("employee_uuid,regular_hours,bonus\nee-1,80");
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected success");
    expect(result.body.employee_compensations[0]).toEqual({
      employee_uuid: "ee-1",
      hourly_compensations: [{ name: "Regular Hours", hours: 80 }],
    });
  });

  test("treats a whitespace-only value as blank, not as a bad number", () => {
    const result = buildPayrollUpdateFromCsv("employee_uuid,regular_hours,bonus\nee-1,80,   ");
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected success");
    const comp = result.body.employee_compensations[0];
    expect(comp?.hourly_compensations).toEqual([{ name: "Regular Hours", hours: 80 }]);
    expect(comp?.fixed_compensations).toBeUndefined();
  });

  test("rejects a duplicate column", () => {
    const result = buildPayrollUpdateFromCsv("employee_uuid,bonus,bonus\nee-1,250,300");
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.message).toBe("invalid CSV header");
    expect(result.blocked).toContainEqual(expect.objectContaining({ field: "bonus" }));
  });

  test("rejects an empty header name from a trailing comma", () => {
    const result = buildPayrollUpdateFromCsv("employee_uuid,bonus,\nee-1,250,");
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.message).toBe("invalid CSV header");
    expect(result.blocked).toContainEqual(expect.objectContaining({ field: "" }));
  });

  test("rejects a tab-delimited file (wrong delimiter) as a single unknown header", () => {
    const result = buildPayrollUpdateFromCsv("employee_uuid\tbonus\nee-1\t250");
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.message).toBe("invalid CSV header");
    // The whole tab-joined line is read as one column, so employee_uuid is "missing".
    expect(result.blocked).toContainEqual(expect.objectContaining({ field: "employee_uuid" }));
  });
});

describe("employeesNeedingJobUuidInference", () => {
  test("returns an empty list when every entry already has a job_uuid", () => {
    expect(
      employeesNeedingJobUuidInference({
        employee_compensations: [
          {
            employee_uuid: "ee-1",
            hourly_compensations: [{ name: "Regular Hours", hours: 80, job_uuid: "job-1" }],
            fixed_compensations: [{ name: "Bonus", amount: 250, job_uuid: "job-1" }],
          },
        ],
      }),
    ).toEqual([]);
  });

  test("includes the employee when an hourly entry is missing job_uuid", () => {
    expect(
      employeesNeedingJobUuidInference({
        employee_compensations: [
          { employee_uuid: "ee-1", hourly_compensations: [{ name: "Regular Hours", hours: 80 }] },
        ],
      }),
    ).toEqual(["ee-1"]);
  });

  test("includes the employee when a fixed entry is missing job_uuid", () => {
    expect(
      employeesNeedingJobUuidInference({
        employee_compensations: [{ employee_uuid: "ee-1", fixed_compensations: [{ name: "Bonus", amount: 250 }] }],
      }),
    ).toEqual(["ee-1"]);
  });

  test("returns an empty list when there are no comp entries to check", () => {
    expect(
      employeesNeedingJobUuidInference({
        employee_compensations: [
          { employee_uuid: "ee-1", reimbursements: [{ amount: 50, description: "Reimbursement" }] },
        ],
      }),
    ).toEqual([]);
  });

  test("deduplicates the same employee_uuid across multiple multi-job rows", () => {
    expect(
      employeesNeedingJobUuidInference({
        employee_compensations: [
          { employee_uuid: "ee-1", hourly_compensations: [{ name: "Regular Hours", hours: 30 }] },
          { employee_uuid: "ee-1", hourly_compensations: [{ name: "Overtime", hours: 5 }] },
        ],
      }),
    ).toEqual(["ee-1"]);
  });
});

describe("inferMissingJobUuids", () => {
  const jobs = new Map<string, string[]>([
    ["ee-single", ["job-1"]],
    ["ee-multi", ["job-a", "job-b"]],
  ]);

  const firstCompJobUuid = (
    body: PayrollUpdateBody,
    kind: "hourly_compensations" | "fixed_compensations",
    ecIndex = 0,
  ): string | undefined => {
    const ec = body.employee_compensations[ecIndex];
    if (!ec) throw new Error(`no employee_compensations[${ecIndex}]`);
    const entry = ec[kind]?.[0];
    if (!entry) throw new Error(`no ${kind}[0] on ec ${ecIndex}`);
    return entry.job_uuid;
  };

  test("fills in the single job for an employee with one job in the lookup", () => {
    const body: PayrollUpdateBody = {
      employee_compensations: [
        {
          employee_uuid: "ee-single",
          hourly_compensations: [{ name: "Regular Hours", hours: 40 }],
          fixed_compensations: [{ name: "Bonus", amount: 100 }],
        },
      ],
    };
    expect(inferMissingJobUuids(body, jobs)).toEqual([]);
    expect(firstCompJobUuid(body, "hourly_compensations")).toBe("job-1");
    expect(firstCompJobUuid(body, "fixed_compensations")).toBe("job-1");
  });

  test("fills only the missing entry when a single-job employee has mixed job_uuid presence", () => {
    const body: PayrollUpdateBody = {
      employee_compensations: [
        {
          employee_uuid: "ee-single",
          hourly_compensations: [{ name: "Regular Hours", hours: 40, job_uuid: "explicit-job" }],
          fixed_compensations: [{ name: "Bonus", amount: 100 }],
        },
      ],
    };
    expect(inferMissingJobUuids(body, jobs)).toEqual([]);
    expect(firstCompJobUuid(body, "hourly_compensations")).toBe("explicit-job");
    expect(firstCompJobUuid(body, "fixed_compensations")).toBe("job-1");
  });

  test("blocks for a multi-job employee whose CSV row omitted job_uuid", () => {
    const body: PayrollUpdateBody = {
      employee_compensations: [
        { employee_uuid: "ee-multi", hourly_compensations: [{ name: "Regular Hours", hours: 40 }] },
      ],
    };
    const blocked = inferMissingJobUuids(body, jobs);
    expect(blocked).toHaveLength(1);
    expect(blocked[0]?.field).toContain("ee-multi");
    expect(blocked[0]?.reason).toContain("2 jobs");
    expect(firstCompJobUuid(body, "hourly_compensations")).toBeUndefined();
  });

  test("emits a single blocked entry per multi-job employee even with several missing rows", () => {
    const body: PayrollUpdateBody = {
      employee_compensations: [
        {
          employee_uuid: "ee-multi",
          hourly_compensations: [
            { name: "Regular Hours", hours: 40 },
            { name: "Overtime", hours: 5 },
          ],
          fixed_compensations: [{ name: "Bonus", amount: 250 }],
        },
      ],
    };
    const blocked = inferMissingJobUuids(body, jobs);
    expect(blocked).toHaveLength(1);
    expect(blocked[0]?.field).toContain("ee-multi");
  });

  test("leaves entries with an explicit job_uuid untouched, even for multi-job employees", () => {
    const body: PayrollUpdateBody = {
      employee_compensations: [
        {
          employee_uuid: "ee-multi",
          hourly_compensations: [{ name: "Regular Hours", hours: 30, job_uuid: "job-a" }],
        },
      ],
    };
    expect(inferMissingJobUuids(body, jobs)).toEqual([]);
    expect(firstCompJobUuid(body, "hourly_compensations")).toBe("job-a");
  });

  test("skips an employee not in the lookup (server will surface the real error)", () => {
    const body: PayrollUpdateBody = {
      employee_compensations: [
        { employee_uuid: "ee-unknown", hourly_compensations: [{ name: "Regular Hours", hours: 40 }] },
      ],
    };
    expect(inferMissingJobUuids(body, jobs)).toEqual([]);
    expect(firstCompJobUuid(body, "hourly_compensations")).toBeUndefined();
  });

  test("blocks with a clear message when the employee has zero jobs in the lookup", () => {
    const body: PayrollUpdateBody = {
      employee_compensations: [
        { employee_uuid: "ee-jobless", hourly_compensations: [{ name: "Regular Hours", hours: 40 }] },
      ],
    };
    const noJobs = new Map<string, string[]>([["ee-jobless", []]]);
    const blocked = inferMissingJobUuids(body, noJobs);
    expect(blocked).toHaveLength(1);
    expect(blocked[0]?.field).toContain("ee-jobless");
    expect(blocked[0]?.reason).toContain("no jobs assigned");
    expect(firstCompJobUuid(body, "hourly_compensations")).toBeUndefined();
  });

  test("dedupes multi-job blocks across multiple employee_compensations entries for the same employee", () => {
    const body: PayrollUpdateBody = {
      employee_compensations: [
        { employee_uuid: "ee-multi", hourly_compensations: [{ name: "Regular Hours", hours: 30 }] },
        { employee_uuid: "ee-multi", fixed_compensations: [{ name: "Bonus", amount: 100 }] },
      ],
    };
    const blocked = inferMissingJobUuids(body, jobs);
    expect(blocked).toHaveLength(1);
    expect(blocked[0]?.field).toContain("ee-multi");
  });

  test("an empty lookup is a no-op (lets the server's PUT surface its own error)", () => {
    const body: PayrollUpdateBody = {
      employee_compensations: [
        { employee_uuid: "ee-single", hourly_compensations: [{ name: "Regular Hours", hours: 40 }] },
      ],
    };
    expect(inferMissingJobUuids(body, new Map())).toEqual([]);
    expect(firstCompJobUuid(body, "hourly_compensations")).toBeUndefined();
  });
});

describe("executePayrollCalculate", () => {
  const CO = "co-1";
  const PAYROLL = "pay-1";
  const PUT_CALCULATE = `PUT /v1/companies/${CO}/payrolls/${PAYROLL}/calculate`;
  // The poll GETs the payroll with ?include=totals; stubApiClient routes by pathname, so the query
  // string is dropped and this is the key it matches.
  const GET_POLL = `GET /v1/companies/${CO}/payrolls/${PAYROLL}`;

  test("waits for calculate_success and returns the payroll body with totals", async () => {
    const { client } = stubApiClient({
      [PUT_CALCULATE]: [202, null],
      [GET_POLL]: [
        200,
        { uuid: PAYROLL, processing_request: { status: "calculate_success" }, totals: { company_debit: "1800.00" } },
      ],
    });
    const result = await executePayrollCalculate(client, CO, PAYROLL, {});
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected success");
    expect((result.data as { totals: { company_debit: string } }).totals.company_debit).toBe("1800.00");
  });

  test("--no-wait returns the calculating shape without polling", async () => {
    // Only the PUT is routed: if it polled, stubApiClient would throw "no stub route".
    const { client } = stubApiClient({ [PUT_CALCULATE]: [202, null] });
    const result = await executePayrollCalculate(client, CO, PAYROLL, { wait: false });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected success");
    expect(result.data).toMatchObject({ status: "calculating", payroll_uuid: PAYROLL });
    expect((result.data as { note: string }).note).toContain("'gusto payroll show <payroll_uuid>'.");
  });

  test("a processing_failed status stops the poll and yields calculate_failed with the errors", async () => {
    const { client } = stubApiClient({
      [PUT_CALCULATE]: [202, null],
      [GET_POLL]: [
        200,
        { processing_request: { status: "processing_failed", errors: [{ message: "negative net pay" }] } },
      ],
    });
    const result = await executePayrollCalculate(client, CO, PAYROLL, {});
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.error.code).toBe("calculate_failed");
    expect(result.exitCode).toBe(ExitCode.ApiServer);
    expect(result.error.details).toMatchObject({ errors: [{ message: "negative net pay" }] });
    // A non-blocker async failure carries no blockers hint.
    expect(result.error.hint).toBeUndefined();
  });

  test("an async payroll_blocker failure also points the caller at `gusto payroll blockers`", async () => {
    const { client } = stubApiClient({
      [PUT_CALCULATE]: [202, null],
      [GET_POLL]: [
        200,
        {
          processing_request: {
            status: "processing_failed",
            errors: [{ category: "payroll_blocker", message: "needs approval" }],
          },
        },
      ],
    });
    const result = await executePayrollCalculate(client, CO, PAYROLL, {});
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.error.code).toBe("calculate_failed");
    expect(result.error.hint).toContain("gusto payroll blockers");
    // The raw blocker payload is still passed through untouched under details.
    expect(result.error.details).toMatchObject({ errors: [{ category: "payroll_blocker" }] });
  });

  test("a payroll_blocker 422 points the caller at `gusto payroll blockers` via a hint", async () => {
    const { client } = stubApiClient({
      [PUT_CALCULATE]: [
        422,
        {
          errors: [
            {
              error_key: "base",
              category: "payroll_blocker",
              message: "needs approval",
              metadata: { key: "needs_approval" },
            },
          ],
        },
      ],
    });
    const result = await executePayrollCalculate(client, CO, PAYROLL, {});
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.exitCode).toBe(ExitCode.ApiClient);
    expect(result.error.code).toBe("api_client_error");
    expect(result.error.hint).toContain("gusto payroll blockers");
    // The raw blocker payload is still passed through untouched under details.
    expect(result.error.details).toMatchObject({ errors: [{ category: "payroll_blocker" }] });
  });

  test("a non-blocker 422 on calculate does NOT add the blockers hint", async () => {
    const { client } = stubApiClient({
      [PUT_CALCULATE]: [422, { errors: [{ category: "validation", message: "bad input" }] }],
    });
    const result = await executePayrollCalculate(client, CO, PAYROLL, {});
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.error.hint).toBeUndefined();
  });

  test("a timeout before any poll attempt yields calculate_timeout with attempts:0", async () => {
    // timeoutMs:0 => the deadline is already reached on entry, so poll throws before any GET.
    const { client } = stubApiClient({
      [PUT_CALCULATE]: [202, null],
      [GET_POLL]: [200, { processing_request: { status: "calculating" } }],
    });
    const result = await executePayrollCalculate(client, CO, PAYROLL, { timeoutMs: 0 });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.error.code).toBe("calculate_timeout");
    expect(result.error.message).toContain(`'gusto payroll show ${PAYROLL}'`);
    expect(result.exitCode).toBe(ExitCode.Timeout);
    const details = result.error.details as { attempts: number; last?: unknown };
    expect(details.attempts).toBe(0);
    expect("last" in details).toBe(false);
  });

  test("a timeout after one or more attempts carries the attempt count and last polled body", async () => {
    // Drive the PollTimeoutError -> details mapping directly (attempts>0, lastBody present) without a
    // real clock: a hand-built poll throws the error the catch block maps. The poll's own attempts/
    // lastBody population is covered in api-client.test.ts.
    const lastBody = { processing_request: { status: "calculating" } };
    const client = {
      request: async () => ({ body: null }),
      poll: async () => {
        throw new PollTimeoutError("timed out", 2, lastBody);
      },
    } as unknown as Pick<ApiClient, "request" | "poll">;
    const result = await executePayrollCalculate(client, CO, PAYROLL, {});
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.error.code).toBe("calculate_timeout");
    const details = result.error.details as { attempts: number; last?: unknown };
    expect(details.attempts).toBe(2);
    expect(details.last).toEqual(lastBody);
  });

  test("a failed calculate PUT is mapped to an API error result", async () => {
    const { client } = stubApiClient({ [PUT_CALCULATE]: [422, { errors: [{ message: "not prepared" }] }] });
    const result = await executePayrollCalculate(client, CO, PAYROLL, {});
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.exitCode).toBe(ExitCode.ApiClient);
  });
});

describe("payroll calculate poll predicates", () => {
  test("isPayrollCalculated matches only the calculate_success terminal state", () => {
    expect(isPayrollCalculated({ processing_request: { status: "calculate_success" } })).toBe(true);
    expect(isPayrollCalculated({ processing_request: { status: "calculating" } })).toBe(false);
    expect(isPayrollCalculated({ processing_request: { status: "processing_failed" } })).toBe(false);
    expect(isPayrollCalculated({ processing_request: null })).toBe(false);
    expect(isPayrollCalculated({})).toBe(false);
  });

  test("isPayrollCalculationFailed matches only the processing_failed terminal state", () => {
    expect(isPayrollCalculationFailed({ processing_request: { status: "processing_failed" } })).toBe(true);
    expect(isPayrollCalculationFailed({ processing_request: { status: "calculate_success" } })).toBe(false);
    expect(isPayrollCalculationFailed({ processing_request: { status: "calculating" } })).toBe(false);
    expect(isPayrollCalculationFailed({ processing_request: null })).toBe(false);
    expect(isPayrollCalculationFailed({})).toBe(false);
  });
});

describe("buildPayrollReceiptQuery", () => {
  test("no page/per yields an empty query", () => {
    expect(buildPayrollReceiptQuery({})).toEqual({ ok: true, query: {} });
  });

  test("passes valid page/per through as strings", () => {
    expect(buildPayrollReceiptQuery({ page: "2", per: "25" })).toEqual({
      ok: true,
      query: { page: "2", per: "25" },
    });
  });

  test("rejects a non-integer --page", () => {
    const result = buildPayrollReceiptQuery({ page: "abc" });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.blocked).toEqual([{ field: "page", reason: "must be a positive integer, got: abc" }]);
  });

  test("rejects zero for --per", () => {
    const result = buildPayrollReceiptQuery({ per: "0" });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.blocked).toEqual([{ field: "per", reason: "must be a positive integer, got: 0" }]);
  });

  test("collects blocked_on entries for both page and per when both are invalid", () => {
    const result = buildPayrollReceiptQuery({ page: "-1", per: "1.5" });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.blocked.map((b) => b.field)).toEqual(["page", "per"]);
  });

  test("clamps an oversized --per to the endpoint's max instead of sending it verbatim", () => {
    expect(buildPayrollReceiptQuery({ per: "100000" })).toEqual({ ok: true, query: { per: "100" } });
  });

  test("defaults --per to the endpoint's max when only --page is given", () => {
    expect(buildPayrollReceiptQuery({ page: "3" })).toEqual({ ok: true, query: { page: "3", per: "100" } });
  });
});

describe("payrollReceiptHandler", () => {
  const PAYROLL_UUID = "1a2b3c4d-0000-1111-2222-333344445555";

  test("no --page/--per: a single response with no x-total-pages header is returned unchanged", async () => {
    const body = {
      payroll_uuid: PAYROLL_UUID,
      totals: { company_debit: "100.00" },
      employee_compensations: [{ employee_uuid: "ee-1" }],
    };
    const stub = stubGlobalFetch(() => ({ status: 200, body }));
    restore = stub.restore;
    const result = await payrollReceiptHandler(PAYROLL_UUID, {})(TEST_CONTEXT);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.data).toEqual(body);
    expect(stub.calls).toHaveLength(1);
    expect(stub.calls[0]?.url).toContain(`/v1/payrolls/${PAYROLL_UUID}/receipt`);
    expect(stub.calls[0]?.url).not.toContain("/companies/");
  });

  test("no --page/--per: walks every page and merges employee_compensations when x-total-pages is present", async () => {
    let call = 0;
    const stub = stubGlobalFetch(() => {
      call += 1;
      const page = call === 1 ? [{ employee_uuid: "ee-1" }] : [{ employee_uuid: "ee-2" }];
      return {
        status: 200,
        headers: { "x-total-pages": "2" },
        body: { payroll_uuid: PAYROLL_UUID, totals: { company_debit: "100.00" }, employee_compensations: page },
      };
    });
    restore = stub.restore;
    const result = await payrollReceiptHandler(PAYROLL_UUID, {})(TEST_CONTEXT);
    if (!result.ok) throw new Error(`expected ok, got ${JSON.stringify(result)}`);
    const data = result.data as { employee_compensations: unknown[]; totals: unknown };
    expect(data.employee_compensations).toEqual([{ employee_uuid: "ee-1" }, { employee_uuid: "ee-2" }]);
    expect(data.totals).toEqual({ company_debit: "100.00" });
    expect(stub.calls).toHaveLength(2);
    expect(stub.calls[0]?.url).toContain("page=1");
    expect(stub.calls[0]?.url).toContain("per=100");
    expect(stub.calls[1]?.url).toContain("page=2");
  });

  test("a non-object body mid-walk is rejected as malformed", async () => {
    let call = 0;
    const stub = stubGlobalFetch(() => {
      call += 1;
      if (call === 1) {
        return {
          status: 200,
          headers: { "x-total-pages": "2" },
          body: { payroll_uuid: PAYROLL_UUID, employee_compensations: [{ employee_uuid: "ee-1" }] },
        };
      }
      return { status: 200, body: [] };
    });
    restore = stub.restore;
    const result = await payrollReceiptHandler(PAYROLL_UUID, {})(TEST_CONTEXT);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.code).toBe("malformed_response");
    expect(stub.calls).toHaveLength(2);
  });

  test("--page/--per: sends exactly one request for that page instead of walking", async () => {
    const { calls, restore: r } = routeFetch([{ match: "/receipt", status: 200, body: {} }]);
    restore = r;
    await payrollReceiptHandler(PAYROLL_UUID, { page: "2", per: "10" })(TEST_CONTEXT);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toContain("page=2");
    expect(calls[0]?.url).toContain("per=10");
  });

  test("--page alone defaults --per to 100 so the slice size is deterministic", async () => {
    const { calls, restore: r } = routeFetch([{ match: "/receipt", status: 200, body: {} }]);
    restore = r;
    await payrollReceiptHandler(PAYROLL_UUID, { page: "3" })(TEST_CONTEXT);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toContain("page=3");
    expect(calls[0]?.url).toContain("per=100");
  });

  test("an oversized --per is clamped rather than sent verbatim", async () => {
    const { calls, restore: r } = routeFetch([{ match: "/receipt", status: 200, body: {} }]);
    restore = r;
    await payrollReceiptHandler(PAYROLL_UUID, { per: "100000" })(TEST_CONTEXT);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toContain("per=100");
    expect(calls[0]?.url).not.toContain("per=100000");
  });

  test("rejects a malformed payroll_uuid without sending a request", async () => {
    const stub = stubGlobalFetch(() => ({ status: 200, body: {} }));
    restore = stub.restore;
    const result = await payrollReceiptHandler("not-a-uuid", {})(TEST_CONTEXT);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.exitCode).toBe(7);
    expect(result.error.hint).toBe("run `gusto payroll list` to get a real payroll_uuid");
    expect(stub.calls).toHaveLength(0);
  });

  test("missing payroll_uuid fails validation (exit 7) without sending a request", async () => {
    const stub = stubGlobalFetch(() => ({ status: 200, body: {} }));
    restore = stub.restore;
    const result = await payrollReceiptHandler(undefined, {})(TEST_CONTEXT);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.exitCode).toBe(7);
    expect(stub.calls).toHaveLength(0);
  });

  test("an invalid --page fails validation (exit 7) without sending a request", async () => {
    const stub = stubGlobalFetch(() => ({ status: 200, body: {} }));
    restore = stub.restore;
    const result = await payrollReceiptHandler(PAYROLL_UUID, { page: "0" })(TEST_CONTEXT);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.exitCode).toBe(7);
    expect(stub.calls).toHaveLength(0);
  });
});
