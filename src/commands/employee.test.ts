import { describe, expect, test } from "bun:test";
import {
  buildComplianceNudge,
  bucketEmployees,
  buildEmployeeList,
  type EmployeeListSummary,
  parseStatus,
  renderEmployeeList,
} from "./employee.ts";

describe("buildComplianceNudge", () => {
  test("lists unanswered editable requirements as outstanding", () => {
    const nudge = buildComplianceNudge("MD", {
      requirement_sets: [
        {
          key: "registrations",
          requirements: [
            { key: "withholding_number", label: "Withholding Number", editable: true, value: null },
            { key: "already_set", label: "Already Set", editable: true, value: "123" },
          ],
        },
      ],
    });
    expect(nudge.state).toBe("MD");
    expect(nudge.outstanding).toEqual([
      { key: "withholding_number", label: "Withholding Number", payroll_blocking: false },
    ]);
  });

  test("a non-editable or blank-string requirement is excluded/included correctly", () => {
    const nudge = buildComplianceNudge("MD", {
      requirement_sets: [
        {
          key: "registrations",
          requirements: [
            { key: "readonly_field", label: "Readonly", editable: false, value: null },
            { key: "blank_field", label: "Blank", editable: true, value: "" },
          ],
        },
      ],
    });
    expect(nudge.outstanding.map((r) => r.key)).toEqual(["blank_field"]);
  });

  test("payroll_blocking is true when any outstanding requirement blocks payroll", () => {
    const nudge = buildComplianceNudge("MD", {
      requirement_sets: [
        {
          key: "registrations",
          requirements: [{ key: "withholding_number", editable: true, value: null, payroll_blocking: true }],
        },
      ],
    });
    expect(nudge.payroll_blocking).toBe(true);
    expect(nudge.outstanding[0]).toEqual({ key: "withholding_number", label: undefined, payroll_blocking: true });
  });

  test("no outstanding requirements yields an empty list and payroll_blocking: false", () => {
    const nudge = buildComplianceNudge("MD", {
      requirement_sets: [{ key: "registrations", requirements: [{ key: "done", editable: true, value: "yes" }] }],
    });
    expect(nudge.outstanding).toEqual([]);
    expect(nudge.payroll_blocking).toBe(false);
  });

  test("a missing requirement_sets/requirements is treated as no outstanding items", () => {
    expect(buildComplianceNudge("MD", {}).outstanding).toEqual([]);
  });
});

describe("parseStatus", () => {
  test("undefined defaults to active", () => {
    expect(parseStatus(undefined)).toEqual({ ok: true, status: "active" });
  });

  test("accepts each valid status", () => {
    expect(parseStatus("active")).toEqual({ ok: true, status: "active" });
    expect(parseStatus("onboarding")).toEqual({ ok: true, status: "onboarding" });
    expect(parseStatus("terminated")).toEqual({ ok: true, status: "terminated" });
    expect(parseStatus("all")).toEqual({ ok: true, status: "all" });
  });

  test("rejects an unknown value with the allowed list in the reason", () => {
    const result = parseStatus("pending");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toContain("active");
      expect(result.reason).toContain("pending");
    }
  });
});

// Mirrors the sandbox distribution: 16 active, 63 onboarding, 6 terminated = 85 total.
const FIXTURE = [
  ...Array.from({ length: 16 }, (_, i) => ({ uuid: `a${i}`, onboarding_status: "onboarding_completed" })),
  ...Array.from({ length: 51 }, (_, i) => ({ uuid: `b${i}`, onboarding_status: "admin_onboarding_incomplete" })),
  ...Array.from({ length: 9 }, (_, i) => ({ uuid: `c${i}`, onboarding_status: "self_onboarding_pending_invite" })),
  ...Array.from({ length: 3 }, (_, i) => ({ uuid: `d${i}`, onboarding_status: "self_onboarding_invited_overdue" })),
  ...Array.from({ length: 6 }, (_, i) => ({
    uuid: `t${i}`,
    terminated: true,
    onboarding_status: "onboarding_completed",
  })),
];

describe("bucketEmployees", () => {
  test("partitions into active / onboarding / terminated matching the ticket counts", () => {
    const buckets = bucketEmployees(FIXTURE);
    expect(buckets.active).toHaveLength(16);
    expect(buckets.onboarding).toHaveLength(63);
    expect(buckets.terminated).toHaveLength(6);
  });

  test("terminated wins even when onboarding is complete", () => {
    const buckets = bucketEmployees([{ terminated: true, onboarding_status: "onboarding_completed" }]);
    expect(buckets.terminated).toHaveLength(1);
    expect(buckets.active).toHaveLength(0);
  });

  test("an unknown onboarding_status on a non-terminated employee falls into onboarding", () => {
    const buckets = bucketEmployees([{ onboarding_status: "some_new_status" }]);
    expect(buckets.onboarding).toHaveLength(1);
  });
});

describe("buildEmployeeList", () => {
  test("summary always carries the full breakdown regardless of filter", () => {
    const { summary } = buildEmployeeList(FIXTURE, "active", true);
    expect(summary).toEqual({ total: 85, active: 16, onboarding: 63, terminated: 6, filter_applied: "active" });
  });

  test("active filter returns only the 16 active employees", () => {
    const { employees } = buildEmployeeList(FIXTURE, "active", true);
    expect(employees).toHaveLength(16);
  });

  test("onboarding filter returns only the 63 onboarding employees", () => {
    const { employees } = buildEmployeeList(FIXTURE, "onboarding", true);
    expect(employees).toHaveLength(63);
  });

  test("terminated filter returns only the 6 terminated employees", () => {
    const { employees } = buildEmployeeList(FIXTURE, "terminated", true);
    expect(employees).toHaveLength(6);
  });

  test("all filter returns every record in original order", () => {
    const { employees, summary } = buildEmployeeList(FIXTURE, "all", true);
    expect(employees).toHaveLength(85);
    expect((summary as EmployeeListSummary).filter_applied).toBe("all");
    expect((employees[0] as { uuid: string }).uuid).toBe("a0");
  });

  test("a non-array body yields zero counts and an empty list", () => {
    const { summary, employees } = buildEmployeeList(null, "active", true);
    expect(summary).toEqual({ total: 0, active: 0, onboarding: 0, terminated: 0, filter_applied: "active" });
    expect(employees).toHaveLength(0);
  });

  test("non-object entries are dropped before counting, so summary and rows agree", () => {
    const body = [null, "x", [1], { uuid: "e-1", onboarding_status: "onboarding_completed" }];
    const data = buildEmployeeList(body, "all", true);
    expect(data.summary).toEqual({ total: 1, active: 1, onboarding: 0, terminated: 0, filter_applied: "all" });
    expect(data.employees).toEqual([{ uuid: "e-1", onboarding_status: "onboarding_completed" }]);
    expect(renderEmployeeList(data)).toBe(
      "1 employee: 1 active, 0 onboarding, 0 terminated (showing all)\n\nName  UUID  Status  Job title  Department\n      e-1   active",
    );
  });

  // coversAll=false is what the handler passes for partial pages and for cursor-resumed
  // walks (where the walk reached the end but didn't start at page 1). Summary must be
  // absent so consumers don't read partial counts as company totals.
  test("coversAll=false: summary is omitted, employees is the filtered subset", () => {
    const { summary, employees } = buildEmployeeList(FIXTURE, "active", false);
    expect(summary).toBeUndefined();
    expect(employees).toHaveLength(16);
  });

  test("coversAll=false with --status all returns every item but no summary", () => {
    const { summary, employees } = buildEmployeeList(FIXTURE, "all", false);
    expect(summary).toBeUndefined();
    expect(employees).toHaveLength(85);
  });
});

describe("renderEmployeeList", () => {
  const employees = [
    {
      uuid: "e-1",
      first_name: "Alexander",
      preferred_first_name: "Alex",
      last_name: "Hamilton",
      onboarding_status: "onboarding_completed",
      department: "Engineering",
      jobs: [
        { title: "Contractor liaison", primary: false },
        { title: "Engineer", primary: true },
      ],
    },
    { uuid: "e-2", first_name: "Grace", last_name: "Hopper", terminated: true },
  ];

  test("prints the roster summary above a compact table", () => {
    const out = renderEmployeeList(buildEmployeeList(employees, "all", true));
    expect(out.split("\n")).toEqual([
      "2 employees: 1 active, 0 onboarding, 1 terminated (showing all)",
      "",
      "Name           UUID  Status      Job title  Department",
      "Alex Hamilton  e-1   active      Engineer   Engineering",
      "Grace Hopper   e-2   terminated",
    ]);
  });

  test("falls back to the first job and singularizes a one-person roster", () => {
    const out = renderEmployeeList(
      buildEmployeeList(
        [{ uuid: "e-3", first_name: "Ada", onboarding_status: "onboarding_completed", jobs: [{ title: "Analyst" }] }],
        "all",
        true,
      ),
    );
    expect(out).toStartWith("1 employee: 1 active");
    expect(out).toContain("Ada   e-3   active  Analyst");
  });

  test("omits the summary when the walk didn't cover the whole roster", () => {
    const out = renderEmployeeList(buildEmployeeList(employees, "all", false));
    expect(out.startsWith("Name")).toBe(true);
  });

  test("says so when nothing matches the status filter", () => {
    const out = renderEmployeeList(buildEmployeeList(employees, "onboarding", true));
    expect(out.endsWith("No matching employees.")).toBe(true);
  });
});
