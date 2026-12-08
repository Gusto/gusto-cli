import { afterEach, describe, expect, test } from "bun:test";
import { ExitCode } from "../lib/exit-codes.ts";
import {
  TEST_AUTH as auth,
  TEST_CONTEXT as ctx,
  blockedFields,
  routeFetch,
  stubGlobalFetch,
  TEST_COMPANY_UUID,
} from "../lib/test-support.ts";
import { payScheduleCreateHandler } from "../lib/pay-schedule.ts";
import {
  payScheduleAssignmentsHandler,
  payScheduleListHandler,
  payScheduleShowHandler,
  renderPayScheduleList,
} from "./pay-schedule.ts";

describe("pay-schedule read handlers", () => {
  let restore: () => void = () => {};
  afterEach(() => restore());

  test("list GETs the company pay_schedules collection", async () => {
    const { calls, restore: r } = routeFetch([{ match: "/pay_schedules", status: 200, body: [{ uuid: "ps-1" }] }]);
    restore = r;
    const result = await payScheduleListHandler({ ...auth })(ctx);
    expect(result.ok).toBe(true);
    const get = calls.find((c) => c.method === "GET");
    expect(get?.url).toContain(`/v1/companies/${TEST_COMPANY_UUID}/pay_schedules`);
    expect(get?.url).not.toContain("/assignments");
  });

  test("assignments GETs the assignments sub-resource", async () => {
    const { calls, restore: r } = routeFetch([
      { match: "/pay_schedules/assignments", status: 200, body: { employees: [] } },
    ]);
    restore = r;
    const result = await payScheduleAssignmentsHandler({ ...auth })(ctx);
    expect(result.ok).toBe(true);
    const get = calls.find((c) => c.method === "GET");
    expect(get?.url).toContain(`/v1/companies/${TEST_COMPANY_UUID}/pay_schedules/assignments`);
  });

  test("show GETs a single pay schedule by uuid", async () => {
    const { calls, restore: r } = routeFetch([{ match: "/pay_schedules/ps-9", status: 200, body: { uuid: "ps-9" } }]);
    restore = r;
    const result = await payScheduleShowHandler("ps-9", { ...auth })(ctx);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.data).toMatchObject({ uuid: "ps-9" });
    const get = calls.find((c) => c.method === "GET");
    expect(get?.url).toContain(`/v1/companies/${TEST_COMPANY_UUID}/pay_schedules/ps-9`);
  });

  test("show percent-encodes the pay schedule uuid so it can't retarget the request", async () => {
    const { calls, restore: r } = routeFetch([{ match: "/pay_schedules/", status: 200, body: {} }]);
    restore = r;
    await payScheduleShowHandler("a/b?c", { ...auth })(ctx);
    const get = calls.find((c) => c.method === "GET");
    expect(get?.url).toContain("/pay_schedules/a%2Fb%3Fc");
    expect(get?.url).not.toContain("/pay_schedules/a/b");
  });
});

describe("payScheduleCreateHandler anchor_end_of_pay_period validation", () => {
  test("biweekly without --anchor-end-of-pay-period is refused pre-flight", async () => {
    const result = await payScheduleCreateHandler({ ...auth, frequency: "biweekly", firstPayday: "2026-07-03" })(ctx);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.exitCode).toBe(ExitCode.Validation);
    expect(blockedFields(result)).toContain("anchor-end-of-pay-period");
  });

  test("weekly also requires it", async () => {
    const result = await payScheduleCreateHandler({ ...auth, frequency: "weekly", firstPayday: "2026-07-03" })(ctx);
    expect(blockedFields(result)).toContain("anchor-end-of-pay-period");
  });

  test("biweekly with the anchor end date proceeds (dry-run shows it in the body)", async () => {
    const result = await payScheduleCreateHandler({
      ...auth,
      frequency: "biweekly",
      firstPayday: "2026-07-03",
      anchorEndOfPayPeriod: "2026-06-26",
      dryRun: true,
    })(ctx);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.data).toMatchObject({
      body: { frequency: "Every other week", anchor_pay_date: "2026-07-03", anchor_end_of_pay_period: "2026-06-26" },
    });
  });

  test("an unknown frequency string is refused with a validation error", async () => {
    const result = await payScheduleCreateHandler({ ...auth, frequency: "fortnightly", firstPayday: "2026-07-03" })(
      ctx,
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.exitCode).toBe(ExitCode.Validation);
    expect(blockedFields(result)).toContain("frequency");
  });

  test("monthly also requires it", async () => {
    const result = await payScheduleCreateHandler({
      ...auth,
      frequency: "monthly",
      firstPayday: "2026-07-31",
      day1: "31",
    })(ctx);
    expect(blockedFields(result)).toContain("anchor-end-of-pay-period");
  });
});

describe("payScheduleCreateHandler monthly", () => {
  test("monthly without --day-1 is refused pre-flight", async () => {
    const result = await payScheduleCreateHandler({
      ...auth,
      frequency: "monthly",
      firstPayday: "2026-07-31",
      anchorEndOfPayPeriod: "2026-07-31",
    })(ctx);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.exitCode).toBe(ExitCode.Validation);
    expect(blockedFields(result)).toContain("day-1");
  });

  test("monthly does not require --day-2", async () => {
    const result = await payScheduleCreateHandler({
      ...auth,
      frequency: "monthly",
      firstPayday: "2026-07-31",
      anchorEndOfPayPeriod: "2026-07-31",
      day1: "31",
      dryRun: true,
    })(ctx);
    if (!result.ok) throw new Error(`expected ok, got ${JSON.stringify(result.error)}`);
  });

  test("monthly with --day-1 builds a Monthly body with day_1 and no day_2", async () => {
    const result = await payScheduleCreateHandler({
      ...auth,
      frequency: "monthly",
      firstPayday: "2026-07-31",
      anchorEndOfPayPeriod: "2026-07-31",
      day1: "31",
      dryRun: true,
    })(ctx);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.data).toMatchObject({
      body: {
        frequency: "Monthly",
        anchor_pay_date: "2026-07-31",
        anchor_end_of_pay_period: "2026-07-31",
        day_1: 31,
      },
    });
    expect((result.data as { body: Record<string, unknown> }).body).not.toHaveProperty("day_2");
  });

  test("a --day-2 on a monthly schedule is ignored, not sent", async () => {
    const result = await payScheduleCreateHandler({
      ...auth,
      frequency: "monthly",
      firstPayday: "2026-07-31",
      anchorEndOfPayPeriod: "2026-07-31",
      day1: "31",
      day2: "15",
      dryRun: true,
    })(ctx);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect((result.data as { body: Record<string, unknown> }).body).not.toHaveProperty("day_2");
  });
});

describe("payScheduleCreateHandler twice-per-month (semi-monthly)", () => {
  test("semi-monthly without --day-1 is refused", async () => {
    const result = await payScheduleCreateHandler({
      ...auth,
      frequency: "semi-monthly",
      firstPayday: "2026-07-15",
      anchorEndOfPayPeriod: "2026-07-15",
      day2: "30",
    })(ctx);
    expect(blockedFields(result)).toContain("day-1");
  });

  test("semi-monthly without --day-2 is refused", async () => {
    const result = await payScheduleCreateHandler({
      ...auth,
      frequency: "semi-monthly",
      firstPayday: "2026-07-15",
      anchorEndOfPayPeriod: "2026-07-15",
      day1: "15",
    })(ctx);
    expect(blockedFields(result)).toContain("day-2");
  });

  test("semi-monthly with both days builds a Twice per month body", async () => {
    const result = await payScheduleCreateHandler({
      ...auth,
      frequency: "semi-monthly",
      firstPayday: "2026-07-15",
      anchorEndOfPayPeriod: "2026-07-15",
      day1: "15",
      day2: "30",
      dryRun: true,
    })(ctx);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.data).toMatchObject({
      body: {
        frequency: "Twice per month",
        anchor_pay_date: "2026-07-15",
        anchor_end_of_pay_period: "2026-07-15",
        day_1: 15,
        day_2: 30,
      },
    });
  });
});

describe("payScheduleCreateHandler --example", () => {
  test("no frequency falls through to the biweekly shape", async () => {
    const result = await payScheduleCreateHandler({ ...auth, example: true })(ctx);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.data).toMatchObject({ body: { frequency: "Every other week" } });
  });

  test("monthly shows a Monthly shape with day_1 and no day_2", async () => {
    const result = await payScheduleCreateHandler({ ...auth, example: true, frequency: "monthly" })(ctx);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.data).toMatchObject({ body: { frequency: "Monthly", day_1: 31 } });
    expect((result.data as { body: Record<string, unknown> }).body).not.toHaveProperty("day_2");
  });

  test("semi-monthly shows a Twice per month shape with both days", async () => {
    const result = await payScheduleCreateHandler({ ...auth, example: true, frequency: "semi-monthly" })(ctx);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.data).toMatchObject({ body: { frequency: "Twice per month", day_1: 15, day_2: 30 } });
  });
});

describe("payScheduleCreateHandler day-of-month validation", () => {
  test("a non-integer --day-1 is refused", async () => {
    const result = await payScheduleCreateHandler({
      ...auth,
      frequency: "monthly",
      firstPayday: "2026-07-31",
      anchorEndOfPayPeriod: "2026-07-31",
      day1: "last",
    })(ctx);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.exitCode).toBe(ExitCode.Validation);
    expect(blockedFields(result)).toContain("day-1");
  });

  test("a --day-1 outside 1-31 is refused", async () => {
    const result = await payScheduleCreateHandler({
      ...auth,
      frequency: "monthly",
      firstPayday: "2026-07-31",
      anchorEndOfPayPeriod: "2026-07-31",
      day1: "32",
    })(ctx);
    expect(blockedFields(result)).toContain("day-1");
  });
});

describe("payScheduleCreateHandler write confirmation gate", () => {
  let restore: () => void = () => {};
  afterEach(() => restore());

  const validBiweekly = {
    ...auth,
    frequency: "biweekly",
    firstPayday: "2026-07-03",
    anchorEndOfPayPeriod: "2026-06-26",
  };

  test("an agent-mode create without --confirm is blocked and sends nothing", async () => {
    const s = stubGlobalFetch(() => ({ status: 500 }));
    restore = s.restore;
    const result = await payScheduleCreateHandler(validBiweekly)(ctx);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.exitCode).toBe(ExitCode.Blocked);
    expect(result.error.code).toBe("confirmation_required");
    expect(s.calls).toHaveLength(0);
  });

  test("--confirm lets the create POST the pay schedule", async () => {
    const s = stubGlobalFetch((u) =>
      u.includes("/pay_schedules") ? { status: 201, body: { uuid: "ps-1" } } : { status: 404 },
    );
    restore = s.restore;
    const result = await payScheduleCreateHandler({ ...validBiweekly, confirm: true })(ctx);
    expect(result.ok).toBe(true);
    const post = s.calls.find((c) => c.method === "POST");
    expect(post?.url).toContain(`/v1/companies/${TEST_COMPANY_UUID}/pay_schedules`);
  });
});

describe("renderPayScheduleList", () => {
  test("shows name, uuid, frequency, anchor date and status", () => {
    const out = renderPayScheduleList([
      {
        uuid: "ps-1",
        name: "Every other week",
        frequency: "Every other week",
        anchor_pay_date: "2026-01-09",
        active: true,
      },
      {
        uuid: "ps-2",
        name: "Monthly",
        custom_name: "Salaried",
        frequency: "Monthly",
        anchor_pay_date: "2026-01-30",
        active: false,
      },
    ]);
    expect(out.split("\n")).toEqual([
      "Name              UUID  Frequency         Anchor pay date  Status",
      "Every other week  ps-1  Every other week  2026-01-09       active",
      "Salaried          ps-2  Monthly           2026-01-30       inactive",
    ]);
  });

  test("falls back to name when custom_name is blank", () => {
    expect(renderPayScheduleList([{ uuid: "ps-1", name: "Monthly", custom_name: "" }])).toContain("Monthly  ps-1");
    expect(renderPayScheduleList([{ uuid: "ps-1", name: "Monthly", custom_name: null }])).toContain("Monthly  ps-1");
  });

  test("says so when there are no pay schedules", () => {
    expect(renderPayScheduleList([])).toBe("No pay schedules.");
  });

  test("the list handler attaches it as the human renderer", async () => {
    const { restore } = routeFetch([{ match: "/pay_schedules", status: 200, body: [{ uuid: "ps-1" }] }]);
    try {
      const result = await payScheduleListHandler({ ...auth })(ctx);
      if (!result.ok) throw new Error("expected ok");
      expect(result.human?.()).toContain("ps-1");
    } finally {
      restore();
    }
  });
});
