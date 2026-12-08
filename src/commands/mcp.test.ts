import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ExitCode } from "../lib/exit-codes.ts";
import type { callMcpTool, listMcpTools } from "../lib/mcp.ts";
import { normalizeTools, readToolsCache, writeToolsCache } from "../lib/mcp-tools-cache.ts";
import type { CommandContext } from "../lib/runner.ts";
import { TEST_CONTEXT as agentCtx, captureSinks, okData as data } from "../lib/test-support.ts";
import {
  type McpDeps,
  mcpCallHandler,
  summaryOf,
  mcpToolsListHandler,
  mcpToolsRefreshHandler,
  mcpToolsShowHandler,
} from "./mcp.ts";

let dir: string;
let paths: { dir: string; file: string };

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "gusto-mcp-cmd-"));
  paths = { dir, file: path.join(dir, "config.toml") };
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const humanCtx: CommandContext = {
  ...agentCtx,
  globals: { ...agentCtx.globals, agent: false, human: true },
};

const serverTools = [
  { name: "list_employees", description: "List employees", annotations: { readOnlyHint: true } },
  { name: "update_compensation", description: "Update pay", inputSchema: { type: "object" } },
  { name: "get_company", description: "Get company", annotations: { readOnlyHint: true } },
];

function fakes(tools: unknown[] = serverTools) {
  const state = { lists: 0, calls: [] as { name: string; args: Record<string, unknown> }[] };
  const list = (async () => {
    state.lists += 1;
    return { ok: true, data: normalizeTools(tools) };
  }) as typeof listMcpTools;
  const call = (async (_g, _o, name: string, args: Record<string, unknown>) => {
    state.calls.push({ name, args });
    return { ok: true, data: { called: name } };
  }) as typeof callMcpTool;
  const deps: McpDeps = { paths, list, call };
  return { state, deps };
}

function failingList(code: string, exitCode: (typeof ExitCode)[keyof typeof ExitCode] = ExitCode.Network) {
  return (async () => ({ ok: false, exitCode, error: { code, message: `${code} happened` } })) as typeof listMcpTools;
}

const quietCtx = (): CommandContext => ({ ...agentCtx, sinks: captureSinks().sinks });

describe("mcp tools list", () => {
  test("fetches on first use, caches, and serves the second call from the cache", async () => {
    const { state, deps } = fakes();
    const first = data(await mcpToolsListHandler({}, deps)(agentCtx));
    expect(first.count).toBe(3);
    expect(first.environment).toBe("sandbox");
    await mcpToolsListHandler({}, deps)(agentCtx);
    expect(state.lists).toBe(1);
  });

  test("sorts by name and marks only server-declared read-only tools", async () => {
    const { deps } = fakes();
    const d = data(await mcpToolsListHandler({}, deps)(agentCtx)) as {
      tools: { name: string; read_only: boolean }[];
    };
    expect(d.tools.map((t) => t.name)).toEqual(["get_company", "list_employees", "update_compensation"]);
    expect(d.tools.map((t) => t.read_only)).toEqual([true, true, false]);
  });

  test("--refresh asks the server again", async () => {
    const { state, deps } = fakes();
    await mcpToolsListHandler({}, deps)(agentCtx);
    await mcpToolsListHandler({ refresh: true }, deps)(agentCtx);
    expect(state.lists).toBe(2);
  });

  test("a cache older than a day is refreshed", async () => {
    const { state, deps } = fakes();
    await mcpToolsListHandler({}, { ...deps, now: () => new Date("2026-01-01T00:00:00Z") })(agentCtx);
    await mcpToolsListHandler({}, { ...deps, now: () => new Date("2026-01-03T00:00:00Z") })(agentCtx);
    expect(state.lists).toBe(2);
  });

  test("falls back to a stale cache when the refresh fails", async () => {
    const { deps } = fakes();
    await mcpToolsListHandler({}, { ...deps, now: () => new Date("2026-01-01T00:00:00Z") })(agentCtx);
    const failing: McpDeps = {
      ...deps,
      now: () => new Date("2026-01-03T00:00:00Z"),
      list: (async () => ({
        ok: false,
        exitCode: ExitCode.Network,
        error: { code: "network_error", message: "offline" },
      })) as typeof listMcpTools,
    };
    const result = await mcpToolsListHandler({}, failing)(agentCtx);
    expect(result.ok).toBe(true);
  });

  test("surfaces the failure when there is no cache to fall back on", async () => {
    const failing: McpDeps = {
      paths,
      list: (async () => ({
        ok: false,
        exitCode: ExitCode.Auth,
        error: { code: "no_access_token", message: "sign in" },
      })) as typeof listMcpTools,
    };
    const result = await mcpToolsListHandler({}, failing)(agentCtx);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.code).toBe("no_access_token");
  });
});

describe("mcp tools list - degraded paths", () => {
  test("a stale fallback says so on stderr", async () => {
    const { deps } = fakes();
    await writeToolsCache("sandbox", serverTools, paths, new Date("2026-01-01T00:00:00Z"));
    const { sinks, stderr } = captureSinks();
    const failing: McpDeps = {
      ...deps,
      now: () => new Date("2026-01-03T00:00:00Z"),
      list: failingList("network_error"),
    };
    const result = await mcpToolsListHandler({}, failing)({ ...agentCtx, sinks });
    expect(result.ok).toBe(true);
    expect(stderr.buffer).toContain("couldn't refresh the MCP tool list");
    expect(stderr.buffer).toContain("2026-01-01T00:00:00.000Z");
  });

  test("an unwritable cache still returns the fresh list and warns", async () => {
    const { deps } = fakes();
    const blocker = path.join(dir, "not-a-dir");
    await writeFile(blocker, "x");
    const { sinks, stderr } = captureSinks();
    const result = await mcpToolsListHandler(
      {},
      { ...deps, paths: { dir: blocker, file: path.join(blocker, "c") } },
    )({
      ...agentCtx,
      sinks,
    });
    expect(data(result).count).toBe(3);
    expect(stderr.buffer).toContain("couldn't save the MCP tool list");
  });
});

describe("mcp tools show", () => {
  test("returns the input schema and annotations", async () => {
    const { deps } = fakes();
    const d = data(await mcpToolsShowHandler("update_compensation", {}, deps)(agentCtx));
    expect(d.input_schema).toEqual({ type: "object" });
    expect(d.output_schema).toBeNull();
    expect(d.read_only).toBe(false);
  });

  test("an unlisted tool points at refresh and feedback", async () => {
    const { deps } = fakes();
    const result = await mcpToolsShowHandler("nope", {}, deps)(agentCtx);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.code).toBe("mcp_tool_not_listed");
    expect(result.error.message).toContain("gusto mcp tools refresh");
  });
});

describe("mcp tools refresh", () => {
  test("always asks the server and writes the cache", async () => {
    const { state, deps } = fakes();
    await mcpToolsRefreshHandler({}, deps)(agentCtx);
    await mcpToolsRefreshHandler({}, deps)(agentCtx);
    expect(state.lists).toBe(2);
    expect((await readToolsCache("sandbox", paths))?.tools).toHaveLength(3);
  });

  test("surfaces a failure even when a cache exists", async () => {
    const { deps } = fakes();
    await writeToolsCache("sandbox", serverTools, paths);
    const result = await mcpToolsRefreshHandler({}, { ...deps, list: failingList("network_error") })(quietCtx());
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.code).toBe("network_error");
  });

  test("does not mix sandbox and production caches", async () => {
    const { deps } = fakes();
    await mcpToolsRefreshHandler({}, deps)(agentCtx);
    expect(await readToolsCache("production", paths)).toBeUndefined();
  });
});

describe("mcp call", () => {
  test("a read-only tool runs in agent mode without --confirm", async () => {
    const { state, deps } = fakes();
    const result = await mcpCallHandler("list_employees", { args: '{"page":1}' }, deps)(agentCtx);
    expect(result.ok).toBe(true);
    expect(state.calls).toEqual([{ name: "list_employees", args: { page: 1 } }]);
  });

  test("a tool not marked read-only is blocked in agent mode without --confirm", async () => {
    const { state, deps } = fakes();
    const result = await mcpCallHandler("update_compensation", { args: "{}" }, deps)(agentCtx);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.exitCode).toBe(ExitCode.Blocked);
    expect(result.error.code).toBe("confirmation_required");
    expect(state.calls).toHaveLength(0);
  });

  test("--confirm lets a write through", async () => {
    const { state, deps } = fakes();
    const result = await mcpCallHandler("update_compensation", { args: "{}", confirm: true }, deps)(agentCtx);
    expect(result.ok).toBe(true);
    expect(state.calls).toHaveLength(1);
  });

  test("a tool missing from the list is treated as a write", async () => {
    const { state, deps } = fakes();
    const result = await mcpCallHandler("not_in_list", {}, deps)(agentCtx);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.code).toBe("confirmation_required");
    expect(state.calls).toHaveLength(0);
  });

  test("an interactive run is not gated", async () => {
    const { state, deps } = fakes();
    const result = await mcpCallHandler("update_compensation", { args: "{}" }, deps)(humanCtx);
    expect(result.ok).toBe(true);
    expect(state.calls).toHaveLength(1);
  });

  test("--dry-run previews from the cache without calling or listing", async () => {
    const { state, deps } = fakes();
    await writeToolsCache("sandbox", serverTools, paths);
    const write = data(await mcpCallHandler("update_compensation", { args: '{"a":1}', dryRun: true }, deps)(agentCtx));
    expect(write).toEqual({ tool: "update_compensation", arguments: { a: 1 }, read_only: false });
    const read = data(await mcpCallHandler("get_company", { dryRun: true }, deps)(agentCtx));
    expect(read.read_only).toBe(true);
    expect(state.calls).toHaveLength(0);
    expect(state.lists).toBe(0);
  });

  test("--dry-run reports read_only as unknown when there is no fresh cache, without going online", async () => {
    const { state, deps } = fakes();
    const d = data(await mcpCallHandler("get_company", { dryRun: true }, deps)(agentCtx));
    expect(d.read_only).toBeNull();
    expect(state.lists).toBe(0);
  });

  test("a list that can't load gates the call instead of failing it", async () => {
    const { sinks, stderr } = captureSinks();
    const { state, deps } = fakes();
    const failing: McpDeps = { ...deps, list: failingList("network_error") };
    const result = await mcpCallHandler("get_company", {}, failing)({ ...agentCtx, sinks });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.code).toBe("confirmation_required");
    expect(stderr.buffer).toContain("treating get_company as not read-only");
    expect(state.calls).toHaveLength(0);
  });

  test("--confirm still runs the call when the list can't load", async () => {
    const { state, deps } = fakes();
    const failing: McpDeps = { ...deps, list: failingList("network_error") };
    const result = await mcpCallHandler("get_company", { confirm: true }, failing)(quietCtx());
    expect(result.ok).toBe(true);
    expect(state.calls).toHaveLength(1);
  });

  test("a stale cache never lets a tool skip the gate when the refresh fails", async () => {
    const { state, deps } = fakes();
    await writeToolsCache("sandbox", serverTools, paths, new Date("2026-01-01T00:00:00Z"));
    const failing: McpDeps = {
      ...deps,
      now: () => new Date("2026-01-03T00:00:00Z"),
      list: failingList("network_error"),
    };
    const result = await mcpCallHandler("get_company", {}, failing)(quietCtx());
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.code).toBe("confirmation_required");
    expect(state.calls).toHaveLength(0);
  });

  test("the gate message doesn't claim the tool is known to write", async () => {
    const { deps } = fakes();
    const result = await mcpCallHandler("update_compensation", { args: "{}" }, deps)(agentCtx);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.message).toContain("MCP tool update_compensation (not marked read-only)");
  });

  test("invalid JSON in --args is a validation error before any request", async () => {
    const { state, deps } = fakes();
    const result = await mcpCallHandler("get_company", { args: "{oops" }, deps)(agentCtx);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.exitCode).toBe(ExitCode.Validation);
    expect(result.error.code).toBe("invalid_json");
    expect(state.lists).toBe(0);
  });

  test("--args must be an object", async () => {
    const { deps } = fakes();
    for (const raw of ["[1]", '"x"', "null", "3"]) {
      const result = await mcpCallHandler("get_company", { args: raw }, deps)(agentCtx);
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("unreachable");
      expect(result.error.code).toBe("invalid_args");
    }
  });

  test("a cache seeded by an earlier run decides read-only without another list call", async () => {
    const { state, deps } = fakes();
    await writeToolsCache("sandbox", serverTools, paths);
    await mcpCallHandler("get_company", {}, deps)(agentCtx);
    expect(state.lists).toBe(0);
  });
});

describe("tool summaries", () => {
  test("keeps a short first paragraph whole", () => {
    expect(summaryOf("Lists employees, e.g. active ones. Supports paging.")).toBe(
      "Lists employees, e.g. active ones. Supports paging.",
    );
  });

  test("keeps only the first paragraph", () => {
    expect(summaryOf("Get a company\n\nLong details follow")).toBe("Get a company");
  });

  test("joins a hard-wrapped first paragraph", () => {
    expect(summaryOf("Estimates the credit from how many\nemployees qualify.")).toBe(
      "Estimates the credit from how many employees qualify.",
    );
  });

  test("truncates a long paragraph at a word boundary", () => {
    const s = summaryOf(`${"word ".repeat(100)}end.`);
    expect(s.length).toBeLessThanOrEqual(160);
    expect(s).toMatch(/word…$/);
  });

  test("handles a missing description", () => {
    expect(summaryOf(undefined)).toBe("");
  });

  test("list stays small with large server descriptions; show keeps the full text", async () => {
    const long = `Do the thing. ${"detail ".repeat(1000)}`;
    const many = Array.from({ length: 60 }, (_, i) => ({ name: `tool_${i}`, description: long }));
    const { deps } = fakes(many);
    const listed = data(await mcpToolsListHandler({}, deps)(agentCtx));
    expect(JSON.stringify(listed).length).toBeLessThan(16_000);
    const shown = data(await mcpToolsShowHandler("tool_0", {}, deps)(agentCtx));
    expect(shown.description).toBe(long);
  });
});
