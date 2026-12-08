import path from "node:path";
import { type ConfigPaths, configPaths, writeFileAtomic } from "./config.ts";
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

const CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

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

export function normalizeTools(values: unknown[]): McpToolDef[] {
  return values.map(normalizeTool).filter((t): t is McpToolDef => t !== undefined);
}

export function buildToolsCache(tools: McpToolDef[], now: Date = new Date()): McpToolsCache {
  return { cli_version: VERSION, fetched_at: now.toISOString(), tools };
}

export function isToolsCacheStale(cache: McpToolsCache, now: Date = new Date()): boolean {
  const age = now.getTime() - Date.parse(cache.fetched_at);
  return age < 0 || age > CACHE_MAX_AGE_MS;
}

/** Undefined when the cache is absent, unreadable, undated, or written by another CLI version. */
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
  const { fetched_at } = parsed;
  if (typeof fetched_at !== "string" || Number.isNaN(Date.parse(fetched_at))) return undefined;
  return { cli_version: VERSION, fetched_at, tools: normalizeTools(parsed.tools) };
}

export async function writeToolsCache(
  env: Environment,
  tools: McpToolDef[],
  paths: ConfigPaths = configPaths(),
  now: Date = new Date(),
): Promise<McpToolsCache> {
  const cache = buildToolsCache(tools, now);
  await writeFileAtomic(paths.dir, mcpToolsCachePath(env, paths), JSON.stringify(cache));
  return cache;
}

export async function clearToolsCache(env: Environment, paths: ConfigPaths = configPaths()): Promise<void> {
  const { rm } = await import("node:fs/promises");
  await rm(mcpToolsCachePath(env, paths), { force: true });
}
