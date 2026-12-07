import { randomUUID } from "node:crypto";
import path from "node:path";
import { type ConfigPaths, configPaths } from "./config.ts";
import type { Environment } from "./global-flags.ts";
import { VERSION } from "./version.ts";

export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpToolDef {
  name: string;
  description?: string;
  inputSchema?: unknown;
  outputSchema?: unknown;
  annotations?: McpToolAnnotations;
}

export interface McpToolsCache {
  cli_version: string;
  fetched_at: string;
  tools: McpToolDef[];
}

const BOOLEAN_HINTS = ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const;

export function mcpToolsCachePath(env: Environment, paths: ConfigPaths = configPaths()): string {
  return path.join(paths.dir, `mcp-tools.${env}.json`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pickAnnotations(value: unknown): McpToolAnnotations | undefined {
  if (!isRecord(value)) return undefined;
  const out: McpToolAnnotations = {};
  if (typeof value.title === "string") out.title = value.title;
  for (const key of BOOLEAN_HINTS) {
    const hint = value[key];
    if (typeof hint === "boolean") out[key] = hint;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

// Whitelist fields: the write gate reads `annotations` from a file the user can edit.
export function normalizeTool(value: unknown): McpToolDef | undefined {
  if (!isRecord(value) || typeof value.name !== "string" || value.name.length === 0) return undefined;
  const tool: McpToolDef = { name: value.name };
  if (typeof value.description === "string") tool.description = value.description;
  if (value.inputSchema !== undefined) tool.inputSchema = value.inputSchema;
  if (value.outputSchema !== undefined) tool.outputSchema = value.outputSchema;
  const annotations = pickAnnotations(value.annotations);
  if (annotations) tool.annotations = annotations;
  return tool;
}

/** Undefined when the cache is absent, unreadable, or written by another CLI version. */
export async function readToolsCache(
  env: Environment,
  paths: ConfigPaths = configPaths(),
): Promise<McpToolsCache | undefined> {
  const file = Bun.file(mcpToolsCachePath(env, paths));
  if (!(await file.exists())) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(await file.text());
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || parsed.cli_version !== VERSION || !Array.isArray(parsed.tools)) return undefined;
  const tools = parsed.tools.map(normalizeTool).filter((t): t is McpToolDef => t !== undefined);
  const fetched_at = typeof parsed.fetched_at === "string" ? parsed.fetched_at : "";
  return { cli_version: VERSION, fetched_at, tools };
}

export async function writeToolsCache(
  env: Environment,
  tools: unknown[],
  paths: ConfigPaths = configPaths(),
  now: () => Date = () => new Date(),
): Promise<McpToolsCache> {
  const { mkdir, writeFile, rename, rm } = await import("node:fs/promises");
  const cache: McpToolsCache = {
    cli_version: VERSION,
    fetched_at: now().toISOString(),
    tools: tools.map(normalizeTool).filter((t): t is McpToolDef => t !== undefined),
  };
  await mkdir(paths.dir, { recursive: true, mode: 0o700 });
  const file = mcpToolsCachePath(env, paths);
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(cache), { mode: 0o600 });
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
  return cache;
}

export async function clearToolsCache(env: Environment, paths: ConfigPaths = configPaths()): Promise<void> {
  const { rm } = await import("node:fs/promises");
  await rm(mcpToolsCachePath(env, paths), { force: true });
}
