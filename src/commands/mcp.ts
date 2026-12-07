import type { Command } from "commander";
import { CONFIRM_OPT, DRY_RUN_OPT, TOKEN_STDIN_OPT } from "../lib/cli-options.ts";
import type { ConfigPaths } from "../lib/config.ts";
import { agentWriteGate } from "../lib/confirm.ts";
import { defaultEnv } from "../lib/env.ts";
import { ExitCode } from "../lib/exit-codes.ts";
import { readGlobalFlags } from "../lib/global-flags.ts";
import { callMcpTool, listMcpTools } from "../lib/mcp.ts";
import {
  type McpToolDef,
  type McpToolsCache,
  buildToolsCache,
  isToolsCacheStale,
  readToolsCache,
  writeToolsCache,
} from "../lib/mcp-tools-cache.ts";
import {
  type CommandContext,
  type CommandHandler,
  type CommandResult,
  runCommand,
  runReadCommand,
} from "../lib/runner.ts";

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

interface LoadOptions {
  refresh?: boolean;
  allowStale?: boolean;
}

type Failure = Extract<CommandResult<never>, { ok: false }>;

type Loaded = { ok: true; cache: McpToolsCache } | { ok: false; result: Failure };

const isReadOnly = (tool: McpToolDef | undefined): boolean => tool?.annotations?.readOnlyHint === true;

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

async function loadTools(
  { globals, sinks }: CommandContext,
  opts: McpOpts,
  deps: McpDeps,
  { refresh = false, allowStale = true }: LoadOptions = {},
): Promise<Loaded> {
  const env = defaultEnv(globals.env);
  const now = deps.now?.() ?? new Date();
  const cached = refresh ? undefined : await readToolsCache(env, deps.paths);
  if (cached && !isToolsCacheStale(cached, now)) return { ok: true, cache: cached };

  const list = deps.list ?? listMcpTools;
  const listed = await list(globals, { tokenStdin: opts.tokenStdin });
  if (!listed.ok) {
    if (cached && allowStale) {
      sinks.stderr.write(
        `warning: couldn't refresh the MCP tool list (${listed.error.message}); using the list from ${cached.fetched_at}\n`,
      );
      return { ok: true, cache: cached };
    }
    return { ok: false, result: listed };
  }
  try {
    return { ok: true, cache: await writeToolsCache(env, listed.data, deps.paths, now) };
  } catch (err) {
    sinks.stderr.write(
      `warning: couldn't save the MCP tool list, so the next command fetches it again: ${errorText(err)}\n`,
    );
    return { ok: true, cache: buildToolsCache(listed.data, now) };
  }
}

const SUMMARY_MAX_CHARS = 160;

// Full descriptions run to several KB each, so `list` carries one line and `show` carries the rest.
export function summaryOf(description: string | undefined): string {
  const paragraph = ((description ?? "").trim().split(/\n\s*\n/)[0] ?? "").replace(/\s+/g, " ");
  if (paragraph.length <= SUMMARY_MAX_CHARS) return paragraph;
  const cut = paragraph.slice(0, SUMMARY_MAX_CHARS - 1);
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > 0 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

function summarize(tool: McpToolDef) {
  return { name: tool.name, summary: summaryOf(tool.description), read_only: isReadOnly(tool) };
}

export function mcpToolsListHandler(opts: ToolsListOpts, deps: McpDeps = {}): CommandHandler {
  return async (ctx) => {
    const loaded = await loadTools(ctx, opts, deps, { refresh: opts.refresh === true });
    if (!loaded.ok) return loaded.result;
    const tools = [...loaded.cache.tools].sort((a, b) => a.name.localeCompare(b.name)).map(summarize);
    return {
      ok: true,
      data: {
        environment: defaultEnv(ctx.globals.env),
        fetched_at: loaded.cache.fetched_at,
        count: tools.length,
        tools,
      },
    };
  };
}

export function mcpToolsShowHandler(name: string, opts: McpOpts, deps: McpDeps = {}): CommandHandler {
  return async (ctx) => {
    const loaded = await loadTools(ctx, opts, deps);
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
  return async (ctx) => {
    const loaded = await loadTools(ctx, opts, deps, { refresh: true });
    if (!loaded.ok) return loaded.result;
    return {
      ok: true,
      data: {
        environment: defaultEnv(ctx.globals.env),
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
  return async (ctx) => {
    const parsed = parseArgs(opts.args);
    if (!parsed.ok) return parsed.result;

    if (opts.dryRun) {
      const cached = await readToolsCache(defaultEnv(ctx.globals.env), deps.paths);
      const fresh = cached && !isToolsCacheStale(cached, deps.now?.() ?? new Date()) ? cached : undefined;
      const readOnly = fresh ? isReadOnly(fresh.tools.find((t) => t.name === name)) : null;
      return { ok: true, data: { tool: name, arguments: parsed.args, read_only: readOnly } };
    }

    // Fail closed: only a fresh server list marking the tool read-only skips the confirmation gate.
    const loaded = await loadTools(ctx, opts, deps, { allowStale: false });
    if (!loaded.ok) {
      ctx.sinks.stderr.write(
        `warning: couldn't load the MCP tool list (${loaded.result.error.message}); treating ${name} as not read-only\n`,
      );
    }
    const tool = loaded.ok ? loaded.cache.tools.find((t) => t.name === name) : undefined;
    if (!isReadOnly(tool)) {
      const gate = agentWriteGate(ctx.globals, `MCP tool ${name} (not marked read-only)`, { confirm: opts.confirm });
      if (gate) return gate;
    }

    const call = deps.call ?? callMcpTool;
    return call(ctx.globals, { tokenStdin: opts.tokenStdin }, name, parsed.args);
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
    .description("Show one tool's full description, schemas and annotations")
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
    .description("Call any MCP tool by name and print its result")
    .option("--args <json>", "Tool arguments as a JSON object")
    .option(...TOKEN_STDIN_OPT)
    .option(...DRY_RUN_OPT)
    .option(...CONFIRM_OPT)
    .addHelpText(
      "after",
      `
Look up a tool's arguments with 'gusto mcp tools show <tool>'.
Tools the server doesn't mark read-only, and tools missing from the list, need --confirm when an agent runs\nthis. --dry-run previews the call from the cached list without contacting the server.

Examples:
  $ gusto mcp call get_company
  $ gusto mcp call get_employee --args '{"employee_uuid":"00000000-0000-4000-8000-000000000000"}'
`,
    )
    .action((name: string, opts: CallOpts) =>
      runCommand("gusto mcp call", readGlobalFlags(parent.opts(), opts), mcpCallHandler(name, opts)),
    );
}
