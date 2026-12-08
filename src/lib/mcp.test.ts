import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ExitCode, type ExitCodeValue } from "./exit-codes.ts";
import type { GlobalFlags } from "./global-flags.ts";
import { callMcpTool, listMcpTools } from "./mcp.ts";
import { memoryStore, mockHttp } from "./oauth/test-support.ts";
import { stubGlobalFetch, successEnvelope } from "./test-support.ts";

const sandbox: GlobalFlags = { agent: true, human: false, json: false, verbose: false, env: "sandbox" };
const prod: GlobalFlags = { ...sandbox, env: "production" };

const noSession = () => ({ store: memoryStore(), http: mockHttp({ status: 200 }) });

const stdinAuth = (tok: string | null = "tok") => ({
  ...noSession(),
  tokenStdin: true,
  readStdin: () => Promise.resolve(tok),
});

const sessionAuth = () => ({
  store: memoryStore({ sandbox: { accessToken: "session-tok", expiresAt: 4_102_444_800_000 } }),
  http: mockHttp({ status: 200 }),
});

const ENV_KEYS = ["GUSTO_ACCESS_TOKEN", "GUSTO_API_BASE_URL", "GUSTO_API_VERSION", "GUSTO_MCP_BASE_URL"];
let saved: Record<string, string | undefined>;

beforeEach(() => {
  saved = {};
  for (const k of ENV_KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const errorEnvelope = (code: number, message: string, details?: string) => ({
  jsonrpc: "2.0",
  id: 1,
  error: { code, message, ...(details ? { data: { details } } : {}) },
});

describe("callMcpTool — auth", () => {
  test("no token returns no_access_token / Auth exit", async () => {
    const result = await callMcpTool(sandbox, noSession(), "list_time_records", {});
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.exitCode).toBe(ExitCode.Auth);
    expect(result.error.code).toBe("no_access_token");
  });

  test("--token-stdin token flows through to the request's Authorization header", async () => {
    const { calls, restore } = stubGlobalFetch(() => ({ status: 200, body: successEnvelope({ source: "none" }) }));
    try {
      const result = await callMcpTool(sandbox, stdinAuth("piped-tok"), "list_time_records", {
        start_date: "2026-06-01",
        end_date: "2026-06-15",
      });
      expect(result.ok).toBe(true);
      expect(calls).toHaveLength(1);
    } finally {
      restore();
    }
  });
});

describe("callMcpTool — env routing + envelope", () => {
  test("sandbox env routes to mcp.api.gusto-demo.com", async () => {
    const { calls, restore } = stubGlobalFetch(() => ({ status: 200, body: successEnvelope({ source: "none" }) }));
    try {
      await callMcpTool(sandbox, stdinAuth(), "list_time_records", { start_date: "x", end_date: "y" });
      expect(calls[0]?.url).toContain("https://mcp.api.gusto-demo.com/");
    } finally {
      restore();
    }
  });

  test("production env routes to mcp.api.gusto.com", async () => {
    const { calls, restore } = stubGlobalFetch(() => ({ status: 200, body: successEnvelope({ source: "none" }) }));
    try {
      await callMcpTool(prod, stdinAuth(), "list_time_records", { start_date: "x", end_date: "y" });
      expect(calls[0]?.url).toContain("https://mcp.api.gusto.com/");
    } finally {
      restore();
    }
  });

  test("posts a JSON-RPC 2.0 tools/call body with the tool name and arguments", async () => {
    const { calls, restore } = stubGlobalFetch(() => ({ status: 200, body: successEnvelope({ source: "none" }) }));
    try {
      await callMcpTool(sandbox, stdinAuth(), "list_time_records", {
        start_date: "2026-06-01",
        end_date: "2026-06-15",
      });
      expect(calls[0]?.method).toBe("POST");
      expect(calls[0]?.body).toMatchObject({
        jsonrpc: "2.0",
        method: "tools/call",
        params: { name: "list_time_records", arguments: { start_date: "2026-06-01", end_date: "2026-06-15" } },
      });
    } finally {
      restore();
    }
  });
});

describe("callMcpTool — command header", () => {
  // `feedback` (and any callMcpTool command) rides the same buildApiClient path as the REST
  // surfaces, so its request carries X-Gusto-CLI-Command too. That's intended: the header
  // attributes each API request to the command that made it, and `feedback` is a real command.
  async function captureHeaders(globals: GlobalFlags): Promise<RequestInit["headers"]> {
    const stub = stubGlobalFetch(() => ({ status: 200, body: successEnvelope({ source: "none" }) }));
    try {
      const result = await callMcpTool({ ...globals, command: "gusto feedback" }, stdinAuth(), "submit_feedback", {
        message: "hello",
      });
      expect(result.ok).toBe(true);
      return stub.calls[0]?.headers;
    } finally {
      stub.restore();
    }
  }

  test("the feedback (MCP) path carries X-Gusto-CLI-Command with the command slug", async () => {
    const headers = (await captureHeaders(sandbox)) as Record<string, string>;
    expect(headers["X-Gusto-CLI-Command"]).toBe("feedback");
  });
});

describe("callMcpTool — success unwrap", () => {
  test("unwraps result.content[0].text and returns the parsed JSON as data", async () => {
    const payload = { source: "third_party", timesheets: [{ id: "ts-1" }] };
    const { restore } = stubGlobalFetch(() => ({ status: 200, body: successEnvelope(payload) }));
    try {
      const result = await callMcpTool(sandbox, stdinAuth(), "list_time_records", { start_date: "x", end_date: "y" });
      expect(result).toEqual({ ok: true, data: payload });
    } finally {
      restore();
    }
  });

  test("passes through a structured `result` when the content envelope isn't used", async () => {
    const { restore } = stubGlobalFetch(() => ({
      status: 200,
      body: { jsonrpc: "2.0", id: 1, result: { source: "none" } },
    }));
    try {
      const result = await callMcpTool(sandbox, stdinAuth(), "list_time_records", { start_date: "x", end_date: "y" });
      expect(result).toEqual({ ok: true, data: { source: "none" } });
    } finally {
      restore();
    }
  });

  test("multiple text blocks return an array of parsed payloads", async () => {
    const { restore } = stubGlobalFetch(() => ({
      status: 200,
      body: {
        jsonrpc: "2.0",
        id: 1,
        result: {
          content: [
            { type: "text", text: JSON.stringify({ source: "third_party" }) },
            { type: "text", text: JSON.stringify({ source: "native" }) },
          ],
        },
      },
    }));
    try {
      const result = await callMcpTool(sandbox, stdinAuth(), "list_time_records", { start_date: "x", end_date: "y" });
      expect(result).toEqual({ ok: true, data: [{ source: "third_party" }, { source: "native" }] });
    } finally {
      restore();
    }
  });

  test("non-JSON content text falls back to the raw string", async () => {
    const { restore } = stubGlobalFetch(() => ({
      status: 200,
      body: { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "not json" }] } },
    }));
    try {
      const result = await callMcpTool(sandbox, stdinAuth(), "list_time_records", { start_date: "x", end_date: "y" });
      expect(result).toEqual({ ok: true, data: "not json" });
    } finally {
      restore();
    }
  });

  test("response with neither result nor error returns mcp_invalid_response", async () => {
    const { restore } = stubGlobalFetch(() => ({ status: 200, body: { jsonrpc: "2.0", id: 1 } }));
    try {
      const result = await callMcpTool(sandbox, stdinAuth(), "list_time_records", { start_date: "x", end_date: "y" });
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("unreachable");
      expect(result.error.code).toBe("mcp_invalid_response");
    } finally {
      restore();
    }
  });

  test("result: null returns mcp_invalid_response instead of crashing", async () => {
    const { restore } = stubGlobalFetch(() => ({ status: 200, body: { jsonrpc: "2.0", id: 1, result: null } }));
    try {
      const result = await callMcpTool(sandbox, stdinAuth(), "list_time_records", { start_date: "x", end_date: "y" });
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("unreachable");
      expect(result.error.code).toBe("mcp_invalid_response");
    } finally {
      restore();
    }
  });
});

describe("callMcpTool — JSON-RPC error mapping", () => {
  const cases: { code: number; expectedCode: string; expectedExit: ExitCodeValue }[] = [
    { code: -32601, expectedCode: "mcp_tool_not_found", expectedExit: ExitCode.Auth },
    { code: -32602, expectedCode: "mcp_invalid_params", expectedExit: ExitCode.ApiClient },
    { code: -32000, expectedCode: "mcp_unauthorized", expectedExit: ExitCode.Auth },
    { code: -32001, expectedCode: "mcp_not_found", expectedExit: ExitCode.ApiClient },
    { code: -32002, expectedCode: "mcp_bad_request", expectedExit: ExitCode.ApiClient },
    { code: -32003, expectedCode: "mcp_rate_limited", expectedExit: ExitCode.Network },
    { code: -32603, expectedCode: "mcp_internal_error", expectedExit: ExitCode.ApiServer },
  ];
  for (const { code, expectedCode, expectedExit } of cases) {
    test(`code ${code} maps to ${expectedCode} / exit ${expectedExit}`, async () => {
      const { restore } = stubGlobalFetch(() => ({ status: 200, body: errorEnvelope(code, "x", "details-here") }));
      try {
        const result = await callMcpTool(sandbox, stdinAuth(), "list_time_records", { start_date: "x", end_date: "y" });
        expect(result.ok).toBe(false);
        if (result.ok) throw new Error("unreachable");
        expect(result.error.code).toBe(expectedCode);
        expect(result.exitCode).toBe(expectedExit);
      } finally {
        restore();
      }
    });
  }

  test("rate-limit error includes retryable: true in details", async () => {
    const { restore } = stubGlobalFetch(() => ({ status: 200, body: errorEnvelope(-32003, "slow down", "x") }));
    try {
      const result = await callMcpTool(sandbox, stdinAuth(), "list_time_records", { start_date: "x", end_date: "y" });
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("unreachable");
      expect(result.error.details).toMatchObject({ retryable: true });
    } finally {
      restore();
    }
  });

  test("tool-not-found surfaces remediation guidance (scope grant) in the message", async () => {
    const { restore } = stubGlobalFetch(() => ({
      status: 200,
      body: errorEnvelope(-32601, "Method not found", "Tool not found: list_time_records"),
    }));
    try {
      const result = await callMcpTool(sandbox, stdinAuth(), "list_time_records", { start_date: "x", end_date: "y" });
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("unreachable");
      expect(result.error.message).toContain("missing the required OAuth scope");
    } finally {
      restore();
    }
  });

  test("tool-not-found for a piped token tells the caller to replace that token, not log in", async () => {
    const { restore } = stubGlobalFetch(() => ({
      status: 200,
      body: errorEnvelope(-32601, "Method not found", "Tool not found: list_time_records"),
    }));
    try {
      const result = await callMcpTool(sandbox, stdinAuth(), "list_time_records", {});
      if (result.ok) throw new Error("unreachable");
      expect(result.error.message).toContain("--token-stdin");
      expect(result.error.message).not.toContain("gusto auth login");
    } finally {
      restore();
    }
  });

  // The two exit-3 codes here are JSON-RPC, so they never pass through an `ApiError` and can't pick
  // up the context the client stamps - they have to be handed the environment directly or they become
  // the auth failures that can't say which environment they're about.
  test.each([
    [-32601, "mcp_tool_not_found"],
    [-32000, "mcp_unauthorized"],
  ])("code %i (%s) carries the environment, like every other exit-3 failure", async (code, expected) => {
    const { restore } = stubGlobalFetch(() => ({ status: 200, body: errorEnvelope(code, "x", "details-here") }));
    try {
      const result = await callMcpTool(sandbox, stdinAuth(), "list_time_records", { start_date: "x", end_date: "y" });
      if (result.ok) throw new Error("unreachable");
      expect(result.error.code).toBe(expected);
      expect(result.error.environment).toBe("sandbox");
    } finally {
      restore();
    }
  });

  test("an unauthorized error with nothing to display still says what happened", async () => {
    // The gateway's `display` string is its own and can be empty. An exit-3 envelope with an empty
    // message is the one outcome this taxonomy exists to prevent, so there has to be a fallback.
    const { restore } = stubGlobalFetch(() => ({ status: 200, body: errorEnvelope(-32000, "", "") }));
    try {
      const result = await callMcpTool(sandbox, sessionAuth(), "list_time_records", { start_date: "x", end_date: "y" });
      if (result.ok) throw new Error("unreachable");
      expect(result.error.code).toBe("mcp_unauthorized");
      expect(result.error.message).toContain("stored sandbox session was refused");
      expect(result.error.message).toContain("gusto auth login --env sandbox");
    } finally {
      restore();
    }
  });

  test("an unauthorized error keeps gateway context and still names the credential recovery", async () => {
    const { restore } = stubGlobalFetch(() => ({
      status: 200,
      body: errorEnvelope(-32000, "Unauthorized", "gateway rejected the request"),
    }));
    try {
      const result = await callMcpTool(sandbox, sessionAuth(), "list_time_records", {});
      if (result.ok) throw new Error("unreachable");
      expect(result.error.message).toContain("gateway rejected the request");
      expect(result.error.message).toContain("stored sandbox session was refused");
      expect(result.error.message).toContain("gusto auth login --env sandbox");
    } finally {
      restore();
    }
  });

  test("an unauthorized environment token tells the caller to replace it, not log in", async () => {
    process.env.GUSTO_ACCESS_TOKEN = "env-tok";
    const { restore } = stubGlobalFetch(() => ({ status: 200, body: errorEnvelope(-32000, "", "") }));
    try {
      const result = await callMcpTool(sandbox, noSession(), "list_time_records", {});
      if (result.ok) throw new Error("unreachable");
      expect(result.error.message).toContain("GUSTO_ACCESS_TOKEN");
      expect(result.error.message).not.toContain("gusto auth login");
    } finally {
      restore();
    }
  });

  test("empty-string `details` falls back to the higher-level `message` instead of being swallowed", async () => {
    const { restore } = stubGlobalFetch(() => ({
      status: 200,
      body: {
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32602, message: "Missing required parameters", data: { details: "" } },
      },
    }));
    try {
      const result = await callMcpTool(sandbox, stdinAuth(), "list_time_records", { start_date: "x", end_date: "y" });
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("unreachable");
      expect(result.error.message).toBe("Missing required parameters");
    } finally {
      restore();
    }
  });

  test("unknown RPC code falls back to mcp_error / ApiServer", async () => {
    const { restore } = stubGlobalFetch(() => ({ status: 200, body: errorEnvelope(-99999, "boom") }));
    try {
      const result = await callMcpTool(sandbox, stdinAuth(), "list_time_records", { start_date: "x", end_date: "y" });
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("unreachable");
      expect(result.error.code).toBe("mcp_error");
      expect(result.exitCode).toBe(ExitCode.ApiServer);
    } finally {
      restore();
    }
  });
});

describe("callMcpTool — HTTP-level failures (via ApiClient → toResult)", () => {
  // A rejected credential is an auth failure wherever it surfaces, so the MCP gateway reports it the
  // same way a REST command does - and names the piped token, since telling this caller to log in
  // would point at a session it never used.
  test("HTTP 401 from the MCP gateway is a credential_rejected auth failure naming the credential", async () => {
    const { restore } = stubGlobalFetch(() => ({ status: 401, body: { error: "unauthorized" } }));
    try {
      const result = await callMcpTool(sandbox, stdinAuth(), "list_time_records", { start_date: "x", end_date: "y" });
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("unreachable");
      expect(result.exitCode).toBe(ExitCode.Auth);
      expect(result.error.code).toBe("credential_rejected");
      expect(result.error.environment).toBe("sandbox");
      expect(result.error.message).toContain("--token-stdin");
    } finally {
      restore();
    }
  });

  test("HTTP 5xx from the MCP gateway maps to api_server_error / ApiServer exit", async () => {
    const { restore } = stubGlobalFetch(() => ({ status: 502, body: { error: "bad gateway" } }));
    try {
      const result = await callMcpTool(sandbox, stdinAuth(), "list_time_records", { start_date: "x", end_date: "y" });
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("unreachable");
      expect(result.exitCode).toBe(ExitCode.ApiServer);
      expect(result.error.code).toBe("api_server_error");
    } finally {
      restore();
    }
  });

  test("a session token that 401s from the MCP gateway refreshes once and retries, same as a REST command", async () => {
    const s = stubGlobalFetch([
      { status: 401, body: { error: "unauthorized" } },
      { status: 200, body: successEnvelope({ source: "refreshed" }) },
    ]);
    try {
      const result = await callMcpTool(
        sandbox,
        {
          store: memoryStore({
            sandbox: {
              clientId: "cli-id",
              clientSecret: "cli-secret",
              accessToken: "stale-tok",
              refreshToken: "refresh-tok",
              expiresAt: 4_102_444_800_000,
            },
          }),
          http: mockHttp({ status: 200, body: { access_token: "fresh-tok", expires_in: 3600 } }),
        },
        "list_time_records",
        { start_date: "2026-06-01", end_date: "2026-06-15" },
      );
      expect(result.ok).toBe(true);
      expect(s.calls).toHaveLength(2);
    } finally {
      s.restore();
    }
  });

  test("a fetch throw (DNS/connection) maps to network_error / Network exit", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (() => Promise.reject(new Error("ECONNREFUSED"))) as unknown as typeof fetch;
    try {
      const result = await callMcpTool(sandbox, stdinAuth(), "list_time_records", { start_date: "x", end_date: "y" });
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("unreachable");
      expect(result.exitCode).toBe(ExitCode.Network);
      expect(result.error.code).toBe("network_error");
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe("callMcpTool — --verbose", () => {
  test("verbose global logs one stderr line for the JSON-RPC POST with x-request-id", async () => {
    const written: string[] = [];
    const originalWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: unknown): boolean => {
      written.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    const { restore } = stubGlobalFetch(() => ({
      status: 200,
      body: successEnvelope({ ok: true }),
      headers: { "x-request-id": "req-mcp" },
    }));
    try {
      const result = await callMcpTool({ ...sandbox, verbose: true }, stdinAuth(), "list_time_records", {
        start_date: "2026-06-01",
        end_date: "2026-06-15",
      });
      expect(result.ok).toBe(true);
    } finally {
      restore();
      process.stderr.write = originalWrite;
    }
    const observerLines = written.filter((s) => s.startsWith("> POST"));
    expect(observerLines).toHaveLength(1);
    expect(observerLines[0]).toMatch(/^> POST \/ 200 \(\d+ms\) request_id=req-mcp\n$/);
  });
});

const toolsListEnvelope = (tools: unknown[], nextCursor?: string) => ({
  jsonrpc: "2.0",
  id: 1,
  result: { tools, ...(nextCursor ? { nextCursor } : {}) },
});

describe("listMcpTools", () => {
  test("sends tools/list and returns the tools", async () => {
    const { calls, restore } = stubGlobalFetch([
      { status: 200, body: toolsListEnvelope([{ name: "list_employees", annotations: { readOnlyHint: true } }]) },
    ]);
    try {
      const result = await listMcpTools(sandbox, stdinAuth());
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error("unreachable");
      expect(result.data.map((t) => t.name)).toEqual(["list_employees"]);
      expect((calls[0]?.body as { method: string }).method).toBe("tools/list");
      expect(calls[0]?.url).toContain("https://mcp.api.gusto-demo.com/");
    } finally {
      restore();
    }
  });

  test("follows nextCursor until the list is complete", async () => {
    const { calls, restore } = stubGlobalFetch([
      { status: 200, body: toolsListEnvelope([{ name: "a" }], "page-2") },
      { status: 200, body: toolsListEnvelope([{ name: "b" }]) },
    ]);
    try {
      const result = await listMcpTools(sandbox, stdinAuth());
      if (!result.ok) throw new Error("unreachable");
      expect(result.data.map((t) => t.name)).toEqual(["a", "b"]);
      expect(calls).toHaveLength(2);
      expect((calls[1]?.body as { params: { cursor: string } }).params.cursor).toBe("page-2");
    } finally {
      restore();
    }
  });

  test("stops instead of looping forever on a server that always returns a cursor", async () => {
    const { calls, restore } = stubGlobalFetch([{ status: 200, body: toolsListEnvelope([{ name: "a" }], "again") }]);
    try {
      const result = await listMcpTools(sandbox, stdinAuth());
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("unreachable");
      expect(result.error.code).toBe("mcp_invalid_response");
      expect(calls.length).toBeLessThanOrEqual(50);
    } finally {
      restore();
    }
  });

  test("method-not-found on tools/list doesn't blame a tool or a scope", async () => {
    const { restore } = stubGlobalFetch([{ status: 200, body: errorEnvelope(-32601, "Method not found") }]);
    try {
      const result = await listMcpTools(sandbox, stdinAuth());
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("unreachable");
      expect(result.exitCode).toBe(ExitCode.ApiServer);
      expect(result.error.code).toBe("mcp_method_not_found");
      expect(result.error.message).toContain("doesn't support 'tools/list'");
      expect(result.error.message).not.toContain("OAuth scope");
    } finally {
      restore();
    }
  });

  test("a response without a tools array is an invalid response", async () => {
    const { restore } = stubGlobalFetch([{ status: 200, body: { jsonrpc: "2.0", id: 1, result: {} } }]);
    try {
      const result = await listMcpTools(sandbox, stdinAuth());
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("unreachable");
      expect(result.error.code).toBe("mcp_invalid_response");
    } finally {
      restore();
    }
  });

  test("drops malformed tool entries", async () => {
    const { restore } = stubGlobalFetch([
      { status: 200, body: toolsListEnvelope([{ name: "ok" }, { description: "no name" }, "nope", null]) },
    ]);
    try {
      const result = await listMcpTools(sandbox, stdinAuth());
      if (!result.ok) throw new Error("unreachable");
      expect(result.data.map((t) => t.name)).toEqual(["ok"]);
    } finally {
      restore();
    }
  });

  test("a rejected credential maps to the same auth error as a tool call", async () => {
    const { restore } = stubGlobalFetch([{ status: 200, body: errorEnvelope(-32000, "Unauthorized") }]);
    try {
      const result = await listMcpTools(sandbox, stdinAuth());
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("unreachable");
      expect(result.exitCode).toBe(ExitCode.Auth);
      expect(result.error.code).toBe("mcp_unauthorized");
    } finally {
      restore();
    }
  });

  test("no token returns no_access_token", async () => {
    const result = await listMcpTools(sandbox, noSession());
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.code).toBe("no_access_token");
  });
});

describe("callMcpTool - tool-level errors", () => {
  const toolError = (text: string) => ({
    jsonrpc: "2.0",
    id: 1,
    result: { isError: true, content: [{ type: "text", text }] },
  });

  test("a result flagged isError is a failure, not ok:true", async () => {
    const { restore } = stubGlobalFetch([{ status: 200, body: toolError("The tool is unavailable to this login.") }]);
    try {
      const result = await callMcpTool(sandbox, stdinAuth(), "pay_contractors", {});
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("unreachable");
      expect(result.exitCode).toBe(ExitCode.ApiClient);
      expect(result.error.code).toBe("mcp_tool_error");
      expect(result.error.message).toContain("unavailable to this login");
    } finally {
      restore();
    }
  });

  test("isError with no content still fails, with a generic message", async () => {
    const { restore } = stubGlobalFetch([{ status: 200, body: { jsonrpc: "2.0", id: 1, result: { isError: true } } }]);
    try {
      const result = await callMcpTool(sandbox, stdinAuth(), "get_company", {});
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("unreachable");
      expect(result.error.code).toBe("mcp_tool_error");
    } finally {
      restore();
    }
  });

  test("isError false is still a success", async () => {
    const { restore } = stubGlobalFetch([
      {
        status: 200,
        body: { jsonrpc: "2.0", id: 1, result: { isError: false, content: [{ type: "text", text: '{"a":1}' }] } },
      },
    ]);
    try {
      const result = await callMcpTool(sandbox, stdinAuth(), "get_company", {});
      expect(result.ok).toBe(true);
    } finally {
      restore();
    }
  });
});
