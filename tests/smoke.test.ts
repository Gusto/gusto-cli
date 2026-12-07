import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Run, spawnCapture } from "./support";
import pkg from "../package.json" with { type: "json" };

const BIN_PATH = path.resolve(import.meta.dir, "..", "dist", "gusto");

// Employee commands validate their identifier before resolving auth, so any row that expects to
// reach the auth check needs a well-formed uuid rather than a short slug.
const EMPLOYEE_UUID = "3f2a8c1d-0000-4111-2222-333344445555";
const ADDRESS_UUID = "9b8c7d6e-0000-4111-2222-333344445555";
const CONTRACTOR_UUID = "1a2b3c4d-0000-4111-2222-333344445555";
const CONTRACTOR_PAYMENT_UUID = "5e6f7a8b-0000-4111-2222-333344445555";
const CONTRACTOR_PAYMENT_GROUP_UUID = "9c0d1e2f-0000-4111-2222-333344445555";
const TIME_SHEET_UUID = "7a6b5c4d-0000-4111-2222-333344445555";
const COMPANY_UUID = "3c2b1a09-0000-4111-2222-333344445555";
const PAY_SCHEDULE_UUID = "1a2b3c4d-0000-4111-2222-333344445556";
const PAYROLL_UUID = "5e6f7a8b-0000-4111-2222-333344445557";
const JOB_UUID = "2b3c4d5e-0000-4111-2222-333344445558";

// Isolate the credential store so smoke runs never read the developer's real
// ~/.config/gusto (and so token-dependent commands stay deterministic).
const ISOLATED_CONFIG = mkdtempSync(path.join(tmpdir(), "gusto-cli-smoke-"));

async function run(args: string[], env: Record<string, string> = {}, stdin?: string): Promise<Run> {
  return spawnCapture(
    [BIN_PATH, ...args],
    {
      ...stripGustoEnv(process.env),
      XDG_CONFIG_HOME: ISOLATED_CONFIG,
      // Pinned by default so the auto-update background check never fires a real network call
      // during a smoke run - it's covered hermetically in lib/auto-update.test.ts. A test that
      // wants to exercise the trigger itself overrides GUSTO_CLI_VERSION explicitly.
      GUSTO_CLI_VERSION: pkg.version,
      ...env,
    },
    { stdin },
  );
}

function stripGustoEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && !k.startsWith("GUSTO_")) out[k] = v;
  }
  return out;
}

function nudgeContext(stderr: string): Record<string, unknown> {
  const context = stderr.match(/--context '([^']+)'/)?.[1];
  if (context === undefined) throw new Error(`no feedback context in stderr: ${stderr}`);
  return JSON.parse(context) as Record<string, unknown>;
}

describe("compiled binary", () => {
  beforeAll(() => {
    if (!existsSync(BIN_PATH)) {
      throw new Error(`Binary not found at ${BIN_PATH}. Run \`bun run build\` first.`);
    }
  });

  test("--version prints the version and exits 0", async () => {
    const result = await run(["--version"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe(pkg.version);
  });

  test("--help lists all top-level commands and exits 0", async () => {
    const result = await run(["--help"]);
    expect(result.exitCode).toBe(0);
    for (const cmd of [
      "company",
      "employee",
      "contractor",
      "contractor-payment",
      "contractor-payment-group",
      "department",
      "job",
      "compensation",
      "pay-schedule",
      "payroll",
      "ledger",
      "report",
      "auth",
      "skill",
      "config",
      "upgrade",
      "api",
      "mcp",
    ]) {
      expect(result.stdout).toContain(cmd);
    }
  });

  test("unknown command exits 2", async () => {
    const isolated = mkdtempSync(path.join(tmpdir(), "gusto-cli-parse-nudge-"));
    try {
      const result = await run(["this-command-does-not-exist"], { XDG_CONFIG_HOME: isolated });
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain("gusto feedback");
      expect(result.stderr).toContain("--category feature_request");
      expect(nudgeContext(result.stderr).command).toBe("unknown-command");
      expect(JSON.parse(result.stdout.trim()).error.attempted_command).toBe("gusto this-command-does-not-exist");
    } finally {
      rmSync(isolated, { recursive: true, force: true });
    }
  });

  test("parse failures from auth login stay exempt from feedback nudges after global options", async () => {
    const isolated = mkdtempSync(path.join(tmpdir(), "gusto-cli-auth-parse-nudge-"));
    try {
      const result = await run(["--env", "sandbox", "auth", "login", "--not-an-option"], {
        XDG_CONFIG_HOME: isolated,
      });
      expect(result.exitCode).toBe(2);
      expect(result.stderr).not.toContain("gusto feedback");
    } finally {
      rmSync(isolated, { recursive: true, force: true });
    }
  });

  test("parse failures from config stay exempt when a global option consumes a separate value", async () => {
    const isolated = mkdtempSync(path.join(tmpdir(), "gusto-cli-config-parse-nudge-"));
    try {
      const result = await run(["--fields", "value", "config", "get", "environment", "--not-an-option"], {
        XDG_CONFIG_HOME: isolated,
      });
      expect(result.exitCode).toBe(2);
      expect(result.stderr).not.toContain("gusto feedback");
    } finally {
      rmSync(isolated, { recursive: true, force: true });
    }
  });

  test("--env validates choices", async () => {
    const result = await run(["--env", "staging", "auth", "whoami"]);
    expect(result.exitCode).toBe(7);
    const envelope = JSON.parse(result.stdout.trim());
    expect(envelope.error.code).toBe("validation");
    expect(envelope.error.blocked_on).toContainEqual(expect.objectContaining({ field: "env" }));
  });

  test("a parse-time nudge records an explicit sandbox environment", async () => {
    const isolated = mkdtempSync(path.join(tmpdir(), "gusto-cli-env-nudge-"));
    try {
      const result = await run(["--env", "sandbox", "frobnicate", "list"], { XDG_CONFIG_HOME: isolated });
      expect(result.exitCode).toBe(2);
      expect(nudgeContext(result.stderr).environment).toBe("sandbox");
    } finally {
      rmSync(isolated, { recursive: true, force: true });
    }
  });

  test.each([
    ["environment variable", ["frobnicate", "list"], { GUSTO_ENVIRONMENT: "sandbox" }],
    ["last repeated flag", ["--env", "production", "--env", "sandbox", "frobnicate", "list"], {}],
    ["trailing global flag", ["frobnicate", "list", "--env", "sandbox"], {}],
  ] as const)("a parse-time nudge honors the %s environment source", async (_source, args, extraEnv) => {
    const isolated = mkdtempSync(path.join(tmpdir(), "gusto-cli-env-precedence-"));
    try {
      const result = await run([...args], { XDG_CONFIG_HOME: isolated, ...extraEnv });
      expect(result.exitCode).toBe(2);
      expect(nudgeContext(result.stderr).environment).toBe("sandbox");
    } finally {
      rmSync(isolated, { recursive: true, force: true });
    }
  });

  test("a parse-time nudge falls back to the persisted environment", async () => {
    const isolated = mkdtempSync(path.join(tmpdir(), "gusto-cli-env-config-nudge-"));
    try {
      const set = await run(["config", "set", "environment", "sandbox"], { XDG_CONFIG_HOME: isolated });
      expect(set.exitCode).toBe(0);
      const result = await run(["frobnicate", "list"], { XDG_CONFIG_HOME: isolated });
      expect(result.exitCode).toBe(2);
      expect(nudgeContext(result.stderr).environment).toBe("sandbox");
    } finally {
      rmSync(isolated, { recursive: true, force: true });
    }
  });
});

describe("auth required commands without a token", () => {
  test("employee list without GUSTO_ACCESS_TOKEN returns no_access_token (exit 3)", async () => {
    const result = await run(["employee", "list"]);
    expect(result.exitCode).toBe(3);
    const envelope = JSON.parse(result.stdout.trim());
    expect(envelope.ok).toBe(false);
    expect(envelope.error.code).toBe("no_access_token");
    expect(result.stderr).not.toContain("gusto feedback");
  });

  test("auth whoami without token returns no_access_token", async () => {
    const result = await run(["auth", "whoami"]);
    expect(result.exitCode).toBe(3);
    const envelope = JSON.parse(result.stdout.trim());
    expect(envelope.error.code).toBe("no_access_token");
  });

  test("employee status <uuid> without a token returns no_access_token (exit 3)", async () => {
    const result = await run(["employee", "status", EMPLOYEE_UUID]);
    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stdout.trim()).error.code).toBe("no_access_token");
  });

  // The six new employee reads dispatch their handlers (reaching the auth check, exit 3) rather than
  // hitting commander's "unknown command" (exit 2) - proof each new subcommand is wired.
  // Every employee command validates its identifier before resolving auth, so these rows need
  // well-formed uuids to reach the auth check at all.
  test.each([
    ["history", ["employee", "history", EMPLOYEE_UUID]],
    ["terminations", ["employee", "terminations", EMPLOYEE_UUID]],
    ["rehire", ["employee", "rehire", EMPLOYEE_UUID]],
    ["addresses", ["employee", "addresses", EMPLOYEE_UUID]],
    ["work-address", ["employee", "work-address", ADDRESS_UUID]],
    ["home-address", ["employee", "home-address", ADDRESS_UUID]],
  ])("employee %s <uuid> without a token returns no_access_token (exit 3)", async (_name, argv) => {
    const result = await run(argv);
    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stdout.trim()).error.code).toBe("no_access_token");
  });

  // Each `mcp` subcommand dispatches its handler (exit 3 at the auth check), not commander's exit 2.
  test.each([
    ["tools list", ["mcp", "tools", "list"]],
    ["tools show", ["mcp", "tools", "show", "get_company"]],
    ["tools refresh", ["mcp", "tools", "refresh"]],
    ["call --confirm", ["mcp", "call", "get_company", "--confirm"]],
  ])("mcp %s without a token returns no_access_token (exit 3)", async (_name, argv) => {
    const result = await run(argv);
    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stdout.trim()).error.code).toBe("no_access_token");
  });

  test("mcp call with no tool list is gated in agent mode", async () => {
    const result = await run(["mcp", "call", "get_company"]);
    expect(result.exitCode).toBe(8);
    expect(JSON.parse(result.stdout.trim()).error.code).toBe("confirmation_required");
    expect(result.stderr).toContain("treating get_company as not read-only");
  });

  test("mcp call --dry-run previews offline with read_only unknown", async () => {
    const result = await run(["mcp", "call", "get_company", "--args", '{"a":1}', "--dry-run"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.trim()).data).toEqual({
      tool: "get_company",
      arguments: { a: 1 },
      read_only: null,
    });
  });

  test("mcp call rejects non-object --args (exit 7)", async () => {
    const result = await run(["mcp", "call", "get_company", "--args", "[1]"]);
    expect(result.exitCode).toBe(7);
    expect(JSON.parse(result.stdout.trim()).error.code).toBe("invalid_args");
  });

  // Exit 7 rather than the exit 3 above: the uuid is rejected before auth is even resolved, which
  // is the point - a value that can't name a record needs no credentials to be turned away.
  test("employee addresses with the all-zeros uuid is rejected as invalid (exit 7)", async () => {
    const result = await run(["employee", "addresses", "00000000-0000-0000-0000-000000000000"]);
    expect(result.exitCode).toBe(7);
    const envelope = JSON.parse(result.stdout.trim());
    expect(envelope.ok).toBe(false);
    expect(envelope.error.code).toBe("validation");
    expect(envelope.error.blocked_on).toEqual([
      { field: "employee_uuid", reason: expect.stringContaining("must be a valid UUID") },
    ]);
    expect(envelope.error.hint).toContain("gusto employee list");
  });

  // The contractor-payment reads validate their identifier (and, for `contractor-payment list`,
  // its required --start-date/--end-date) before resolving auth - same as the employee rows
  // above - so these need well-formed values to reach the auth check at all.
  test.each([
    ["contractor payments <uuid>", ["contractor", "payments", CONTRACTOR_UUID]],
    ["contractor-payment show <uuid>", ["contractor-payment", "show", CONTRACTOR_PAYMENT_UUID]],
    [
      "contractor-payment list",
      ["contractor-payment", "list", "--start-date", "2026-01-01", "--end-date", "2026-12-31"],
    ],
    ["contractor-payment-group show <uuid>", ["contractor-payment-group", "show", CONTRACTOR_PAYMENT_GROUP_UUID]],
    ["contractor-payment-group list", ["contractor-payment-group", "list"]],
  ])("%s without a token returns no_access_token (exit 3)", async (_name, argv) => {
    const result = await run(argv);
    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stdout.trim()).error.code).toBe("no_access_token");
  });

  test("contractor-payment list without --start-date/--end-date is rejected as invalid (exit 7)", async () => {
    const result = await run(["contractor-payment", "list"]);
    expect(result.exitCode).toBe(7);
    const envelope = JSON.parse(result.stdout.trim());
    expect(envelope.ok).toBe(false);
    expect(envelope.error.code).toBe("validation");
  });

  test.each([
    ["contractor payments <uuid>", ["contractor", "payments", "00000000-0000-0000-0000-000000000000"]],
    ["contractor-payment show <uuid>", ["contractor-payment", "show", "00000000-0000-0000-0000-000000000000"]],
    [
      "contractor-payment-group show <uuid>",
      ["contractor-payment-group", "show", "00000000-0000-0000-0000-000000000000"],
    ],
  ])("%s with the all-zeros uuid is rejected as invalid (exit 7)", async (_name, argv) => {
    const result = await run(argv);
    expect(result.exitCode).toBe(7);
    const envelope = JSON.parse(result.stdout.trim());
    expect(envelope.ok).toBe(false);
    expect(envelope.error.code).toBe("validation");
  });

  test("pay-schedule list dispatches its handler instead of erroring", async () => {
    // Without a token the list handler still exits 3 (no_access_token); the win is
    // reaching the handler at all rather than commander's "unknown command" (exit 2).
    const result = await run(["pay-schedule", "list"]);
    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stdout.trim()).error.code).toBe("no_access_token");
  });

  test("pay-schedule assignments dispatches its handler instead of erroring", async () => {
    const result = await run(["pay-schedule", "assignments"]);
    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stdout.trim()).error.code).toBe("no_access_token");
  });

  test("pay-schedule get <uuid> (alias for show) dispatches the show handler instead of erroring", async () => {
    // `get` aliases `show <uuid>`; pass a uuid so we reach the handler rather than the
    // missing-argument validation error (exit 7). Without a token the handler exits 3.
    const result = await run(["pay-schedule", "get", "ps-1"]);
    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stdout.trim()).error.code).toBe("no_access_token");
  });

  test("pay-schedule periods dispatches (new subcommand is registered in the compiled binary)", async () => {
    // A brand-new non-alias subcommand: assert it reaches the auth check (exit 3) rather than
    // commander's unknown-command (exit 2) that would mean it was never wired into the binary.
    const result = await run(["pay-schedule", "periods"]);
    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stdout.trim()).error.code).toBe("no_access_token");
  });

  test("pay-schedule termination-periods dispatches (new subcommand is registered)", async () => {
    const result = await run(["pay-schedule", "termination-periods"]);
    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stdout.trim()).error.code).toBe("no_access_token");
  });

  test("company get (alias for show) dispatches the show handler instead of erroring", async () => {
    // Agents reach for `company get` first; the alias means they hit the show
    // handler (exit 3 no_access_token without a token) rather than commander's
    // "unknown command 'get'" (exit 2) that would stop them.
    const result = await run(["company", "get"]);
    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stdout.trim()).error.code).toBe("no_access_token");
  });

  // The `get` alias is wired onto every read entity's `show`, so an agent's near-universal `get`
  // guess dispatches the show handler (exit 3 without a token) instead of commander's unknown-command
  // (exit 2) that would stop it. company + pay-schedule are covered above; the rest here.
  test.each([
    ["employee", ["employee", "get", EMPLOYEE_UUID]],
    ["contractor", ["contractor", "get", CONTRACTOR_UUID]],
    ["department", ["department", "get", "department-uuid-123"]],
    ["payroll", ["payroll", "get", "payroll-uuid-123"]],
    ["ledger", ["ledger", "get", "payroll-uuid-123"]],
    ["timesheet", ["timesheet", "get", TIME_SHEET_UUID]],
    ["job", ["job", "get", "job-uuid-123"]],
    ["compensation", ["compensation", "get", "comp-uuid-123"]],
  ])("%s get (alias for show) dispatches the show handler instead of erroring", async (_name, argv) => {
    const result = await run(argv);
    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stdout.trim()).error.code).toBe("no_access_token");
  });

  // Each row passes one date flag and omits the rest, so exit 7 (validation reached) proves commander
  // accepted it, not exit 2 (never registered) - which unit tests miss, passing options pre-parsed.
  test.each([
    ["--pay-period-start", ["timesheet", "sync", "--pay-period-start", "2026-06-01"], "start-date"],
    ["--pay-period-end", ["timesheet", "sync", "--pay-period-end", "2026-06-15"], "end-date"],
    ["--start-date", ["timesheet", "sync", "--start-date", "2026-06-01"], "start-date"],
    ["--end-date", ["timesheet", "sync", "--end-date", "2026-06-15"], "end-date"],
  ])("timesheet sync %s is recognized and only the omitted flags block (exit 7)", async (_name, argv, satisfied) => {
    const result = await run(argv);
    expect(result.exitCode).toBe(7);
    const envelope = JSON.parse(result.stdout.trim());
    expect(envelope.ok).toBe(false);
    expect(envelope.error.code).toBe("validation");
    const fields = envelope.error.blocked_on.map((b: { field: string }) => b.field);
    expect(fields).not.toContain(satisfied);
  });

  // Dates omitted on purpose: exit 7 means commander accepted the flag, exit 2 would mean it did not.
  test("timesheet list --company-uuid is registered", async () => {
    const result = await run(["timesheet", "list", "--company-uuid", COMPANY_UUID]);
    expect(result.exitCode).toBe(7);
    const envelope = JSON.parse(result.stdout.trim());
    expect(envelope.error.code).toBe("validation");
    const fields = envelope.error.blocked_on.map((b: { field: string }) => b.field);
    expect(fields).toEqual(["start-date", "end-date"]);
  });

  test("timesheet sync and list use the same date flag names", async () => {
    const [sync, list] = await Promise.all([
      run(["timesheet", "sync", "--help"]),
      run(["timesheet", "list", "--help"]),
    ]);
    for (const help of [sync.stdout, list.stdout]) {
      expect(help).toContain("--start-date <date>");
      expect(help).toContain("--end-date <date>");
      expect(help).not.toContain("--pay-period-start");
      expect(help).not.toContain("--pay-period-end");
    }
    expect(list.stdout).toContain("--company-uuid <uuid>");
  });

  test("department list without a token returns no_access_token (exit 3)", async () => {
    // A brand-new non-alias subcommand: assert it dispatches (reaches the auth check, exit 3) rather
    // than commander's unknown-command (exit 2), proving it is wired into the compiled binary.
    const result = await run(["department", "list"]);
    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stdout.trim()).error.code).toBe("no_access_token");
  });

  // The company forms/signatories/federal-tax reads: assert each dispatches (reaches the auth check,
  // exit 3) rather than commander's unknown-command (exit 2), proving they are wired into the binary.
  test.each([
    ["company forms list", ["company", "forms", "list"]],
    ["company forms show", ["company", "forms", "show", "form-uuid-123"]],
    ["company forms get (alias)", ["company", "forms", "get", "form-uuid-123"]],
    ["company forms pdf", ["company", "forms", "pdf", "form-uuid-123"]],
    ["company signatories", ["company", "signatories"]],
    ["company federal-taxes", ["company", "federal-taxes"]],
  ])("%s without a token returns no_access_token (exit 3)", async (_name, argv) => {
    const result = await run(argv);
    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stdout.trim()).error.code).toBe("no_access_token");
  });

  test("payroll list without a token returns no_access_token (exit 3)", async () => {
    const result = await run(["payroll", "list"]);
    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stdout.trim()).error.code).toBe("no_access_token");
  });

  test("payroll blockers without a token returns no_access_token (exit 3)", async () => {
    const result = await run(["payroll", "blockers"]);
    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stdout.trim()).error.code).toBe("no_access_token");
  });

  test("payroll calculate with a uuid and --confirm but no token returns no_access_token (exit 3)", async () => {
    // calculate is a gated write, so --confirm is needed to get past the agent-mode confirmation
    // gate and reach the auth check this asserts (without it the run blocks with exit 8 first).
    const result = await run(["payroll", "calculate", "payroll-uuid-123", "--confirm"]);
    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stdout.trim()).error.code).toBe("no_access_token");
  });

  test("ledger show without a token returns no_access_token (exit 3)", async () => {
    const result = await run(["ledger", "show", "payroll-uuid-123"]);
    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stdout.trim()).error.code).toBe("no_access_token");
  });

  test("ledger show --no-wait still needs a token (POSTs the report request)", async () => {
    const result = await run(["ledger", "show", "payroll-uuid-123", "--no-wait"]);
    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stdout.trim()).error.code).toBe("no_access_token");
  });

  test("report run without a token returns no_access_token (exit 3)", async () => {
    const result = await run(["report", "run", "--columns", "net_pay"]);
    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stdout.trim()).error.code).toBe("no_access_token");
  });

  test("report get without a token returns no_access_token (exit 3)", async () => {
    const result = await run(["report", "get", "req-uuid-123"]);
    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stdout.trim()).error.code).toBe("no_access_token");
  });

  test("employee jobs <uuid> without a token returns no_access_token (exit 3)", async () => {
    const result = await run(["employee", "jobs", EMPLOYEE_UUID]);
    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stdout.trim()).error.code).toBe("no_access_token");
  });

  test("job compensations <uuid> without a token returns no_access_token (exit 3)", async () => {
    const result = await run(["job", "compensations", "job-123"]);
    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stdout.trim()).error.code).toBe("no_access_token");
  });
});

describe("usage errors are self-correcting envelopes in agent mode", () => {
  test("an unknown subcommand returns a parseable unknown_command envelope (exit 2)", async () => {
    // `payroll frobnicate` has no first-class command; instead of commander's bare stderr line, an
    // agent gets a {ok:false} envelope on stdout listing the valid subcommands and the api-hatch
    // fallback, so it can self-correct rather than dead-end.
    const result = await run(["payroll", "frobnicate"]);
    expect(result.exitCode).toBe(2);
    const env = JSON.parse(result.stdout.trim());
    expect(env.ok).toBe(false);
    expect(env.error.code).toBe("unknown_command");
    expect(env.error.valid_commands).toContain("show");
    expect(env.error.hint).toContain("gusto api request GET");
  });

  test("a typo'd top-level command suggests the nearest match", async () => {
    const isolated = mkdtempSync(path.join(tmpdir(), "gusto-cli-typo-nudge-"));
    try {
      const result = await run(["compant"], { XDG_CONFIG_HOME: isolated });
      expect(result.exitCode).toBe(2);
      const env = JSON.parse(result.stdout.trim());
      expect(env.error.code).toBe("unknown_command");
      expect(env.error.did_you_mean).toBe("company");
      expect(result.stderr).not.toContain("gusto feedback");
    } finally {
      rmSync(isolated, { recursive: true, force: true });
    }
  });

  test("an unknown option is a structured unknown_option envelope pointing at --help, not the hatch", async () => {
    const result = await run(["company", "show", "--nope"]);
    expect(result.exitCode).toBe(2);
    const env = JSON.parse(result.stdout.trim());
    expect(env.error.code).toBe("unknown_option");
    expect(env.error.valid_commands).toBeUndefined();
    expect(env.error.hint).toBe("run `gusto --help` for usage");
    expect(result.stderr).not.toContain("gusto feedback");
  });

  test("a missing required argument returns the documented blocked_on envelope (exit 7)", async () => {
    // CLAUDE.md: missing required args return a blocked_on envelope (exit 7). commander raises these
    // for required positionals (e.g. `contractor show <contractor_uuid>`) before the handler runs, so
    // route them through the same validation shape the handlers use rather than a bare exit-2 line.
    const result = await run(["contractor", "show"]);
    expect(result.exitCode).toBe(7);
    const env = JSON.parse(result.stdout.trim());
    expect(env.error.code).toBe("validation");
    expect(env.error.blocked_on).toEqual([{ field: "contractor_uuid", reason: "required" }]);
  });

  test("an invalid feedback category returns a blocked_on validation envelope (exit 7)", async () => {
    const result = await run(["feedback", "--message", "hi", "--category", "bugg"]);
    expect(result.exitCode).toBe(7);
    const env = JSON.parse(result.stdout.trim());
    expect(env.error.code).toBe("validation");
    expect(env.error.blocked_on).toContainEqual(expect.objectContaining({ field: "category" }));
  });

  test("a command group with no subcommand still prints help (exit 0), not an envelope", async () => {
    const result = await run(["company"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("");
    expect(result.stderr).toContain("Commands:");
  });
});

describe("payroll/ledger validate before auth (exit 7)", () => {
  test("payroll list with a malformed --start-date blocks on start-date", async () => {
    const result = await run(["payroll", "list", "--start-date", "01-01-2026"]);
    expect(result.exitCode).toBe(7);
    const envelope = JSON.parse(result.stdout.trim());
    expect(envelope.error.code).toBe("validation");
    expect(envelope.error.blocked_on).toContainEqual(expect.objectContaining({ field: "start-date" }));
  });

  test("payroll list with an invalid --sort-order blocks on sort-order", async () => {
    const result = await run(["payroll", "list", "--sort-order", "sideways"]);
    expect(result.exitCode).toBe(7);
    const envelope = JSON.parse(result.stdout.trim());
    expect(envelope.error.blocked_on).toContainEqual(expect.objectContaining({ field: "sort-order" }));
  });

  test("payroll calculate without a payroll_uuid blocks on payroll_uuid", async () => {
    const result = await run(["payroll", "calculate"]);
    expect(result.exitCode).toBe(7);
    const envelope = JSON.parse(result.stdout.trim());
    expect(envelope.error.blocked_on).toContainEqual(expect.objectContaining({ field: "payroll_uuid" }));
  });

  test("ledger show with a non-positive --timeout blocks on timeout", async () => {
    const result = await run(["ledger", "show", "payroll-uuid-123", "--timeout", "0"]);
    expect(result.exitCode).toBe(7);
    const envelope = JSON.parse(result.stdout.trim());
    expect(envelope.error.blocked_on).toContainEqual(expect.objectContaining({ field: "timeout" }));
  });

  test("report run with a malformed --to date blocks on to (before auth)", async () => {
    const result = await run(["report", "run", "--columns", "net_pay", "--to", "03-31-2026"]);
    expect(result.exitCode).toBe(7);
    const envelope = JSON.parse(result.stdout.trim());
    expect(envelope.error.code).toBe("validation");
    expect(envelope.error.blocked_on).toContainEqual(expect.objectContaining({ field: "to" }));
  });

  test("report run without --columns blocks on columns (validation/exit 7, not cli_usage)", async () => {
    const result = await run(["report", "run"]);
    expect(result.exitCode).toBe(7);
    const envelope = JSON.parse(result.stdout.trim());
    expect(envelope.error.code).toBe("validation");
    expect(envelope.error.blocked_on).toContainEqual(expect.objectContaining({ field: "columns" }));
  });

  test("report run with an all-empty --columns list blocks on columns (must list at least one)", async () => {
    const result = await run(["report", "run", "--columns", ",,,"]);
    expect(result.exitCode).toBe(7);
    const envelope = JSON.parse(result.stdout.trim());
    expect(envelope.error.code).toBe("validation");
    expect(envelope.error.blocked_on).toContainEqual(
      expect.objectContaining({ field: "columns", reason: "must list at least one column" }),
    );
  });
});

describe("dry-run works without auth", () => {
  test("pay-schedule create --dry-run emits the would-be request even without a token", async () => {
    const result = await run([
      "pay-schedule",
      "create",
      "--frequency",
      "weekly",
      "--first-payday",
      "2026-07-03",
      "--anchor-end-of-pay-period",
      "2026-06-26",
      "--dry-run",
    ]);
    expect(result.exitCode).toBe(0);
    const envelope = JSON.parse(result.stdout.trim());
    expect(envelope.ok).toBe(true);
    expect(envelope.data.method).toBe("POST");
    expect(envelope.data.body.frequency).toBe("Every week");
  });

  test("pay-schedule create maps every frequency alias to its canonical Gusto value", async () => {
    const cases: [string, string][] = [
      ["weekly", "Every week"],
      ["biweekly", "Every other week"],
      ["bi-weekly", "Every other week"],
      ["semi-monthly", "Twice per month"],
      ["semimonthly", "Twice per month"],
      ["monthly", "Monthly"],
    ];
    for (const [alias, canonical] of cases) {
      const result = await run([
        "pay-schedule",
        "create",
        "--frequency",
        alias,
        "--first-payday",
        "2026-07-03",
        "--anchor-end-of-pay-period",
        "2026-06-26",
        // Required by month-based frequencies; ignored by the week-based ones.
        "--day-1",
        "15",
        "--day-2",
        "30",
        "--dry-run",
      ]);
      expect(result.exitCode).toBe(0);
      const body = JSON.parse(result.stdout.trim()).data.body;
      expect(body.frequency).toBe(canonical);
      expect(body.anchor_pay_date).toBe("2026-07-03");
    }
  });

  test("pay-schedule create accepts --anchor-pay-date as an alias for --first-payday", async () => {
    const result = await run([
      "pay-schedule",
      "create",
      "--frequency",
      "weekly",
      "--anchor-pay-date",
      "2026-07-03",
      "--anchor-end-of-pay-period",
      "2026-06-26",
      "--dry-run",
    ]);
    expect(result.exitCode).toBe(0);
    const envelope = JSON.parse(result.stdout.trim());
    expect(envelope.data.body.frequency).toBe("Every week");
    expect(envelope.data.body.anchor_pay_date).toBe("2026-07-03");
  });
});

describe("validation returns structured blocked_on before auth (exit 7)", () => {
  test("pay-schedule create with no args blocks on frequency and first-payday", async () => {
    const result = await run(["pay-schedule", "create"]);
    expect(result.exitCode).toBe(7);
    const envelope = JSON.parse(result.stdout.trim());
    expect(envelope.error.blocked_on).toContainEqual(expect.objectContaining({ field: "frequency" }));
    expect(envelope.error.blocked_on).toContainEqual(expect.objectContaining({ field: "first-payday" }));
  });

  test("pay-schedule create with an unknown frequency blocks on frequency", async () => {
    const result = await run(["pay-schedule", "create", "--frequency", "fortnightly", "--first-payday", "2026-07-03"]);
    expect(result.exitCode).toBe(7);
    const envelope = JSON.parse(result.stdout.trim());
    const freq = envelope.error.blocked_on.find((b: { field: string }) => b.field === "frequency");
    expect(freq.reason).toMatch(/unknown frequency/);
  });

  test("api request with an unsupported method returns unsupported_method", async () => {
    const result = await run(["api", "request", "BLAH", "/v1/me"]);
    expect(result.exitCode).toBe(7);
    expect(JSON.parse(result.stdout.trim()).error.code).toBe("unsupported_method");
  });

  test("pay-schedule periods with a malformed --start-date blocks before auth", async () => {
    // The client-side query validation runs before auth/company resolution, so a bad date is a
    // blocked_on (exit 7) even without a token - it never reaches the API.
    const result = await run(["pay-schedule", "periods", "--start-date", "01/01/2026"]);
    expect(result.exitCode).toBe(7);
    const envelope = JSON.parse(result.stdout.trim());
    expect(envelope.error.blocked_on).toContainEqual(expect.objectContaining({ field: "start-date" }));
  });
});

describe("--example prints canonical payloads without auth or args", () => {
  test("pay-schedule create --example", async () => {
    const result = await run(["pay-schedule", "create", "--example"]);
    expect(result.exitCode).toBe(0);
    const envelope = JSON.parse(result.stdout.trim());
    expect(envelope.data.body.frequency).toBeTruthy();
    expect(envelope.data.body.anchor_pay_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

describe("config commands work without auth", () => {
  let scratchHome: string;

  beforeEach(() => {
    scratchHome = mkdtempSync(path.join(tmpdir(), "gusto-cli-smoke-config-"));
  });

  afterEach(() => {
    rmSync(scratchHome, { recursive: true, force: true });
  });

  test("set + get + list + reset round-trip", async () => {
    const env = { XDG_CONFIG_HOME: scratchHome };

    let result = await run(["config", "set", "environment", "sandbox"], env);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.trim()).data.value).toBe("sandbox");

    result = await run(["config", "get", "environment"], env);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.trim()).data.value).toBe("sandbox");

    result = await run(["config", "list"], env);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.trim()).data.values.environment).toBe("sandbox");

    result = await run(["config", "reset"], env);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.trim()).data.reset).toBe(true);

    result = await run(["config", "get", "environment"], env);
    expect(JSON.parse(result.stdout.trim()).data.value).toBeNull();
  });

  test("config set rejects unknown keys", async () => {
    const result = await run(["config", "set", "nope", "sandbox"], { XDG_CONFIG_HOME: scratchHome });
    expect(result.exitCode).toBe(7);
    expect(JSON.parse(result.stdout.trim()).error.code).toBe("unknown_key");
  });

  test("config set rejects invalid values", async () => {
    const result = await run(["config", "set", "environment", "staging"], { XDG_CONFIG_HOME: scratchHome });
    expect(result.exitCode).toBe(7);
    expect(JSON.parse(result.stdout.trim()).error.code).toBe("invalid_value");
  });

  test("config set format json is normalized to agent on the way to disk", async () => {
    const env = { XDG_CONFIG_HOME: scratchHome };

    const set = await run(["config", "set", "format", "json"], env);
    expect(set.exitCode).toBe(0);
    expect(JSON.parse(set.stdout.trim()).data.value).toBe("agent");

    const get = await run(["config", "get", "format"], env);
    expect(JSON.parse(get.stdout.trim()).data.value).toBe("agent");
  });

  test("config set rejects an invalid format and lists json in the error", async () => {
    const result = await run(["config", "set", "format", "bogus"], { XDG_CONFIG_HOME: scratchHome });
    expect(result.exitCode).toBe(7);
    const envelope = JSON.parse(result.stdout.trim());
    expect(envelope.error.code).toBe("invalid_value");
    expect(envelope.error.message).toContain("json");
  });

  test("auto_update set + get + list round-trip, rejecting invalid values", async () => {
    const env = { XDG_CONFIG_HOME: scratchHome };

    let result = await run(["config", "set", "auto_update", "off"], env);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.trim()).data.value).toBe("off");

    result = await run(["config", "get", "auto_update"], env);
    expect(JSON.parse(result.stdout.trim()).data.value).toBe("off");

    result = await run(["config", "list"], env);
    expect(JSON.parse(result.stdout.trim()).data.values.auto_update).toBe("off");

    result = await run(["config", "set", "auto_update", "sometimes"], env);
    expect(result.exitCode).toBe(7);
    expect(JSON.parse(result.stdout.trim()).error.code).toBe("invalid_value");
  });
});

describe("auto-update background wiring stays invisible on stdout", () => {
  let scratchHome: string;

  beforeEach(() => {
    scratchHome = mkdtempSync(path.join(tmpdir(), "gusto-cli-smoke-autoupdate-"));
  });

  afterEach(() => {
    rmSync(scratchHome, { recursive: true, force: true });
  });

  // The hard requirement: an update pending or not, --agent/--json/piped stdout must be
  // byte-identical. GUSTO_CLI_VERSION stays pinned (the default `run()` env) so no real network
  // call happens - which also means the trigger returns at its pin check before ever reading
  // `last_checked`, so this does *not* exercise the staleness comparison. What it does cover is
  // `swapStagedUpdate`, which reads that same file on every invocation regardless of the pin:
  // a present-but-unusable state entry must leave stdout untouched. Same XDG_CONFIG_HOME for both
  // runs, so `config_path` in the envelope can't itself differ.
  test("stdout is unaffected by a pre-existing stale update-check state", async () => {
    const env = { XDG_CONFIG_HOME: scratchHome };
    const plain = await run(["config", "list"], env);

    mkdirSync(path.join(scratchHome, "gusto"), { recursive: true });
    writeFileSync(path.join(scratchHome, "gusto", "update-state.toml"), 'last_checked = "2020-01-01T00:00:00.000Z"\n');
    const withStaleState = await run(["config", "list"], env);

    expect(withStaleState.exitCode).toBe(plain.exitCode);
    expect(withStaleState.stdout).toBe(plain.stdout);
  });

  // The other half of that requirement, with a real pending update this time: swapStagedUpdate
  // actually installs it (against an isolated GUSTO_INSTALL_DIR, never the shared dist/gusto binary), and
  // stdout still doesn't move. `last_checked` is fresh so maybeSpawnBackgroundCheck's own
  // staleness check - not the version pin - is what keeps this hermetic (no real spawn), while
  // GUSTO_CLI_VERSION is unpinned so the swap itself isn't skipped.
  test("stdout is unaffected by an update that actually gets installed this invocation", async () => {
    // Canonicalized to match the form `resolveTargetPath` reports back - on macOS $TMPDIR lives
    // under a /var -> /private/var symlink, and swapStagedUpdate deliberately refuses to swap a
    // stage recorded under a path that doesn't textually match the freshly resolved target.
    const installDir = realpathSync(mkdtempSync(path.join(tmpdir(), "gusto-cli-smoke-autoupdate-install-")));
    try {
      const installedPath = path.join(installDir, "gusto");
      writeFileSync(installedPath, '#!/bin/sh\necho "0.1.0"\n', { mode: 0o755 });
      const stagedBody = '#!/bin/sh\necho "0.2.0"\n';
      // The background staging name, which is the only one the swap will look at now that it
      // derives the path rather than reading it back out of state. This fixture used to sit at the
      // interactive `.gusto-upgrade`, which worked only because the recorded path was trusted.
      const stagedPath = path.join(installDir, ".gusto-background-upgrade");
      writeFileSync(stagedPath, stagedBody, { mode: 0o755 });
      const checksum = createHash("sha256").update(stagedBody).digest("hex");

      const env = { XDG_CONFIG_HOME: scratchHome, GUSTO_INSTALL_DIR: installDir, GUSTO_CLI_VERSION: "" };
      const plain = await run(["config", "list"], { XDG_CONFIG_HOME: scratchHome });

      mkdirSync(path.join(scratchHome, "gusto"), { recursive: true });
      writeFileSync(
        path.join(scratchHome, "gusto", "update-state.toml"),
        [
          `last_checked = "${new Date().toISOString()}"`,
          `staged_version = "0.2.0"`,
          `staged_checksum = "${checksum}"`,
          `staged_path = "${stagedPath}"`,
          `staged_install_path = "${installedPath}"`,
          `staged_from = "0.1.0"`,
          "",
        ].join("\n"),
      );
      const withPendingUpdate = await run(["config", "list"], env);

      expect(withPendingUpdate.exitCode).toBe(plain.exitCode);
      expect(withPendingUpdate.stdout).toBe(plain.stdout);
      // The swap really happened, against the isolated install dir - not a no-op.
      expect(readFileSync(installedPath, "utf8")).toBe(stagedBody);
      expect(existsSync(stagedPath)).toBe(false);
    } finally {
      rmSync(installDir, { recursive: true, force: true });
    }
  });

  // The internal-child check matches the exact argv shape `defaultSpawnBackgroundCheck` spawns
  // (one real argument, and it's the flag) rather than scanning for the string anywhere in argv.
  // A normal command whose own argument value happens to equal that string must still run - not
  // get swallowed by the background-check short-circuit and exit 0 without ever executing.
  test("a command argument equal to the internal background-update flag still runs the command", async () => {
    const result = await run(["config", "get", "--", "--internal-background-update"], {
      XDG_CONFIG_HOME: scratchHome,
    });

    expect(result.exitCode).toBe(7);
    expect(JSON.parse(result.stdout.trim()).error.code).toBe("unknown_key");
  });

  // The other half of that argv match, and the only part of this feature whose behaviour differs
  // between the compiled binary and `bun test` - the unit tests call `runBackgroundCheck` directly
  // rather than reaching it through argv, so this line is otherwise uncovered. Hermetic under
  // `run()`'s default pin: the child resolves `up_to_date` before any fetch.
  test("the internal background-update flag dispatches to the child and stays silent", async () => {
    const result = await run(["--internal-background-update"], { XDG_CONFIG_HOME: scratchHome });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("");
  });
});

describe("background check is suppressed for upgrade invocations", () => {
  let scratchHome: string;

  beforeEach(() => {
    scratchHome = mkdtempSync(path.join(tmpdir(), "gusto-cli-smoke-autoupdate-upgrade-"));
  });

  afterEach(() => {
    rmSync(scratchHome, { recursive: true, force: true });
  });

  function stateFile(): string {
    return path.join(scratchHome, "gusto", "update-state.toml");
  }

  // GUSTO_CLI_VERSION unpinned (overriding run()'s hermetic default) so the trigger's own pin
  // check isn't what's suppressing it here - only the preAction hook's upgrade check should be.
  // GUSTO_INSTALL_DIR points at a Homebrew-shaped path so upgrade's own resolution fails fast on
  // `managed_install`, before any network call - dry-run's exit code is irrelevant to this test,
  // only whether the background check got claimed/spawned.
  test("gusto upgrade --dry-run does not claim or spawn a background check", async () => {
    const result = await run(["upgrade", "--dry-run"], {
      XDG_CONFIG_HOME: scratchHome,
      GUSTO_CLI_VERSION: "",
      GUSTO_INSTALL_DIR: "/opt/homebrew/bin",
    });

    // Blocked on managed_install, as expected for a Homebrew-shaped install dir - upgrade's own
    // outcome isn't what this test is about, only that it didn't also claim/spawn a check.
    expect(JSON.parse(result.stdout.trim()).error.code).toBe("managed_install");
    expect(existsSync(stateFile())).toBe(false);
  });

  // The other half of the same exclusion, and the half with teeth: the swap replaces the binary
  // before commander parses, so without it `--dry-run` - documented as reporting "without
  // downloading or replacing anything" - installs a pending stage and then reports against this
  // process's compiled-in VERSION, printing `auto-updated: X -> Y` on stderr and
  // `upgrade available: X -> Y` on stdout in one run. One `return` guards both halves, so moving
  // the swap back out of the hook would pass the spawn test above while bringing this back.
  test("gusto upgrade --dry-run leaves a pending stage on disk instead of installing it", async () => {
    const installDir = realpathSync(mkdtempSync(path.join(tmpdir(), "gusto-cli-smoke-dryrun-")));
    try {
      const installedPath = path.join(installDir, "gusto");
      copyFileSync(BIN_PATH, installedPath);
      const stagedBody = '#!/bin/sh\necho "9.9.9"\n';
      const stagedPath = path.join(installDir, ".gusto-background-upgrade");
      writeFileSync(stagedPath, stagedBody, { mode: 0o755 });
      const installedBefore = readFileSync(installedPath);

      mkdirSync(path.join(scratchHome, "gusto"), { recursive: true });
      writeFileSync(
        path.join(scratchHome, "gusto", "update-state.toml"),
        [
          `staged_version = "9.9.9"`,
          `staged_checksum = "${createHash("sha256").update(stagedBody).digest("hex")}"`,
          `staged_path = "${stagedPath}"`,
          `staged_install_path = "${installedPath}"`,
          `staged_from = "${pkg.version}"`,
          "",
        ].join("\n"),
      );

      // Unpinned, so nothing but the upgrade exclusion can stop the swap. The base-URL override
      // keeps the dry-run itself off the network.
      const result = await run(["upgrade", "--dry-run"], {
        XDG_CONFIG_HOME: scratchHome,
        GUSTO_INSTALL_DIR: installDir,
        GUSTO_CLI_VERSION: "",
        GUSTO_CLI_BASE_URL: "http://127.0.0.1:1",
      });

      expect(result.exitCode).toBe(0);
      // Neither replaced nor consumed: the stage is exactly where dry-run found it.
      expect(readFileSync(installedPath)).toEqual(installedBefore);
      expect(readFileSync(stagedPath, "utf8")).toBe(stagedBody);
      expect(result.stderr).not.toContain("auto-updated");
    } finally {
      rmSync(installDir, { recursive: true, force: true });
    }
  });

  // Unpinned so the trigger's pin check doesn't short-circuit before the spawn - but the child it
  // spawns is a real detached process, so it needs somewhere to fail before it reaches the network.
  // GUSTO_INSTALL_DIR does that: `isSelfExecutable` never looks at it, so the parent still claims
  // the window and writes the state file, while the child stops at `managed_install` inside
  // `preflightInstallDir`, which runs before `resolveTargetTag`. Without this the child does a live
  // release lookup against github.com on every `bun run test:all`, and downloads a real binary into
  // `dist/` whenever the latest release differs from package.json's version.
  test("a non-upgrade command still claims and spawns a background check", async () => {
    const result = await run(["config", "get", "environment"], {
      XDG_CONFIG_HOME: scratchHome,
      GUSTO_CLI_VERSION: "",
      GUSTO_INSTALL_DIR: "/opt/homebrew/bin",
    });

    expect(result.exitCode).toBe(0);
    expect(existsSync(stateFile())).toBe(true);
  });
});

describe("skill commands work without auth", () => {
  test("skill list shows bundled skills", async () => {
    const result = await run(["skill", "list"]);
    expect(result.exitCode).toBe(0);
    const envelope = JSON.parse(result.stdout.trim());
    expect(envelope.ok).toBe(true);
    expect(envelope.data.skills).toContainEqual(expect.objectContaining({ name: "cash-forecasting" }));
  });

  test("skill install cash-forecasting installs the bundled skill", async () => {
    const { mkdirSync, existsSync: exists, readFileSync, realpathSync } = await import("node:fs");
    const scratchRaw = mkdtempSync(path.join(tmpdir(), "gusto-cli-smoke-skill-"));
    const scratch = realpathSync(scratchRaw);
    try {
      const target = path.join(scratch, ".claude", "skills");
      mkdirSync(target, { recursive: true });
      const proc = Bun.spawn([BIN_PATH, "skill", "install", "cash-forecasting"], {
        cwd: scratch,
        stdout: "pipe",
        stderr: "pipe",
        env: stripGustoEnv(process.env),
      });
      const stdout = await new Response(proc.stdout).text();
      const exitCode = await proc.exited;
      expect(exitCode).toBe(0);
      const installed = path.join(target, "cash-forecasting", "SKILL.md");
      expect(exists(installed)).toBe(true);
      expect(readFileSync(installed, "utf8")).toContain("user-invocable: true");
      expect(JSON.parse(stdout.trim()).data.installedAt).toBe(installed);
    } finally {
      rmSync(scratchRaw, { recursive: true, force: true });
    }
  });
});

// Every case here pins GUSTO_CLI_VERSION so the release lookup never leaves the machine, and
// GUSTO_INSTALL_DIR so the compiled binary under test is never the thing being replaced.
describe("upgrade works without auth and without touching the network", () => {
  let installDir: string;

  beforeEach(() => {
    installDir = mkdtempSync(path.join(tmpdir(), "gusto-cli-smoke-upgrade-"));
  });

  afterEach(() => {
    rmSync(installDir, { recursive: true, force: true });
  });

  test("already up to date is a success, not an error", async () => {
    // The installed binary has to actually be there and report this version - upgrade reads it from
    // the file at install_path, not from the running process. Copying the binary under test in is
    // the cheapest way to get a target whose --version matches pkg.version.
    copyFileSync(BIN_PATH, path.join(installDir, "gusto"));
    const result = await run(["upgrade"], {
      GUSTO_INSTALL_DIR: installDir,
      GUSTO_CLI_VERSION: `v${pkg.version}`,
    });
    expect(result.exitCode).toBe(0);
    const envelope = JSON.parse(result.stdout.trim());
    expect(envelope.ok).toBe(true);
    expect(envelope.data.status).toBe("up_to_date");
    expect(envelope.data.from).toBe(pkg.version);
  });

  // The pin deliberately matches the running process's version while the install dir is empty, so
  // comparing against the wrong side of the swap reads as up-to-date about a binary that isn't there.
  test("does not claim up-to-date when no binary is installed at the target", async () => {
    const result = await run(["upgrade", "--dry-run"], {
      GUSTO_INSTALL_DIR: installDir,
      GUSTO_CLI_VERSION: `v${pkg.version}`,
    });
    expect(result.exitCode).toBe(0);
    const envelope = JSON.parse(result.stdout.trim());
    expect(envelope.data.status).toBe("available");
    expect(envelope.data.from).toBeNull();
    expect(envelope.data.to).toBe(pkg.version);
  });

  test("a real upgrade in agent mode is blocked until --confirm (exit 8)", async () => {
    const result = await run(["upgrade"], {
      GUSTO_INSTALL_DIR: installDir,
      GUSTO_CLI_VERSION: "v9.9.9",
    });
    expect(result.exitCode).toBe(8);
    const envelope = JSON.parse(result.stdout.trim());
    expect(envelope.ok).toBe(false);
    expect(envelope.error.code).toBe("confirmation_required");
    expect(existsSync(path.join(installDir, "gusto"))).toBe(false);
  });

  test("--dry-run reports an available upgrade without --confirm", async () => {
    const installed = path.join(installDir, "gusto");
    copyFileSync(BIN_PATH, installed);
    const before = statSync(installed).mtimeMs;

    const result = await run(["upgrade", "--dry-run"], {
      GUSTO_INSTALL_DIR: installDir,
      GUSTO_CLI_VERSION: "v9.9.9",
    });
    expect(result.exitCode).toBe(0);
    const envelope = JSON.parse(result.stdout.trim());
    expect(envelope.ok).toBe(true);
    expect(envelope.data).toMatchObject({ status: "available", from: pkg.version, to: "9.9.9" });
    // Preview only: the installed binary is read for its version but never rewritten.
    expect(statSync(installed).mtimeMs).toBe(before);
  });
});

describe("--fields filters success output", () => {
  test("api request --dry-run --fields method,path keeps only those keys", async () => {
    const result = await run([
      "api",
      "request",
      "POST",
      "/v1/things",
      "--data",
      '{"name":"thing"}',
      "--dry-run",
      "--fields",
      "method,path",
    ]);
    expect(result.exitCode).toBe(0);
    const envelope = JSON.parse(result.stdout.trim());
    expect(envelope.ok).toBe(true);
    expect(Object.keys(envelope.data)).toEqual(["method", "path"]);
  });

  test("api request --dry-run does not nudge when --fields names an unknown key", async () => {
    const isolated = mkdtempSync(path.join(tmpdir(), "gusto-cli-dry-run-nudge-"));
    try {
      const result = await run(
        ["api", "request", "POST", "/v1/things", "--data", "{}", "--dry-run", "--fields", "nope"],
        { XDG_CONFIG_HOME: isolated },
      );
      expect(result.exitCode).toBe(2);
      expect(JSON.parse(result.stdout.trim()).error.code).toBe("unknown_fields");
      expect(result.stderr).not.toContain("gusto feedback");
    } finally {
      rmSync(isolated, { recursive: true, force: true });
    }
  });

  test("pay-schedule create --fields (no value) rejects discovery on a write command, exit 2", async () => {
    // Bare `--fields` (discovery) is gated to read commands; it must not run a mutating handler
    // just to introspect output. `--example` doesn't change that — `pay-schedule create` is a
    // write command either way, so discovery is rejected before the handler runs.
    const result = await run(["pay-schedule", "create", "--example", "--fields"]);
    expect(result.exitCode).toBe(2);
    const envelope = JSON.parse(result.stdout.trim());
    expect(envelope.ok).toBe(false);
    expect(envelope.error.code).toBe("fields_discovery_unsupported");
  });

  test("skill list --fields (no value) lists available fields on stderr, exit 1 (read-command discovery)", async () => {
    // Exercises the runReadCommand discovery path end-to-end through the compiled binary on a
    // read command that needs no auth or network — bare `--fields` lists fields and exits 1.
    const result = await run(["skill", "list", "--fields"]);
    expect(result.exitCode).toBe(1);
    expect(result.stdout.trim()).toBe("");
    expect(result.stderr).toContain("skills");
  });
});

describe("api request", () => {
  test("--dry-run prints the would-be request without needing a token", async () => {
    const result = await run(["api", "request", "POST", "/v1/things", "--data", '{"name":"thing"}', "--dry-run"]);
    expect(result.exitCode).toBe(0);
    const envelope = JSON.parse(result.stdout.trim());
    expect(envelope.data).toEqual({ method: "POST", path: "/v1/things", body: { name: "thing" } });
  });

  test("invalid JSON in --data is rejected with validation exit code", async () => {
    const result = await run(["api", "request", "POST", "/v1/things", "--data", "{not json", "--dry-run"]);
    expect(result.exitCode).toBe(7);
    expect(JSON.parse(result.stdout.trim()).error.code).toBe("invalid_json");
  });

  test.each([
    [
      "timesheet sync",
      [
        "timesheet",
        "sync",
        "--pay-schedule-uuid",
        PAY_SCHEDULE_UUID,
        "--start-date",
        "2026-06-01",
        "--end-date",
        "2026-06-15",
      ],
    ],
    ["payroll calculate", ["payroll", "calculate", PAYROLL_UUID, "--confirm"]],
  ])("%s --dry-run reports a malformed GUSTO_COMPANY_UUID rather than previewing", async (_name, argv) => {
    const result = await run([...argv, "--dry-run"], { GUSTO_ACCESS_TOKEN: "tok", GUSTO_COMPANY_UUID: "co-1" });
    expect(result.exitCode).toBe(7);
    const envelope = JSON.parse(result.stdout.trim());
    expect(envelope.ok).toBe(false);
    expect(envelope.error.code).toBe("invalid_company_uuid");
  });

  test.each([
    ["with a token", { GUSTO_ACCESS_TOKEN: "tok", GUSTO_COMPANY_UUID: "co-1" }],
    ["without one", { GUSTO_COMPANY_UUID: "co-1" }],
  ])("--dry-run %s reports a malformed GUSTO_COMPANY_UUID instead of echoing the placeholder", async (_case, env) => {
    const result = await run(["api", "request", "GET", "/v1/companies/{company_uuid}/employees", "--dry-run"], env);
    expect(result.exitCode).toBe(7);
    const envelope = JSON.parse(result.stdout.trim());
    expect(envelope.ok).toBe(false);
    expect(envelope.error.code).toBe("invalid_company_uuid");
    expect(envelope.error.message).toContain("GUSTO_COMPANY_UUID");
  });

  test("--dry-run substitutes {company_uuid} from GUSTO_COMPANY_UUID into the path", async () => {
    const result = await run(["api", "request", "GET", "/v1/companies/{company_uuid}/employees", "--dry-run"], {
      GUSTO_ACCESS_TOKEN: "tok",
      GUSTO_COMPANY_UUID: COMPANY_UUID,
    });
    expect(result.exitCode).toBe(0);
    const envelope = JSON.parse(result.stdout.trim());
    expect(envelope.data.path).toBe(`/v1/companies/${COMPANY_UUID}/employees`);
    expect(envelope.data.note).toBeUndefined();
  });

  test("--dry-run with {company_uuid} but no company keeps the placeholder and notes it", async () => {
    const result = await run(["api", "request", "GET", "/v1/companies/{company_uuid}/employees", "--dry-run"]);
    expect(result.exitCode).toBe(0);
    const envelope = JSON.parse(result.stdout.trim());
    expect(envelope.data.path).toBe("/v1/companies/{company_uuid}/employees");
    expect(envelope.data.note).toBeTruthy();
  });

  test("--company-uuid on a path with no placeholder warns on stderr but still succeeds", async () => {
    const result = await run(["api", "request", "GET", "/v1/me", "--company-uuid", "co-1", "--dry-run"]);
    expect(result.exitCode).toBe(0);
    // stdout stays a clean JSON envelope; the warning goes to stderr.
    expect(JSON.parse(result.stdout.trim()).data.path).toBe("/v1/me");
    expect(result.stderr).toMatch(/--company-uuid/);
    expect(result.stderr).toContain("{company_uuid}");
  });

  test("--auto-version on a non-PUT/PATCH method is a validation error", async () => {
    const result = await run(["api", "request", "GET", "/v1/things", "--auto-version", "--dry-run"]);
    expect(result.exitCode).toBe(7);
    expect(JSON.parse(result.stdout.trim()).error.code).toBe("auto_version_unsupported");
  });

  test("--dry-run --auto-version notes the version is resolved at send time", async () => {
    const result = await run([
      "api",
      "request",
      "PUT",
      "/v1/things/1",
      "--data",
      '{"x":1}',
      "--auto-version",
      "--dry-run",
    ]);
    expect(result.exitCode).toBe(0);
    const envelope = JSON.parse(result.stdout.trim());
    expect(envelope.data.body).toEqual({ x: 1 });
    expect(envelope.data.note).toMatch(/version.*send time/i);
  });
});

// The inline `--token <value>` flag was dropped (it leaks secrets into
// ps/shell history/audit logs). Tokens now come from a stored session, the
// GUSTO_ACCESS_TOKEN env var, or `--token-stdin`.
describe("token-stdin authentication", () => {
  test("the removed --token <value> flag is rejected as an unknown option (exit 2)", async () => {
    const result = await run(["employee", "list", "--token", "abc"]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("unknown option");
  });

  test("help advertises --token-stdin and no longer mentions --token <token>", async () => {
    const result = await run(["employee", "list", "--help"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("--token-stdin");
    expect(result.stdout).not.toContain("--token <");
  });

  test("a token piped to --token-stdin resolves auth (no session/env present)", async () => {
    // No stored session (isolated config) and no GUSTO_ACCESS_TOKEN, so a piped token
    // is the only possible source. A dry-run create interpolates the real company path
    // (and drops the "not required" note) only when auth actually resolved - so this
    // proves the piped token was used, with no network call.
    const result = await run(
      [
        "pay-schedule",
        "create",
        "--frequency",
        "weekly",
        "--first-payday",
        "2026-07-03",
        "--anchor-end-of-pay-period",
        "2026-06-26",
        "--token-stdin",
        "--dry-run",
      ],
      { GUSTO_COMPANY_UUID: COMPANY_UUID },
      "piped-secret-token\n",
    );
    expect(result.exitCode).toBe(0);
    const envelope = JSON.parse(result.stdout.trim());
    expect(envelope.ok).toBe(true);
    expect(envelope.data.path).toBe(`/v1/companies/${COMPANY_UUID}/pay_schedules`);
    expect(envelope.data.note).toBeUndefined();
  });

  test("a piped token is still there when a command resolves auth a second time", async () => {
    const requests: { method: string; path: string; auth: string | null }[] = [];
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        requests.push({ method: req.method, path: new URL(req.url).pathname, auth: req.headers.get("authorization") });
        if (req.method === "PUT") return Response.json({ uuid: PAYROLL_UUID });
        return Response.json([{ active: true }]);
      },
    });
    const work = mkdtempSync(path.join(tmpdir(), "gusto-cli-smoke-stdin-"));
    const csv = path.join(work, "in.csv");
    writeFileSync(csv, `employee_uuid,job_uuid,regular_hours\n${EMPLOYEE_UUID},${JOB_UUID},8\n`);
    try {
      const result = await run(
        ["payroll", "update", PAYROLL_UUID, "--input", csv, "--token-stdin", "--confirm"],
        {
          GUSTO_COMPANY_UUID: COMPANY_UUID,
          GUSTO_API_BASE_URL: `http://localhost:${server.port}`,
          GUSTO_ALLOW_HTTP: "1",
        },
        "piped-secret-token\n",
      );
      const envelope = JSON.parse(result.stdout.trim());
      expect(envelope.data.uuid).toBe(PAYROLL_UUID);
      expect(result.exitCode).toBe(0);
      const auth = "Bearer piped-secret-token";
      expect(requests).toEqual([
        { method: "GET", path: `/v1/employees/${EMPLOYEE_UUID}/work_addresses`, auth },
        { method: "PUT", path: `/v1/companies/${COMPANY_UUID}/payrolls/${PAYROLL_UUID}`, auth },
      ]);
    } finally {
      server.stop(true);
      rmSync(work, { recursive: true, force: true });
    }
  });

  test("without --token-stdin (and no session/env) the same dry-run reports token not required", async () => {
    // Mirror of the above with no token source: auth fails, so the dry-run falls back to
    // the placeholder path and the explanatory note - confirming stdin wasn't read.
    const result = await run(
      [
        "pay-schedule",
        "create",
        "--frequency",
        "weekly",
        "--first-payday",
        "2026-07-03",
        "--anchor-end-of-pay-period",
        "2026-06-26",
        "--dry-run",
      ],
      { GUSTO_COMPANY_UUID: COMPANY_UUID },
    );
    expect(result.exitCode).toBe(0);
    const envelope = JSON.parse(result.stdout.trim());
    expect(envelope.data.path).toBe("/v1/companies/{company_uuid}/pay_schedules");
    expect(envelope.data.note).toContain("token/company not required");
  });
});

describe("the pulled employee/contractor write surface is gone", () => {
  // These were dropped from the production surface; commander should reject them
  // outright (exit 2) rather than reach a handler.
  for (const args of [
    ["employee", "add", "personal-details"],
    ["employee", "manage", "emp-123"],
    ["employee", "delete", "emp-123"],
    ["employee", "job", "delete", "job-123"],
    ["contractor", "add", "--type", "individual"],
  ]) {
    test(`\`${args.join(" ")}\` is an unknown command (exit 2)`, async () => {
      const result = await run(args);
      expect(result.exitCode).toBe(2);
    });
  }

  test("employee/contractor reads still work (list returns no_access_token, not unknown command)", async () => {
    for (const cmd of [
      ["employee", "list"],
      ["contractor", "list"],
    ]) {
      const result = await run(cmd);
      expect(result.exitCode).toBe(3);
      expect(JSON.parse(result.stdout.trim()).error.code).toBe("no_access_token");
    }
  });
});

// An unusable production slot next to a working sandbox slot - a state a machine can rest in for
// weeks, since nothing about a failure in one environment hints at the session in the other.
// Driven through the compiled binary with its own isolated XDG_CONFIG_HOME - the shared
// ISOLATED_CONFIG above must stay session-free, since most tests here assert no_access_token.
//
// Both slots are expired *without* a refresh token by default, so every assertion below is
// reachable with zero network calls: nothing has a refresh to attempt or a token worth spending. The
// hint tests move one slot's expiry into the future - which only ever changes the *other* slot's
// error, so still no request goes out.
describe("per-environment credential slots", () => {
  let configHome: string;

  // Year 2100, i.e. unexpired for the life of this test.
  const UNEXPIRED = 4_102_444_800_000;

  const writeCredentials = (expiry: { production?: number; sandbox?: number } = {}): void => {
    mkdirSync(path.join(configHome, "gusto"), { recursive: true });
    writeFileSync(
      path.join(configHome, "gusto", "credentials.toml"),
      [
        "[production]",
        'accessToken = "prod-tok"',
        `expiresAt = ${expiry.production ?? 1000}`,
        "",
        "[sandbox]",
        'accessToken = "sandbox-tok"',
        `expiresAt = ${expiry.sandbox ?? 1000}`,
        "",
      ].join("\n"),
    );
  };

  const whoami = async (
    args: string[] = [],
    env: Record<string, string> = {},
  ): Promise<Record<string, string | undefined>> => {
    const result = await run(["auth", "whoami", "--json", ...args], { XDG_CONFIG_HOME: configHome, ...env });
    expect(result.exitCode).toBe(3);
    return JSON.parse(result.stdout.trim()).error;
  };

  beforeEach(() => {
    configHome = mkdtempSync(path.join(tmpdir(), "gusto-cli-envslot-"));
    writeCredentials();
  });

  afterEach(() => rmSync(configHome, { recursive: true, force: true }));

  test("an expired session is session_expired and names production", async () => {
    const error = await whoami();
    expect(error.code).toBe("session_expired");
    expect(error.environment).toBe("production");
    expect(error.message).toContain("credentials.toml");
    // Sandbox is expired too, so there is nothing to point at - a hint here would send the caller
    // from one wall to the next.
    expect(error.hint).toBeUndefined();
  });

  test("an expired production session points at a sandbox slot that would work", async () => {
    writeCredentials({ sandbox: UNEXPIRED });
    const error = await whoami();
    expect(error.code).toBe("session_expired");
    expect(error.hint).toContain("--env sandbox");
  });

  test("--env sandbox reads the other slot and says so", async () => {
    writeCredentials({ production: UNEXPIRED });
    const error = await whoami(["--env", "sandbox"]);
    expect(error.environment).toBe("sandbox");
    expect(error.hint).toContain("--env production");
  });

  test("`config set environment` changes which slot a bare command reads", async () => {
    // The recovery the cross-environment hint recommends, so it has to actually work.
    const set = await run(["config", "set", "environment", "sandbox"], { XDG_CONFIG_HOME: configHome });
    expect(set.exitCode).toBe(0);
    expect((await whoami()).environment).toBe("sandbox");
  });

  test("GUSTO_ENVIRONMENT outranks the config file, and --env outranks both", async () => {
    await run(["config", "set", "environment", "sandbox"], { XDG_CONFIG_HOME: configHome });
    expect((await whoami([], { GUSTO_ENVIRONMENT: "production" })).environment).toBe("production");
    expect((await whoami(["--env", "sandbox"], { GUSTO_ENVIRONMENT: "production" })).environment).toBe("sandbox");
  });

  test("a corrupt config warns on stderr and falls back, leaving stdout a clean envelope", async () => {
    // The warning has to reach a human without corrupting the one stream an agent parses, and the run
    // has to continue: aborting here would also block `config reset`, the command that fixes it.
    // `environment = "sandbox"` would have redirected the run had the file parsed, so the fallback to
    // production is what proves the whole config was dropped rather than partially applied.
    writeFileSync(path.join(configHome, "gusto", "config.toml"), 'environment = "sandbox"\n[[[broken\n');
    const result = await run(["auth", "whoami", "--json"], { XDG_CONFIG_HOME: configHome });
    expect(result.exitCode).toBe(3);
    expect(result.stderr).toContain("warning: ignoring user config");
    expect(JSON.parse(result.stdout.trim()).error.environment).toBe("production");
  });

  test("auth login --help documents the built-in production default when no environment is configured", async () => {
    const result = await run(["auth", "login", "--help"], { XDG_CONFIG_HOME: configHome });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("--env <sandbox|production>");
    expect(result.stdout).toContain("Defaults to production when no override is set");
    expect(result.stdout).toContain("stored per environment");
  });

  test.each(["sandbox", "production"] as const)(
    "auth login --help reports the configured %s default",
    async (environment) => {
      const set = await run(["config", "set", "environment", environment], { XDG_CONFIG_HOME: configHome });
      expect(set.exitCode).toBe(0);

      const result = await run(["auth", "login", "--help"], { XDG_CONFIG_HOME: configHome });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(`Your configured default is ${environment}`);
      expect(result.stdout).toContain("--env and GUSTO_ENVIRONMENT override it");
    },
  );
});

// The whole feature, end to end, with real compiled binaries and real processes: a real download
// verified against a real `SHA256SUMS`, and a real swap installing a real staged file. Everything
// else stubs `fetch`, `spawn` or `versionOf` somewhere, so this is the only place either half
// runs as production.
//
// The download half goes through `gusto upgrade`, the command `GUSTO_CLI_BASE_URL` is *for*: the
// background child refuses an origin override now (the second test pins that), so it can no
// longer be pointed at a fixture server. `stageUpdate`'s own staging - the background name, the
// `keep: true` contract - stays covered in lib/auto-update.test.ts with an injected `fetchImpl`.
//
// What the swap half pins, measured rather than assumed: the staging-name split and the swap
// notice. Not SKIP_AUTO_UPDATE_ENV - no stage exists when the exec-check runs, so the nested run
// exits at its first check; that guard is pinned in upgrade.test.ts.
describe("auto-update end to end against a served release", () => {
  let work: string;
  let installDir: string;
  let configHome: string;
  let installed: string;
  let server: ReturnType<typeof Bun.serve> | undefined;
  /** Requests the fixture actually served, so "refused before the network" is measured rather
   * than inferred from an empty install dir. */
  let served = 0;

  beforeEach(() => {
    served = 0;
    work = realpathSync(mkdtempSync(path.join(tmpdir(), "gusto-cli-smoke-e2e-")));
    installDir = path.join(work, "install");
    configHome = path.join(work, "config");
    mkdirSync(installDir, { recursive: true });
    mkdirSync(path.join(configHome, "gusto"), { recursive: true });
    installed = path.join(installDir, "gusto");
    copyFileSync(BIN_PATH, installed);
  });

  afterEach(() => {
    server?.stop(true);
    server = undefined;
    rmSync(work, { recursive: true, force: true });
  });

  function serveRelease(): string {
    // The real binary as the release asset, checksummed for real. Same version as the one
    // "installed", which is what keeps this hermetic - the point here is the mechanics, and the
    // version transition itself is covered by the unit tests around `staged_from`.
    const bytes = readFileSync(BIN_PATH);
    const sum = createHash("sha256").update(bytes).digest("hex");
    const asset = `gusto-${process.platform}-${process.arch === "arm64" ? "arm64" : "x64"}`;
    server = Bun.serve({
      port: 0,
      fetch(req) {
        served += 1;
        const name = new URL(req.url).pathname.replace(/^\//, "");
        if (name === "SHA256SUMS") return new Response(`${sum}  ${asset}\n`);
        if (name === asset) return new Response(bytes);
        return new Response("not found", { status: 404 });
      },
    });
    return `http://localhost:${server.port}`;
  }

  async function invoke(args: string[], extra: Record<string, string> = {}): Promise<Run> {
    return spawnCapture([installed, ...args], {
      ...stripGustoEnv(process.env),
      XDG_CONFIG_HOME: configHome,
      GUSTO_INSTALL_DIR: installDir,
      ...extra,
    });
  }

  const statePath = (): string => path.join(configHome, "gusto", "update-state.toml");

  test("gusto upgrade downloads a served release, verifies it, and installs it", async () => {
    const base = serveRelease();

    // The real download, the real `SHA256SUMS` fetch, the real checksum and the real exec-check,
    // all through a compiled binary against a real server. `--confirm` because agent mode gates
    // replacing the binary like any other write. Unpinned, so with the base URL set
    // `resolveTargetTag` returns no tag and the install is unconditional - the point of the override.
    const result = await invoke(["upgrade", "--confirm"], { GUSTO_CLI_BASE_URL: base });

    expect(result.exitCode).toBe(0);
    const envelope = JSON.parse(result.stdout.trim());
    expect(envelope.ok).toBe(true);
    expect(envelope.data).toMatchObject({ status: "upgraded", to: pkg.version, checksum: "verified" });
    expect(served).toBeGreaterThan(0);
    // The served bytes, not assumed ones - and the interactive staging name is clear again.
    expect(readFileSync(installed).equals(readFileSync(BIN_PATH))).toBe(true);
    expect(existsSync(path.join(installDir, ".gusto-upgrade"))).toBe(false);
  }, 120_000);

  // Why the download above no longer goes through the background child.
  // `--internal-background-update` is dispatched before commander runs at all, so it never reaches
  // the confirmation gate `upgrade` goes through - yet it leaves a stage a later invocation installs
  // unprompted. A caller-named origin serves the asset *and* the `SHA256SUMS` it is checked against,
  // so the checksum says nothing about where the bytes came from. The child has to refuse the
  // override outright: before the network, with no state entry and no file left behind.
  test("the background child refuses a custom download origin and stages nothing", async () => {
    const base = serveRelease();

    const child = await invoke(["--internal-background-update"], { GUSTO_CLI_BASE_URL: base });

    expect(child.exitCode).toBe(0);
    expect(child.stdout).toBe("");
    expect(served).toBe(0);
    expect(existsSync(statePath())).toBe(false);
    expect(existsSync(path.join(installDir, ".gusto-background-upgrade"))).toBe(false);
  }, 120_000);

  test("an ordinary command installs a pending stage, announces it once, and then goes quiet", async () => {
    // Built here rather than downloaded, now that the child won't take a fixture origin: real bytes
    // at the real background staging name with a real checksum, which is all the swap reads. A
    // working binary, because the next invocation runs whatever landed. `staged_from` is this
    // build's version, so the freshness check sees a stage matching what is installed.
    const stagedBody = readFileSync(BIN_PATH);
    const stagedPath = path.join(installDir, ".gusto-background-upgrade");
    writeFileSync(stagedPath, stagedBody, { mode: 0o755 });
    writeFileSync(
      statePath(),
      [
        `staged_version = "9.9.9"`,
        `staged_checksum = "${createHash("sha256").update(stagedBody).digest("hex")}"`,
        `staged_path = "${stagedPath}"`,
        `staged_install_path = "${installed}"`,
        `staged_from = "${pkg.version}"`,
        "",
      ].join("\n"),
    );

    // Unpinned, since a pin suppresses the swap outright - but with a base URL set, because
    // unpinning re-arms the background *trigger*: nothing is pending once the swap is done and
    // nothing has written `last_checked`, so every gate would pass and a real detached child would
    // go at live github. `maybeSpawnBackgroundCheck` bails on an origin override and
    // `swapStagedUpdate` never reads one, so this weakens nothing measured here. Unroutable rather
    // than the fixture, since nothing should be fetched either way.
    const offline = { GUSTO_CLI_VERSION: "", GUSTO_CLI_BASE_URL: "http://127.0.0.1:1" };
    const swap = await invoke(["config", "list", "--human"], offline);
    expect(swap.exitCode).toBe(0);
    expect(swap.stderr).toContain(`auto-updated: ${pkg.version} -> 9.9.9`);
    // stdout carries the command's own output and nothing else - the contract agents rely on.
    expect(swap.stdout).not.toContain("auto-updated");
    expect(readFileSync(statePath(), "utf8")).not.toContain("staged_version");
    expect(existsSync(stagedPath)).toBe(false);
    // The bytes really moved: the stage was a copy of this build, so the target still runs.
    expect(readFileSync(installed).equals(stagedBody)).toBe(true);

    // Nothing pending now, so an identical command says nothing at all.
    const again = await invoke(["config", "list", "--human"], offline);
    expect(again.stderr).not.toContain("auto-updated");
  }, 120_000);

  // The consumer side of `GUSTO_INTERNAL_SKIP_AUTO_UPDATE`: that `index.ts` honours it, not just
  // that `defaultVersionOf` sets it. The exec-check runs the downloaded binary for real, so a
  // nested run would act on the same `update-state.toml` the outer call is working through.
  //
  // The swap half only: the pending stage set up below is also what makes
  // `maybeSpawnBackgroundCheck` return early, so the trigger stays quiet here with or without the
  // guard, and this pins nothing about it.
  test("an invocation with the skip variable set touches neither the binary nor the state", async () => {
    serveRelease();
    const before = readFileSync(installed);
    await Bun.write(statePath(), `staged_version = "9.9.9"\nstaged_path = "/nonexistent"\n`);
    const stateBefore = readFileSync(statePath(), "utf8");

    const run = await invoke(["config", "list", "--human"], {
      GUSTO_CLI_VERSION: "",
      GUSTO_INTERNAL_SKIP_AUTO_UPDATE: "1",
    });

    expect(run.exitCode).toBe(0);
    // No swap attempted: one would fail to open `/nonexistent`, discard the stage and rewrite this
    // file, so an untouched byte-for-byte copy is what says the guard held.
    expect(readFileSync(statePath(), "utf8")).toBe(stateBefore);
    expect(readFileSync(installed).equals(before)).toBe(true);
  }, 120_000);
});
