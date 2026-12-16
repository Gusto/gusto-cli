// Generic text-rendering helpers for `--human` output: aligned key-value blocks and
// simple columnar tables. Kept color-agnostic, with no dependencies beyond the output module, so command renderers
// can compose them; callers decide section titles, ordering, and which fields to show.

import { formatHuman } from "./output.ts";

type Cell = string | null | undefined;

/** Render aligned `key  value` lines, dropping any pair whose value is null/undefined.
 * Keys are padded to the widest *shown* key so values line up. Returns "" if nothing shows. */
export function kvLines(pairs: [string, Cell][]): string {
  const shown = pairs.filter((p): p is [string, string] => p[1] !== null && p[1] !== undefined);
  if (shown.length === 0) return "";
  const width = Math.max(...shown.map(([k]) => k.length));
  return shown.map(([k, v]) => `${k.padEnd(width)}  ${v}`).join("\n");
}

/** Render a header row plus one line per row, each column padded to its widest cell.
 * Null/undefined cells render blank; trailing whitespace is trimmed. Returns "" for no rows. */
export function table(headers: string[], rows: Cell[][]): string {
  if (rows.length === 0) return "";
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  const line = (cells: Cell[]): string =>
    cells
      .map((c, i) => (c ?? "").padEnd(widths[i] ?? 0))
      .join("  ")
      .trimEnd();
  return [line(headers), ...rows.map(line)].join("\n");
}

// Bidi overrides and isolates, plus invisible format characters that let two values look
// identical. ZWJ (U+200D) and ZWNJ (U+200C) stay: emoji sequences and some scripts need them.
const INVISIBLE_CHARS =
  /[\u00ad\u061c\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff\u{e0000}-\u{e007f}]/gu;

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\x00-\x1f\x7f-\x9f]/g;

/** Coerce an untrusted API value to a single-line table cell. Null, undefined and "" render blank;
 * objects and arrays render as compact JSON. Control characters become a space, whitespace runs
 * collapse to one space, and bidi and invisible format characters are dropped, so a value can't
 * break row alignment, reorder a row, pass for a different value or reach the terminal as an
 * escape sequence. */
export function cell(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  const text = typeof value === "object" ? JSON.stringify(value) : String(value);
  const clean = text.replace(INVISIBLE_CHARS, "").replace(CONTROL_CHARS, " ").replace(/\s+/g, " ").trim();
  return clean === "" ? null : clean;
}

/** Render a list response as a table, one row per object entry, with every cell passed through
 * `cell`. An empty list renders `emptyText`; a body that isn't an array gets the same output a
 * command without a renderer gets. */
export function listTable(
  data: unknown,
  headers: string[],
  toRow: (item: Record<string, unknown>) => unknown[],
  emptyText: string,
): string {
  if (!Array.isArray(data)) return formatHuman(data);
  const items = data.filter(
    (d): d is Record<string, unknown> => typeof d === "object" && d !== null && !Array.isArray(d),
  );
  if (items.length === 0) return emptyText;
  return table(
    headers,
    items.map((item) => toRow(item).map(cell)),
  );
}
