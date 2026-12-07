import type { Command } from "commander";
import { CONFIRM_OPT, DRY_RUN_OPT, TOKEN_STDIN_OPT } from "../lib/cli-options.ts";
import type { ConfigPaths } from "../lib/config.ts";
import { agentWriteGate } from "../lib/confirm.ts";
import { defaultEnv } from "../lib/env.ts";
import { ExitCode } from "../lib/exit-codes.ts";
import { type GlobalFlags, readGlobalFlags } from "../lib/global-flags.ts";
import { callMcpTool, listMcpTools } from "../lib/mcp.ts";
import {
  type McpToolDef,
  type McpToolsCache,
  normalizeTool,
  readToolsCache,
  writeToolsCache,
} from "../lib/mcp-tools-cache.ts";
import { type CommandHandler, type CommandResult, runCommand, runReadCommand } from "../lib/runner.ts";

const CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface McpDeps {
  paths?: ConfigPaths;
  list?: typeof listMcpTools;
  call?: typeof callMcpTool;
  now?: () => Date;
}

interface McpOpts {
  tokenStdin?: boolean;
}

interface ToolsListOpts extends McpOpts {
  refresh?: boolean;
}

interface CallOpts extends McpOpts {
  args?: string;
  dryRun?: boolean;
  confirm?: boolean;
}

type Loaded = { ok: true; cache: McpToolsCache } | { ok: false; result: CommandResult<never> };

const isReadOnly = (tool: McpToolDef | undefined): boolean => tool?.annotations?.readOnlyHint === true;

function isStale(cache: McpToolsCache, now: Date): boolean {
  const fetched = Date.parse(cache.fetched_at);
  return Number.isNaN(fetched) || now.getTime() - fetched > CACHE_MAX_AGE_MS;
}

// `force` surfaces a failed fetch; otherwise a failed refresh falls back to a stale cache.
async function loadTools(globals: GlobalFlags, opts: McpOpts, deps: McpDeps, force: boolean): Promise<Loaded> {
  const env = defaultEnv(globals.env);
  const now = deps.now?.() ?? new Date();
  const cached = force ? undefined : await readToolsCache(env, deps.paths);
  if (cached && !isStale(cached, now)) return { ok: true, cache: cached };

  const list = deps.list ?? listMcpTools;
  const listed = await list(globals, { tokenStdin: opts.tokenStdin });
  if (!listed.ok) {
    if (cached) return { ok: true, cache: cached };
    return { ok: false, result: listed };
  }
  try {
    return { ok: true, cache: await writeToolsCache(env, listed.data, deps.paths, deps.now) };
  } catch {
    const tools = listed.data.map(normalizeTool).filter((t): t is McpToolDef => t !== undefined);
    return { ok: true, cache: { cli_version: "", fetched_at: now.toISOString(), tools } };
  }
}

const SUMMARY_MAX_CHARS = 160;

// Full descriptions run to several KB each, so `list` carries one line and `show` carries the rest.
export function summaryOf(description: string | undefined): string {
  const paragraph = ((description ?? "").trim().split(/\n\s*\n/)[0] ?? "").replace(/\s+/g, " ");
  const firstSentence = paragraph.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? paragraph;
  return firstSentence.length > SUMMARY_MAX_CHARS
    ? `${firstSentence.slice(0, SUMMARY_MAX_CHARS - 1).trimEnd()}…`
    : firstSentence;
}

function summarize(tool: McpToolDef) {
  return { name: tool.name, summary: summaryOf(tool.description), read_only: isReadOnly(tool) };
}

export function mcpToolsListHandler(opts: ToolsListOpts, deps: McpDeps = {}): CommandHandler {
  return async ({ globals }) => {
    const loaded = await loadTools(globals, opts, deps, opts.refresh === true);
    if (!loaded.ok) return loaded.result;
    const tools = [...loaded.cache.tools].sort((a, b) => a.name.localeCompare(b.name)).map(summarize);
    return {
      ok: true,
      data: {
        environment: defaultEnv(globals.env),
        fetched_at: loaded.cache.fetched_at,
        count: tools.length,
        tools,
      },
    };
  };
}

export function mcpToolsShowHandler(name: string, opts: McpOpts, deps: McpDeps = {}): CommandHandler {
  return async ({ globals }) => {
    const loaded = await loadTools(globals, opts, deps, false);
    if (!loaded.ok) return loaded.result;
    const tool = loaded.cache.tools.find((t) => t.name === name);
    if (!tool) return toolNotListed(name);
    return {
      ok: true,
      data: {
        name: tool.name,
        description: tool.description ?? "",
        read_only: isReadOnly(tool),
        input_schema: tool.inputSchema ?? null,
        output_schema: tool.outputSchema ?? null,
        annotations: tool.annotations ?? {},
      },
    };
  };
}

export function mcpToolsRefreshHandler(opts: McpOpts, deps: McpDeps = {}): CommandHandler {
  return async ({ globals }) => {
    const loaded = await loadTools(globals, opts, deps, true);
    if (!loaded.ok) return loaded.result;
    return {
      ok: true,
      data: {
        environment: defaultEnv(globals.env),
        fetched_at: loaded.cache.fetched_at,
        count: loaded.cache.tools.length,
      },
    };
  };
}

function toolNotListed(name: string): CommandResult<never> {
  return {
    ok: false,
    exitCode: ExitCode.ApiClient,
    error: {
      code: "mcp_tool_not_listed",
      message:
        `'${name}' is not in the tool list for this login. Run \`gusto mcp tools refresh\` to update the list; ` +
        `if it is still missing, this login may not hold the scope the tool needs. ` +
        `\`gusto feedback\` reaches us if you expected it.`,
    },
  };
}

function parseArgs(
  raw: string | undefined,
): { ok: true; args: Record<string, unknown> } | { ok: false; result: CommandResult<never> } {
  if (raw === undefined) return { ok: true, args: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return {
      ok: false,
      result: {
        ok: false,
        exitCode: ExitCode.Validation,
        error: {
          code: "invalid_json",
          message: `--args must be valid JSON: ${err instanceof Error ? err.message : String(err)}`,
        },
      },
    };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {
      ok: false,
      result: {
        ok: false,
        exitCode: ExitCode.Validation,
        error: { code: "invalid_args", message: "--args must be a JSON object of the tool's arguments" },
      },
    };
  }
  return { ok: true, args: parsed as Record<string, unknown> };
}

export function mcpCallHandler(name: string, opts: CallOpts, deps: McpDeps = {}): CommandHandler {
  return async ({ globals }) => {
    const parsed = parseArgs(opts.args);
    if (!parsed.ok) return parsed.result;

    // Fail closed: only a tool the server declares read-only skips the confirmation gate.
    const loaded = await loadTools(globals, opts, deps, false);
    if (!loaded.ok && !opts.dryRun) return loaded.result;
    const tool = loaded.ok ? loaded.cache.tools.find((t) => t.name === name) : undefined;
    const readOnly = isReadOnly(tool);

    if (opts.dryRun) {
      return { ok: true, data: { tool: name, arguments: parsed.args, read_only: readOnly } };
    }

    if (!readOnly) {
      const gate = agentWriteGate(globals, `MCP tool ${name}`, { confirm: opts.confirm, dryRun: opts.dryRun });
      if (gate) return gate;
    }

    const call = deps.call ?? callMcpTool;
    return call(globals, { tokenStdin: opts.tokenStdin }, name, parsed.args);
  };
}

export function registerMcpCommand(parent: Command): void {
  const cmd = parent.command("mcp").description("List and call Gusto MCP tools (escape hatch)");

  const tools = cmd.command("tools").description("The MCP tools available to this login");

  tools
    .command("list")
    .description("List the MCP tools this login can see, from a local cache")
    .option("--refresh", "Fetch the list from the server instead of the cache")
    .option(...TOKEN_STDIN_OPT)
    .addHelpText(
      "after",
      `
The list is cached per environment and refreshed when it is a day old or the CLI version changes.
read_only is true only for tools the server marks read-only; every other tool needs --confirm in agent mode.

Examples:
  $ gusto mcp tools list
  $ gusto mcp tools list --refresh
`,
    )
    .action((opts: ToolsListOpts) =>
      runReadCommand("gusto mcp tools list", readGlobalFlags(parent.opts(), opts), mcpToolsListHandler(opts)),
    );

  tools
    .command("show <tool>")
    .description("Show one tool's description and input schema")
    .option(...TOKEN_STDIN_OPT)
    .action((name: string, opts: McpOpts) =>
      runReadCommand("gusto mcp tools show", readGlobalFlags(parent.opts(), opts), mcpToolsShowHandler(name, opts)),
    );

  tools
    .command("refresh")
    .description("Fetch the tool list from the server and update the cache")
    .option(...TOKEN_STDIN_OPT)
    .action((opts: McpOpts) =>
      runReadCommand("gusto mcp tools refresh", readGlobalFlags(parent.opts(), opts), mcpToolsRefreshHandler(opts)),
    );

  cmd
    .command("call <tool>")
    .description("Call any MCP tool by name; returns the result unchanged")
    .option("--args <json>", "Tool arguments as a JSON object")
    .option(...TOKEN_STDIN_OPT)
    .option(...DRY_RUN_OPT)
    .option(...CONFIRM_OPT)
    .addHelpText(
      "after",
      `
Look up a tool's arguments with 'gusto mcp tools show <tool>'.
Tools the server doesn't mark read-only need --confirm when an agent runs this.

Examples:
  $ gusto mcp call list_employees
  $ gusto mcp call get_employee --args '{"employee_uuid":"00000000-0000-4000-8000-000000000000"}'
`,
    )
    .action((name: string, opts: CallOpts) =>
      runCommand("gusto mcp call", readGlobalFlags(parent.opts(), opts), mcpCallHandler(name, opts)),
    );
}
