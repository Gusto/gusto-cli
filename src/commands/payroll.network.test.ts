import { afterEach, describe, expect, test } from "bun:test";
import { ExitCode } from "../lib/exit-codes.ts";
import {
  type MockResponse,
  TEST_AUTH as auth,
  TEST_CONTEXT as ctx,
  blockedFields,
  okData as data,
  stubGlobalFetch,
  TEST_COMPANY_UUID,
  TEST_OVERRIDE_COMPANY_UUID,
} from "../lib/test-support.ts";
import {
  payrollBlockersHandler,
  payrollCalculateHandler,
  payrollPrepareHandler,
  payrollShowHandler,
  payrollUpdateHandler,
  renderPayrollBlockers,
} from "./payroll.ts";

let restore: () => void = () => {};
afterEach(() => restore());

// An approved write: TEST_CONTEXT is agent mode, so a real send needs --confirm to clear the
// human-in-the-loop gate. Send-path tests use this; gate behavior has its own tests below.
const approved = { ...auth, confirm: true };

/** Stub fetch with a router and expose the recorded calls so a test can assert which
 * request was (or wasn't) sent. */
function stub(router: (u: string) => MockResponse) {
  const s = stubGlobalFetch(router);
  restore = s.restore;
  return s;
}

describe("payrollPrepareHandler", () => {
  test("PUTs to the company's payroll prepare endpoint and returns the populated payroll", async () => {
    const prepared = {
      uuid: "pay-1",
      processing_status: "unprocessed",
      employee_compensations: [{ employee_uuid: "ee-1", gross_pay: "1600.00", regular_hours: "80.0" }],
    };
    const s = stub((u) => (u.includes("/payrolls/pay-1/prepare") ? { status: 200, body: prepared } : { status: 404 }));

    const d = data(await payrollPrepareHandler("pay-1", approved)(ctx));
    expect(d.uuid).toBe("pay-1");
    // The whole point of prepare: compensations are read back for verification.
    expect((d.employee_compensations as { employee_uuid: string }[])[0]?.employee_uuid).toBe("ee-1");

    const put = s.calls.find((c) => c.method === "PUT");
    expect(put?.url).toContain(`/v1/companies/${TEST_COMPANY_UUID}/payrolls/pay-1/prepare`);
  });

  test("dry-run describes the PUT and sends nothing", async () => {
    const s = stub(() => ({ status: 500 })); // any real call would fail the test
    const d = data(await payrollPrepareHandler("pay-1", { ...auth, dryRun: true })(ctx));
    expect(d.method).toBe("PUT");
    expect(d.path).toBe(`/v1/companies/${TEST_COMPANY_UUID}/payrolls/pay-1/prepare`);
    // prepare has no request body, so dry-run must not invent one.
    expect(d.body).toBeUndefined();
    expect(s.calls).toHaveLength(0);
  });

  test("percent-encodes the UUID segment so a stray '/' or '?' can't retarget the PUT", async () => {
    // An injection-y UUID (e.g. from agent/tool output) must stay one path segment: without
    // encoding, `?` would drop `/prepare` and hit the payroll-update endpoint instead.
    const s = stub(() => ({ status: 404 }));
    await payrollPrepareHandler("evil?x=1/y", approved)(ctx);
    const put = s.calls.find((c) => c.method === "PUT");
    expect(put?.url).toContain("/payrolls/evil%3Fx%3D1%2Fy/prepare");
    // The dangerous shapes must NOT appear unescaped.
    expect(put?.url).not.toContain("evil?x=1");
    expect(put?.url).not.toContain("/y/prepare");
  });

  test("a 422 (no employees to prepare) surfaces the upstream body as a failed result", async () => {
    stub((u) =>
      u.includes("/prepare")
        ? { status: 422, body: { errors: [{ category: "invalid_operation", message: "no employees" }] } }
        : { status: 404 },
    );
    const result = await payrollPrepareHandler("pay-1", approved)(ctx);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.exitCode).toBe(ExitCode.ApiClient);
    expect(result.error.details).toMatchObject({ errors: [{ category: "invalid_operation" }] });
  });

  test("--example publishes the path and response shape without a uuid, auth, or any request", async () => {
    const s = stub(() => ({ status: 500 })); // any real call would fail the test
    const d = data(await payrollPrepareHandler(undefined, { example: true })(ctx));
    expect(d.method).toBe("PUT");
    expect(d.path).toBe("/v1/companies/{company_uuid}/payrolls/{payroll_uuid}/prepare");
    // No body key: prepare sends nothing.
    expect(d.body).toBeUndefined();
    expect(s.calls).toHaveLength(0);
  });

  test("missing payroll_uuid blocks before any request", async () => {
    const s = stub(() => ({ status: 500 }));
    const result = await payrollPrepareHandler(undefined, auth)(ctx);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(blockedFields(result)).toEqual(["payroll_uuid"]);
    expect(s.calls).toHaveLength(0);
  });

  test("an agent-mode prepare without --confirm is blocked and sends nothing", async () => {
    const s = stub(() => ({ status: 500 }));
    const result = await payrollPrepareHandler("pay-1", auth)(ctx);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.exitCode).toBe(ExitCode.Blocked);
    expect(result.error.code).toBe("confirmation_required");
    expect(s.calls).toHaveLength(0);
  });
});

describe("payrollShowHandler", () => {
  test("GETs the company-scoped payroll path and returns the body", async () => {
    const payroll = { uuid: "pay-1", processing_status: "unprocessed" };
    const s = stub((u) => (u.includes("/payrolls/pay-1") ? { status: 200, body: payroll } : { status: 404 }));

    const d = data(await payrollShowHandler("pay-1", auth)(ctx));
    expect(d.uuid).toBe("pay-1");

    const get = s.calls.find((c) => c.method === "GET");
    expect(get?.url).toContain(`/v1/companies/${TEST_COMPANY_UUID}/payrolls/pay-1`);
  });

  test("passes --include through to the query string", async () => {
    const s = stub((u) => (u.includes("/payrolls/pay-1") ? { status: 200, body: { uuid: "pay-1" } } : { status: 404 }));
    await payrollShowHandler("pay-1", { ...auth, include: "totals,taxes" })(ctx);
    const get = s.calls.find((c) => c.method === "GET");
    expect(get?.url).toContain("include=totals%2Ctaxes");
  });

  test("an invalid --include token blocks with exit 7 before any request", async () => {
    const s = stub(() => ({ status: 500 }));
    const result = await payrollShowHandler("pay-1", { ...auth, include: "bogus" })(ctx);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.exitCode).toBe(ExitCode.Validation);
    expect(blockedFields(result)).toEqual(["include"]);
    expect(s.calls).toHaveLength(0);
  });

  test("percent-encodes the UUID so a stray '/' or '?' can't retarget the GET", async () => {
    const s = stub(() => ({ status: 404 }));
    await payrollShowHandler("evil?x=1/y", auth)(ctx);
    const get = s.calls.find((c) => c.method === "GET");
    expect(get?.url).toContain("/payrolls/evil%3Fx%3D1%2Fy");
    expect(get?.url).not.toContain("evil?x=1");
  });

  test("missing payroll_uuid blocks before any request", async () => {
    const s = stub(() => ({ status: 500 }));
    const result = await payrollShowHandler(undefined, auth)(ctx);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(blockedFields(result)).toEqual(["payroll_uuid"]);
    expect(s.calls).toHaveLength(0);
  });

  test("a 404 (missing payroll) surfaces as a failed result", async () => {
    stub(() => ({ status: 404, body: { errors: [{ message: "not found" }] } }));
    const result = await payrollShowHandler("pay-1", auth)(ctx);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.exitCode).toBe(ExitCode.ApiClient);
  });
});

describe("payrollBlockersHandler", () => {
  test("GETs the company-scoped blockers path and returns the body verbatim", async () => {
    const blockers = [{ key: "bank_account_unverified", message: "Verify the company bank account" }];
    const s = stub((u) => (u.includes("/payrolls/blockers") ? { status: 200, body: blockers } : { status: 404 }));

    const result = await payrollBlockersHandler(auth)(ctx);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected success");
    expect(result.data).toEqual(blockers);

    const get = s.calls.find((c) => c.method === "GET");
    expect(get?.method).toBe("GET");
    expect(get?.url).toContain(`/v1/companies/${TEST_COMPANY_UUID}/payrolls/blockers`);
  });

  test("an empty array (no blockers) passes through as success", async () => {
    stub((u) => (u.includes("/payrolls/blockers") ? { status: 200, body: [] } : { status: 404 }));
    const result = await payrollBlockersHandler(auth)(ctx);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected success");
    expect(result.data).toEqual([]);
    expect(result.human?.()).toBe("No payroll blockers; this company can run payroll.");
  });

  test("renders blockers as a count and a key/message table in human mode", async () => {
    const blockers = [
      { key: "bank_account_unverified", message: "Verify the company bank account" },
      { key: "missing_signatory", message: "Add a signatory" },
    ];
    stub((u) => (u.includes("/payrolls/blockers") ? { status: 200, body: blockers } : { status: 404 }));
    const result = await payrollBlockersHandler(auth)(ctx);
    if (!result.ok) throw new Error("expected success");
    expect(result.data).toEqual(blockers);
    expect(result.human?.()).toBe(
      [
        "2 payroll blockers; resolve them before payroll can run.",
        "",
        "Blocker                  Message",
        "bank_account_unverified  Verify the company bank account",
        "missing_signatory        Add a signatory",
      ].join("\n"),
    );
  });

  test("--company-uuid overrides the company in the path", async () => {
    const s = stub((u) => (u.includes("/payrolls/blockers") ? { status: 200, body: [] } : { status: 404 }));
    await payrollBlockersHandler({ ...auth, companyUuid: TEST_OVERRIDE_COMPANY_UUID })(ctx);
    const get = s.calls.find((c) => c.method === "GET");
    expect(get?.url).toContain(`/v1/companies/${TEST_OVERRIDE_COMPANY_UUID}/payrolls/blockers`);
  });

  test("an API error surfaces as a failed result", async () => {
    stub(() => ({ status: 404, body: { errors: [{ message: "not found" }] } }));
    const result = await payrollBlockersHandler(auth)(ctx);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.exitCode).toBe(ExitCode.ApiClient);
  });
});

describe("payrollCalculateHandler", () => {
  // The wait/poll and --no-wait behaviors are unit-tested against executePayrollCalculate in
  // payroll.test.ts; the handler tests here cover only handler-level concerns (gate, dry-run,
  // validation, encoding).
  test("an agent-mode calculate without --confirm is blocked and sends nothing", async () => {
    const s = stub(() => ({ status: 500 }));
    const result = await payrollCalculateHandler("pay-1", auth)(ctx);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.exitCode).toBe(ExitCode.Blocked);
    expect(result.error.code).toBe("confirmation_required");
    expect(s.calls).toHaveLength(0);
  });

  test("dry-run describes the PUT and sends nothing", async () => {
    const s = stub(() => ({ status: 500 })); // any real call would fail the test
    const d = data(await payrollCalculateHandler("pay-1", { ...auth, dryRun: true })(ctx));
    expect(d.method).toBe("PUT");
    expect(d.path).toBe(`/v1/companies/${TEST_COMPANY_UUID}/payrolls/pay-1/calculate`);
    // calculate has no request body, so dry-run must not invent one.
    expect(d.body).toBeUndefined();
    expect(s.calls).toHaveLength(0);
  });

  test("percent-encodes the UUID segment so a stray '/' or '?' can't retarget the PUT", async () => {
    const s = stub(() => ({ status: 404 }));
    await payrollCalculateHandler("evil?x=1/y", approved)(ctx);
    const put = s.calls.find((c) => c.method === "PUT");
    expect(put?.url).toContain("/payrolls/evil%3Fx%3D1%2Fy/calculate");
    expect(put?.url).not.toContain("evil?x=1");
    expect(put?.url).not.toContain("/y/calculate");
  });

  test("a 422 (e.g. nothing to calculate) surfaces the upstream body as a failed result", async () => {
    stub((u) =>
      u.includes("/calculate")
        ? { status: 422, body: { errors: [{ category: "invalid_operation", message: "not prepared" }] } }
        : { status: 404 },
    );
    const result = await payrollCalculateHandler("pay-1", approved)(ctx);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.exitCode).toBe(ExitCode.ApiClient);
    expect(result.error.details).toMatchObject({ errors: [{ category: "invalid_operation" }] });
  });

  test("--example publishes the path and async note without a uuid, auth, or any request", async () => {
    const s = stub(() => ({ status: 500 })); // any real call would fail the test
    const d = data(await payrollCalculateHandler(undefined, { example: true })(ctx));
    expect(d.method).toBe("PUT");
    expect(d.path).toBe("/v1/companies/{company_uuid}/payrolls/{payroll_uuid}/calculate");
    // No body key: calculate sends nothing.
    expect(d.body).toBeUndefined();
    expect(s.calls).toHaveLength(0);
  });

  test("missing payroll_uuid blocks before any request", async () => {
    const s = stub(() => ({ status: 500 }));
    const result = await payrollCalculateHandler(undefined, auth)(ctx);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(blockedFields(result)).toEqual(["payroll_uuid"]);
    expect(s.calls).toHaveLength(0);
  });

  test("an invalid --timeout blocks on timeout before any request", async () => {
    const s = stub(() => ({ status: 500 }));
    const result = await payrollCalculateHandler("pay-1", { ...approved, timeout: "0" })(ctx);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(blockedFields(result)).toEqual(["timeout"]);
    expect(s.calls).toHaveLength(0);
  });
});

/** A readFile stub that always returns the same CSV text, ignoring the path. */
const readingCsv = (csv: string) => async (): Promise<string> => csv;

describe("payrollUpdateHandler", () => {
  const CSV = "employee_uuid,job_uuid,regular_hours,bonus\nee-1,job-1,80,250";

  test("PUTs the parsed compensations to the company's payroll-update endpoint", async () => {
    const s = stub((u) => (u.includes("/payrolls/pay-1") ? { status: 200, body: { uuid: "pay-1" } } : { status: 404 }));

    const d = data(await payrollUpdateHandler("pay-1", { ...approved, input: "in.csv" }, readingCsv(CSV))(ctx));
    expect(d.uuid).toBe("pay-1");

    const put = s.calls.find((c) => c.method === "PUT");
    expect(put?.url).toContain(`/v1/companies/${TEST_COMPANY_UUID}/payrolls/pay-1`);
    // The path must NOT be the prepare endpoint.
    expect(put?.url).not.toContain("/prepare");
    expect(put?.body).toEqual({
      employee_compensations: [
        {
          employee_uuid: "ee-1",
          hourly_compensations: [{ name: "Regular Hours", hours: 80, job_uuid: "job-1" }],
          fixed_compensations: [{ name: "Bonus", amount: 250, job_uuid: "job-1" }],
        },
      ],
    });
  });

  test("surfaces an API 422 (e.g. stale version) as a failed result with the upstream body", async () => {
    stub((u) =>
      u.includes("/payrolls/pay-1")
        ? { status: 422, body: { errors: [{ category: "invalid_attribute_value", message: "stale version" }] } }
        : { status: 404 },
    );
    const result = await payrollUpdateHandler("pay-1", { ...approved, input: "in.csv" }, readingCsv(CSV))(ctx);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.exitCode).toBe(ExitCode.ApiClient);
    expect(result.error.details).toMatchObject({ errors: [{ category: "invalid_attribute_value" }] });
  });

  describe("employees who work at more than one location", () => {
    const MIXED_CSV = "employee_uuid,job_uuid,regular_hours,bonus\nee-1,job-1,8,\nee-2,job-2,8,\nee-3,job-3,,50";
    const oneLocation = [
      { uuid: "wa-a", active: true },
      { uuid: "wa-old", active: false },
    ];
    const twoLocations = [
      { uuid: "wa-b", active: true },
      { uuid: "wa-c", active: true },
    ];

    function router(
      addresses: Record<string, MockResponse>,
      payroll: MockResponse = { status: 200, body: { uuid: "pay-1" } },
    ) {
      return (u: string): MockResponse => {
        if (u.includes("/payrolls/pay-1")) return payroll;
        for (const [uuid, response] of Object.entries(addresses)) {
          if (u.includes(`/employees/${uuid}/work_addresses`)) return response;
        }
        return { status: 200, body: oneLocation };
      };
    }
    const puts = <C extends { method: string }>(s: { calls: C[] }) => s.calls.filter((c) => c.method === "PUT");

    test("refuses before sending when an employee with hours works at more than one location", async () => {
      const s = stub(router({ "ee-1": { status: 200, body: twoLocations } }));
      const result = await payrollUpdateHandler("pay-1", { ...approved, input: "in.csv" }, readingCsv(MIXED_CSV))(ctx);
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected failure");
      expect(result.exitCode).toBe(ExitCode.Blocked);
      expect(result.error.code).toBe("multi_location_not_supported");
      expect(result.error.employee_uuids).toEqual(["ee-1"]);
      expect(result.error.message).toContain("nothing was saved");
      expect(result.error.message).toContain("clear their hours cells");
      expect(puts(s)).toHaveLength(0);
      expect(s.calls.some((c) => c.url.includes("/employees/ee-3/"))).toBe(false);
    });

    test("sends the update once every employee with hours has one location", async () => {
      const s = stub(router({}));
      data(await payrollUpdateHandler("pay-1", { ...approved, input: "in.csv" }, readingCsv(MIXED_CSV))(ctx));
      const looked = s.calls.filter((c) => c.url.includes("/work_addresses")).map((c) => c.url);
      expect(looked).toHaveLength(2);
      expect(puts(s)).toHaveLength(1);
    });

    test("an API rejection passes through as the API's own error", async () => {
      const rejected = { errors: [{ category: "invalid_attribute_value", message: "bad pay type" }] };
      stub(router({}, { status: 422, body: rejected }));
      const result = await payrollUpdateHandler("pay-1", { ...approved, input: "in.csv" }, readingCsv(MIXED_CSV))(ctx);
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected failure");
      expect(result.exitCode).toBe(ExitCode.ApiClient);
      expect(result.error.code).toBe("api_client_error");
      expect(result.error.details).toEqual(rejected);
    });

    test("a failed lookup saves nothing and says who couldn't be checked", async () => {
      const s = stub(router({ "ee-2": { status: 403, body: {} } }));
      const result = await payrollUpdateHandler("pay-1", { ...approved, input: "in.csv" }, readingCsv(MIXED_CSV))(ctx);
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected failure");
      expect(result.error.message).toContain(
        "checking the work locations of employee ee-2 failed, so nothing was saved",
      );
      expect(puts(s)).toHaveLength(0);
    });

    test("an employee the API doesn't know is left for the update to report", async () => {
      const s = stub(router({ "ee-2": { status: 404, body: {} } }, { status: 404, body: { errors: [] } }));
      const result = await payrollUpdateHandler("pay-1", { ...approved, input: "in.csv" }, readingCsv(MIXED_CSV))(ctx);
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected failure");
      expect(result.error.code).toBe("api_client_error");
      expect(puts(s)).toHaveLength(1);
    });

    test("a version conflict keeps its own code", async () => {
      const conflict = { errors: [{ category: "invalid_resource_version", message: "stale" }] };
      stub(router({}, { status: 409, body: conflict }));
      const result = await payrollUpdateHandler("pay-1", { ...approved, input: "in.csv" }, readingCsv(MIXED_CSV))(ctx);
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected failure");
      expect(result.exitCode).toBe(ExitCode.Blocked);
      expect(result.error.code).toBe("version_conflict");
      expect(result.error.message).toContain("Re-run `gusto payroll prepare pay-1 --confirm`");
      expect(result.error.message).not.toContain("GET the record");
    });

    test("clearing a multi-location employee's hours keeps their other inputs and skips them in the check", async () => {
      const cleared = "employee_uuid,job_uuid,regular_hours,bonus\nee-1,job-1,,250\nee-2,job-2,8,";
      const s = stub(router({ "ee-1": { status: 200, body: twoLocations } }));
      data(await payrollUpdateHandler("pay-1", { ...approved, input: "in.csv" }, readingCsv(cleared))(ctx));
      expect(puts(s)[0]?.body).toMatchObject({
        employee_compensations: [{ employee_uuid: "ee-1", fixed_compensations: [{ name: "Bonus", amount: 250 }] }, {}],
      });
      expect(s.calls.some((c) => c.url.includes("/employees/ee-1/"))).toBe(false);
    });

    test("dry-run runs the same check and sends no write", async () => {
      const s = stub(router({ "ee-1": { status: 200, body: twoLocations } }));
      const result = await payrollUpdateHandler(
        "pay-1",
        { ...auth, input: "in.csv", dryRun: true },
        readingCsv(MIXED_CSV),
      )(ctx);
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected failure");
      expect(result.error.code).toBe("multi_location_not_supported");
      expect(s.calls.every((c) => c.method === "GET")).toBe(true);
    });

    test("an agent-mode update without --confirm is blocked before any lookup", async () => {
      const s = stub(router({}));
      const result = await payrollUpdateHandler("pay-1", { ...auth, input: "in.csv" }, readingCsv(MIXED_CSV))(ctx);
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected failure");
      expect(result.error.code).toBe("confirmation_required");
      expect(s.calls).toHaveLength(0);
    });
  });

  test("dry-run describes the PUT and its body, and sends no write", async () => {
    const s = stub((u) =>
      u.includes("/work_addresses") ? { status: 200, body: [{ active: true }] } : { status: 500 },
    );
    const d = data(
      await payrollUpdateHandler("pay-1", { ...auth, input: "in.csv", dryRun: true }, readingCsv(CSV))(ctx),
    );
    expect(d.method).toBe("PUT");
    expect(d.path).toBe(`/v1/companies/${TEST_COMPANY_UUID}/payrolls/pay-1`);
    expect(d.body).toMatchObject({ employee_compensations: [{ employee_uuid: "ee-1" }] });
    expect(s.calls.map((c) => c.url)).toEqual([expect.stringContaining("/v1/employees/ee-1/work_addresses")]);
  });

  test("percent-encodes the UUID so a stray '/' or '?' can't retarget the PUT", async () => {
    const s = stub(() => ({ status: 404 }));
    await payrollUpdateHandler("evil?x=1/y", { ...approved, input: "in.csv" }, readingCsv(CSV))(ctx);
    const put = s.calls.find((c) => c.method === "PUT");
    expect(put?.url).toContain("/payrolls/evil%3Fx%3D1%2Fy");
    expect(put?.url).not.toContain("evil?x=1");
  });

  test("--example publishes the CSV columns and request shape without a uuid, auth, or request", async () => {
    const s = stub(() => ({ status: 500 }));
    const d = data(await payrollUpdateHandler(undefined, { example: true })(ctx));
    expect(d.method).toBe("PUT");
    expect(d.path).toBe("/v1/companies/{company_uuid}/payrolls/{payroll_uuid}");
    expect((d.csv_columns as { required: string[] }).required).toEqual(["employee_uuid"]);
    expect(s.calls).toHaveLength(0);
  });

  test("missing payroll_uuid and --input both block before any request", async () => {
    const s = stub(() => ({ status: 500 }));
    const result = await payrollUpdateHandler(undefined, auth)(ctx);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(blockedFields(result)).toEqual(["payroll_uuid", "input"]);
    expect(s.calls).toHaveLength(0);
  });

  test("an unreadable --input file is an invalid_input error, not a crash", async () => {
    const s = stub(() => ({ status: 500 }));
    const failingRead = async (): Promise<string> => {
      throw new Error("ENOENT: no such file");
    };
    const result = await payrollUpdateHandler("pay-1", { ...auth, input: "missing.csv" }, failingRead)(ctx);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.exitCode).toBe(ExitCode.Validation);
    expect(result.error.code).toBe("invalid_input");
    expect(s.calls).toHaveLength(0);
  });

  test("reports skipped (no-input) employees in the result data", async () => {
    const s = stub((u) => {
      if (u.includes("/employees/ee-1/jobs")) return { status: 200, body: [{ uuid: "job-1" }] };
      if (u.includes("/payrolls/pay-1")) return { status: 200, body: { uuid: "pay-1" } };
      return { status: 404 };
    });
    const csv = "employee_uuid,bonus\nee-1,250\nee-2,";
    const d = data(await payrollUpdateHandler("pay-1", { ...approved, input: "in.csv" }, readingCsv(csv))(ctx));
    expect(d.uuid).toBe("pay-1");
    expect(d.skipped_employees).toEqual([{ employee_uuid: "ee-2", line: 3 }]);
    const put = s.calls.find((c) => c.method === "PUT");
    expect((put?.body as { employee_compensations: { employee_uuid: string }[] }).employee_compensations).toHaveLength(
      1,
    );
  });

  test("an invalid CSV blocks with exit 7 before any request", async () => {
    const s = stub(() => ({ status: 500 }));
    const result = await payrollUpdateHandler("pay-1", { ...auth, input: "in.csv" }, readingCsv("nope\n1"))(ctx);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.exitCode).toBe(ExitCode.Validation);
    expect(s.calls).toHaveLength(0);
  });

  test("infers job_uuid for a single-job employee whose CSV omitted it (GET /jobs, then PUT)", async () => {
    const s = stub((u) => {
      if (u.includes("/employees/ee-1/jobs")) return { status: 200, body: [{ uuid: "job-1", title: "Engineer" }] };
      if (u.includes("/payrolls/pay-1")) return { status: 200, body: { uuid: "pay-1" } };
      return { status: 404 };
    });

    const csv = "employee_uuid,regular_hours\nee-1,40";
    const d = data(await payrollUpdateHandler("pay-1", { ...approved, input: "in.csv" }, readingCsv(csv))(ctx));
    expect(d.uuid).toBe("pay-1");

    const get = s.calls.find((c) => c.method === "GET");
    const put = s.calls.find((c) => c.method === "PUT");
    expect(get?.url).toContain("/v1/employees/ee-1/jobs");
    expect(put?.body).toEqual({
      employee_compensations: [
        {
          employee_uuid: "ee-1",
          hourly_compensations: [{ name: "Regular Hours", hours: 40, job_uuid: "job-1" }],
        },
      ],
    });
  });

  test("blocks (no PUT) when a multi-job employee's CSV omits job_uuid", async () => {
    const s = stub((u) => {
      if (u.includes("/employees/ee-multi/jobs"))
        return {
          status: 200,
          body: [
            { uuid: "job-a", title: "Day" },
            { uuid: "job-b", title: "Night" },
          ],
        };
      return { status: 404 };
    });

    const csv = "employee_uuid,regular_hours\nee-multi,40";
    const result = await payrollUpdateHandler("pay-1", { ...auth, input: "in.csv" }, readingCsv(csv))(ctx);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.exitCode).toBe(ExitCode.Validation);
    expect(result.error.blocked_on?.[0]?.field).toContain("ee-multi");
    expect(s.calls.filter((c) => c.method === "PUT")).toHaveLength(0);
  });

  test("skips the /jobs lookup when every CSV row already has job_uuid", async () => {
    const s = stub((u) => (u.includes("/payrolls/pay-1") ? { status: 200, body: { uuid: "pay-1" } } : { status: 404 }));
    await payrollUpdateHandler("pay-1", { ...approved, input: "in.csv" }, readingCsv(CSV))(ctx);

    expect(s.calls.filter((c) => c.url.includes("/jobs"))).toHaveLength(0);
    expect(s.calls.filter((c) => c.method === "PUT")).toHaveLength(1);
  });

  test("dry-run with missing job_uuid skips the inference fetch and flags the drift in inferred_at_send", async () => {
    const s = stub((u) =>
      u.includes("/work_addresses") ? { status: 200, body: [{ active: true }] } : { status: 500 },
    );
    const csv = "employee_uuid,regular_hours\nee-1,40\nee-2,20";
    const d = data(
      await payrollUpdateHandler("pay-1", { ...auth, input: "in.csv", dryRun: true }, readingCsv(csv))(ctx),
    );
    expect(d.method).toBe("PUT");
    const firstRow = (d.body as { employee_compensations: { hourly_compensations: { job_uuid?: string }[] }[] })
      .employee_compensations[0];
    expect(firstRow?.hourly_compensations[0]?.job_uuid).toBeUndefined();
    expect(d.inferred_at_send).toEqual(["ee-1", "ee-2"]);
    expect(s.calls.filter((c) => !c.url.includes("/work_addresses"))).toHaveLength(0);
  });

  test("dry-run omits inferred_at_send when every row already carries a job_uuid", async () => {
    stub((u) => (u.includes("/work_addresses") ? { status: 200, body: [{ active: true }] } : { status: 500 }));
    const d = data(
      await payrollUpdateHandler("pay-1", { ...auth, input: "in.csv", dryRun: true }, readingCsv(CSV))(ctx),
    );
    expect(d.inferred_at_send).toBeUndefined();
  });

  test("a /jobs lookup failure surfaces with the employee uuid in the error and no PUT happens", async () => {
    const s = stub((u) => {
      if (u.includes("/employees/ee-1/jobs")) return { status: 404, body: { error: "not found" } };
      return { status: 404 };
    });

    const csv = "employee_uuid,regular_hours\nee-1,40";
    const result = await payrollUpdateHandler("pay-1", { ...auth, input: "in.csv" }, readingCsv(csv))(ctx);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.error.message).toContain("ee-1");
    expect(s.calls.filter((c) => c.method === "PUT")).toHaveLength(0);
  });

  test("with multiple employees all needing inference, each /jobs succeeds in parallel and their job_uuids all land on the PUT body", async () => {
    const s = stub((u) => {
      if (u.includes("/employees/ee-1/jobs")) return { status: 200, body: [{ uuid: "job-1" }] };
      if (u.includes("/employees/ee-2/jobs")) return { status: 200, body: [{ uuid: "job-2" }] };
      if (u.includes("/employees/ee-3/jobs")) return { status: 200, body: [{ uuid: "job-3" }] };
      if (u.includes("/payrolls/pay-1")) return { status: 200, body: { uuid: "pay-1" } };
      return { status: 404 };
    });

    const csv = "employee_uuid,regular_hours\nee-1,40\nee-2,30\nee-3,20";
    const d = data(await payrollUpdateHandler("pay-1", { ...approved, input: "in.csv" }, readingCsv(csv))(ctx));
    expect(d.uuid).toBe("pay-1");

    const gets = s.calls.filter((c) => c.method === "GET" && c.url.includes("/jobs"));
    expect(gets.map((c) => c.url).sort()).toEqual([
      expect.stringContaining("/v1/employees/ee-1/jobs"),
      expect.stringContaining("/v1/employees/ee-2/jobs"),
      expect.stringContaining("/v1/employees/ee-3/jobs"),
    ]);

    const put = s.calls.find((c) => c.method === "PUT");
    const compensations = (
      put?.body as { employee_compensations: { employee_uuid: string; hourly_compensations: { job_uuid: string }[] }[] }
    ).employee_compensations;
    expect(compensations.map((c) => c.employee_uuid).sort()).toEqual(["ee-1", "ee-2", "ee-3"]);
    const byId = (id: string): string | undefined => {
      const row = compensations.find((c) => c.employee_uuid === id);
      if (!row) throw new Error(`row for ${id} not in PUT body`);
      return row.hourly_compensations[0]?.job_uuid;
    };
    expect(byId("ee-1")).toBe("job-1");
    expect(byId("ee-2")).toBe("job-2");
    expect(byId("ee-3")).toBe("job-3");
  });

  test("with multiple employees in the CSV, one failing /jobs lookup names that employee and no PUT happens", async () => {
    const s = stub((u) => {
      if (u.includes("/employees/ee-1/jobs")) return { status: 200, body: [{ uuid: "job-1" }] };
      if (u.includes("/employees/ee-2/jobs")) return { status: 404, body: { error: "missing" } };
      if (u.includes("/employees/ee-3/jobs")) return { status: 200, body: [{ uuid: "job-3" }] };
      return { status: 404 };
    });

    const csv = "employee_uuid,regular_hours\nee-1,40\nee-2,30\nee-3,20";
    const result = await payrollUpdateHandler("pay-1", { ...auth, input: "in.csv" }, readingCsv(csv))(ctx);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.error.message).toContain("ee-2");
    expect(result.error.message).not.toContain("ee-1:");
    expect(result.error.message).not.toContain("ee-3:");
    expect(s.calls.filter((c) => c.method === "PUT")).toHaveLength(0);
  });

  test("a non-array /jobs body fails with malformed_response and no PUT happens", async () => {
    const s = stub((u) => {
      if (u.includes("/employees/ee-1/jobs")) return { status: 200, body: { not: "an array" } };
      return { status: 200, body: { uuid: "pay-1" } };
    });

    const csv = "employee_uuid,regular_hours\nee-1,40";
    const result = await payrollUpdateHandler("pay-1", { ...auth, input: "in.csv" }, readingCsv(csv))(ctx);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.error.code).toBe("malformed_response");
    expect(result.error.message).toContain("/v1/employees/ee-1/jobs");
    expect(s.calls.filter((c) => c.method === "PUT")).toHaveLength(0);
  });

  test("a /jobs entry with a null/missing uuid fails with malformed_response, not a silent drop", async () => {
    const s = stub((u) => {
      if (u.includes("/employees/ee-1/jobs"))
        return { status: 200, body: [{ uuid: "job-1" }, { uuid: null }, { title: "no uuid" }] };
      return { status: 404 };
    });

    const csv = "employee_uuid,regular_hours\nee-1,40";
    const result = await payrollUpdateHandler("pay-1", { ...approved, input: "in.csv" }, readingCsv(csv))(ctx);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.error.code).toBe("malformed_response");
    expect(result.error.message).toContain("ee-1");
    expect(s.calls.filter((c) => c.method === "PUT")).toHaveLength(0);
  });

  test("an employee with zero jobs (empty /jobs array) blocks with a clear client-side message", async () => {
    const s = stub((u) => {
      if (u.includes("/employees/ee-1/jobs")) return { status: 200, body: [] };
      return { status: 404 };
    });

    const csv = "employee_uuid,regular_hours\nee-1,40";
    const result = await payrollUpdateHandler("pay-1", { ...approved, input: "in.csv" }, readingCsv(csv))(ctx);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.exitCode).toBe(ExitCode.Validation);
    expect(result.error.blocked_on?.[0]?.field).toContain("ee-1");
    expect(s.calls.filter((c) => c.method === "PUT")).toHaveLength(0);
  });

  test("an empty-string uuid in the /jobs response also fails with malformed_response", async () => {
    const s = stub((u) => {
      if (u.includes("/employees/ee-1/jobs")) return { status: 200, body: [{ uuid: "" }] };
      return { status: 404 };
    });
    const csv = "employee_uuid,regular_hours\nee-1,40";
    const result = await payrollUpdateHandler("pay-1", { ...approved, input: "in.csv" }, readingCsv(csv))(ctx);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.error.code).toBe("malformed_response");
    expect(s.calls.filter((c) => c.method === "PUT")).toHaveLength(0);
  });
});

describe("renderPayrollBlockers", () => {
  test("uses the singular for one blocker", () => {
    expect(renderPayrollBlockers([{ key: "k", message: "m" }])).toStartWith(
      "1 payroll blocker; resolve it before payroll can run.",
    );
  });

  test("keeps a row for a malformed entry and a missing message", () => {
    const out = renderPayrollBlockers([{ key: "only_key" }, "bare", null]);
    expect(out).toStartWith("3 payroll blockers;");
    expect(out).toContain("only_key");
    expect(out).toContain('"bare"');
    expect(out).toContain("null");
  });

  test("shows a structured message or an unrecognized entry as JSON instead of a blank row", () => {
    const out = renderPayrollBlockers([
      { key: "structured", message: { text: "nested" } },
      { error_key: "other_shape" },
      { key: "", message: "  " },
    ]);
    expect(out).toContain('{"text":"nested"}');
    expect(out).toContain('{"error_key":"other_shape"}');
    expect(out).toContain('{"key":"","message":"  "}');
    expect(out).not.toContain("[object Object]");
  });

  test("falls back to JSON when the body isn't an array", () => {
    expect(renderPayrollBlockers({ unexpected: true })).toBe(JSON.stringify({ unexpected: true }, null, 2));
  });
});
