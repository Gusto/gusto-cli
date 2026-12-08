import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  buildToolsCache,
  clearToolsCache,
  isToolsCacheStale,
  mcpToolsCachePath,
  readToolsCache,
  writeToolsCache,
} from "./mcp-tools-cache.ts";
import { VERSION } from "./version.ts";

let dir: string;
let paths: { dir: string; file: string };

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "gusto-mcp-cache-"));
  paths = { dir, file: path.join(dir, "config.toml") };
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const tools = [
  {
    name: "list_employees",
    description: "List employees",
    inputSchema: { type: "object", properties: { page: { type: "number" } } },
    annotations: { readOnlyHint: true },
  },
  { name: "update_compensation", description: "Update pay", annotations: { destructiveHint: false } },
];

describe("mcp tools cache", () => {
  test("round-trips tools for an environment", async () => {
    await writeToolsCache("sandbox", tools, paths);
    const cache = await readToolsCache("sandbox", paths);
    expect(cache?.tools.map((t) => t.name)).toEqual(["list_employees", "update_compensation"]);
    expect(cache?.tools[0]?.annotations?.readOnlyHint).toBe(true);
    expect(cache?.cli_version).toBe(VERSION);
  });

  test("keeps a tool's output schema", async () => {
    await writeToolsCache("sandbox", [{ name: "get_company", outputSchema: { type: "object" } }], paths);
    expect((await readToolsCache("sandbox", paths))?.tools[0]?.outputSchema).toEqual({ type: "object" });
  });

  test("keeps sandbox and production caches separate", async () => {
    await writeToolsCache("sandbox", tools, paths);
    expect(await readToolsCache("production", paths)).toBeUndefined();
    expect(mcpToolsCachePath("sandbox", paths)).not.toBe(mcpToolsCachePath("production", paths));
  });

  test("returns undefined when no cache has been written", async () => {
    expect(await readToolsCache("production", paths)).toBeUndefined();
  });

  test("treats a cache written by a different CLI version as stale", async () => {
    await writeToolsCache("sandbox", tools, paths);
    const file = mcpToolsCachePath("sandbox", paths);
    const raw = JSON.parse(await readFile(file, "utf8"));
    await writeFile(file, JSON.stringify({ ...raw, cli_version: "0.0.0-other" }));
    expect(await readToolsCache("sandbox", paths)).toBeUndefined();
  });

  test("treats a corrupt cache file as missing instead of throwing", async () => {
    await writeToolsCache("sandbox", tools, paths);
    await writeFile(mcpToolsCachePath("sandbox", paths), "{not json");
    expect(await readToolsCache("sandbox", paths)).toBeUndefined();
  });

  test("drops malformed tool entries and non-boolean annotation values", async () => {
    const file = mcpToolsCachePath("sandbox", paths);
    await writeToolsCache("sandbox", [], paths);
    await writeFile(
      file,
      JSON.stringify({
        cli_version: VERSION,
        fetched_at: "2026-01-01T00:00:00.000Z",
        tools: [
          { name: "ok_tool", annotations: { readOnlyHint: "yes", destructiveHint: true } },
          { description: "no name" },
          "nope",
        ],
      }),
    );
    const cache = await readToolsCache("sandbox", paths);
    expect(cache?.tools).toHaveLength(1);
    expect(cache?.tools[0]?.annotations).toEqual({ destructiveHint: true });
  });

  test("treats a cache with an unparseable fetched_at as missing", async () => {
    await writeFile(
      mcpToolsCachePath("sandbox", paths),
      JSON.stringify({ cli_version: VERSION, fetched_at: "whenever", tools: [{ name: "a" }] }),
    );
    expect(await readToolsCache("sandbox", paths)).toBeUndefined();
  });

  test("a cache is stale after a day", () => {
    const cache = buildToolsCache([], new Date("2026-01-01T00:00:00Z"));
    expect(isToolsCacheStale(cache, new Date("2026-01-01T23:00:00Z"))).toBe(false);
    expect(isToolsCacheStale(cache, new Date("2026-01-02T01:00:00Z"))).toBe(true);
  });

  test("a cache dated in the future is stale", () => {
    const cache = buildToolsCache([], new Date("2026-01-02T00:00:00Z"));
    expect(isToolsCacheStale(cache, new Date("2026-01-01T23:00:00Z"))).toBe(true);
  });

  test("writes the file owner-only", async () => {
    await writeToolsCache("sandbox", tools, paths);
    const mode = (await stat(mcpToolsCachePath("sandbox", paths))).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  test("clear removes only the named environment", async () => {
    await writeToolsCache("sandbox", tools, paths);
    await writeToolsCache("production", tools, paths);
    await clearToolsCache("sandbox", paths);
    expect(await readToolsCache("sandbox", paths)).toBeUndefined();
    expect(await readToolsCache("production", paths)).toBeDefined();
  });

  test("clear is a no-op when nothing is cached", async () => {
    await clearToolsCache("sandbox", paths);
  });
});
