import { describe, expect, test } from "bun:test";
import { kvLines, listTable, table } from "./human.ts";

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

  test("falls back to pretty JSON for a body that isn't an array", () => {
    expect(listTable({ error: "odd" }, headers, toRow, "none")).toBe(JSON.stringify({ error: "odd" }, null, 2));
    expect(listTable(null, headers, toRow, "none")).toBe("");
    expect(listTable("plain text", headers, toRow, "none")).toBe("plain text");
  });
});
