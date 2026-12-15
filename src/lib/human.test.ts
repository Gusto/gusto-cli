import { describe, expect, test } from "bun:test";
import { cell, kvLines, listTable, table } from "./human.ts";

describe("kvLines", () => {
  test("aligns values to the widest key with a two-space gutter", () => {
    expect(
      kvLines([
        ["Name", "Acme"],
        ["Tier", "plus"],
      ]),
    ).toBe("Name  Acme\nTier  plus");
  });

  test("drops pairs whose value is null or undefined", () => {
    expect(
      kvLines([
        ["Name", "Acme"],
        ["EIN", null],
        ["Entity", undefined],
      ]),
    ).toBe("Name  Acme");
  });

  test("widens the gutter only against the keys that are actually shown", () => {
    // "Entity type" is dropped, so alignment is computed from "Name" alone.
    expect(
      kvLines([
        ["Name", "Acme"],
        ["Entity type", null],
      ]),
    ).toBe("Name  Acme");
  });

  test("returns an empty string when every value is missing", () => {
    expect(
      kvLines([
        ["Name", null],
        ["EIN", undefined],
      ]),
    ).toBe("");
  });
});

describe("table", () => {
  test("renders a header row and pads columns to their widest cell", () => {
    expect(
      table(
        ["UUID", "Frequency"],
        [
          ["ps-1", "every_other_week"],
          ["ps-2", "monthly"],
        ],
      ),
    ).toBe(["UUID  Frequency", "ps-1  every_other_week", "ps-2  monthly"].join("\n"));
  });

  test("renders null/undefined cells as blanks and trims trailing space", () => {
    expect(table(["UUID", "Anchor"], [["ps-1", null]])).toBe("UUID  Anchor\nps-1");
  });

  test("returns an empty string when there are no rows", () => {
    expect(table(["UUID", "Frequency"], [])).toBe("");
  });
});

describe("cell", () => {
  test("blanks null, undefined and empty strings", () => {
    expect(cell(null)).toBeNull();
    expect(cell(undefined)).toBeNull();
    expect(cell("")).toBeNull();
  });

  test("stringifies numbers and booleans", () => {
    expect(cell(12.5)).toBe("12.5");
    expect(cell(false)).toBe("false");
  });

  test("renders objects and arrays as compact JSON", () => {
    expect(cell({ title: "Ops" })).toBe('{"title":"Ops"}');
    expect(cell(["a", "b"])).toBe('["a","b"]');
  });

  test("collapses newlines, tabs and space runs to one space", () => {
    expect(cell("Line one\n\tline   two\r\n")).toBe("Line one line two");
  });

  test("replaces terminal escape and other control characters with a space", () => {
    expect(cell("\x1b[31mRed\x1b[0m\x07\x00\x7f\x9b")).toBe("[31mRed [0m");
  });

  test("keeps the word break a control character stood in for, without doubling spaces", () => {
    expect(cell("Ana\x1fMaria")).toBe("Ana Maria");
    expect(cell("Acme \x00 Corp")).toBe("Acme Corp");
  });

  test("strips bidi overrides and invisible format characters", () => {
    expect(cell("\u202eAlex\u202c")).toBe("Alex");
    expect(cell("Al\u200bex\u2066\u2069\u200e\u00ad\ufeff\u{e0041}")).toBe("Alex");
  });

  test("keeps zero-width joiners so emoji sequences survive", () => {
    expect(cell("\u{1f469}\u200d\u{1f4bb}")).toBe("\u{1f469}\u200d\u{1f4bb}");
  });

  test("blanks a value that is only whitespace or control characters", () => {
    expect(cell(" \n\x1b ")).toBeNull();
  });
});

describe("listTable", () => {
  const headers = ["Name", "UUID"];
  const toRow = (item: Record<string, unknown>) => [item.name, item.uuid];

  test("renders one row per object entry and stringifies non-string cells", () => {
    expect(listTable([{ name: "Acme", uuid: 7 }], headers, toRow, "none")).toBe("Name  UUID\nAcme  7");
  });

  test("skips non-object entries and renders the empty text when nothing is left", () => {
    expect(listTable([], headers, toRow, "none")).toBe("none");
    expect(listTable([null, "x", [1]], headers, toRow, "none")).toBe("none");
  });

  test("blanks null, undefined and empty-string cells", () => {
    expect(listTable([{ name: "", uuid: "u-1" }], headers, toRow, "none")).toBe("Name  UUID\n      u-1");
  });

  test("keeps rows aligned when a value carries newlines or escape sequences", () => {
    expect(
      listTable(
        [
          { name: "Acme\nCorp\x1b[2J", uuid: "u-1" },
          { name: "B", uuid: "u-2" },
        ],
        headers,
        toRow,
        "none",
      ),
    ).toBe(["Name           UUID", "Acme Corp [2J  u-1", "B              u-2"].join("\n"));
  });

  test("renders object and array cells as compact JSON", () => {
    expect(listTable([{ name: { first: "A" }, uuid: [1, 2] }], headers, toRow, "none")).toBe(
      'Name           UUID\n{"first":"A"}  [1,2]',
    );
  });

  test("falls back to pretty JSON for a body that isn't an array", () => {
    expect(listTable({ error: "odd" }, headers, toRow, "none")).toBe(JSON.stringify({ error: "odd" }, null, 2));
    expect(listTable(null, headers, toRow, "none")).toBe("");
    expect(listTable("plain text", headers, toRow, "none")).toBe("plain text");
  });
});
