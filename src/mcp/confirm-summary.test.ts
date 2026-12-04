import { expect, test } from "vitest";
import { confirmSummary, type ConfirmSummaryInput } from "../index.js";

const schema = { type: "object" } as const;
const read: ConfirmSummaryInput = {
  name: "notes.get", arguments: { id: "n1", fields: ["title"] },
  definition: { title: "Get note", inputSchema: schema, annotations: { readOnlyHint: true } },
};
const write: ConfirmSummaryInput = {
  name: "notes.update", arguments: { noteId: 42, title: "Groceries", pinned: true },
  definition: { title: "Update note", inputSchema: schema, annotations: { destructiveHint: false } },
  risk: "write",
};
const destructive: ConfirmSummaryInput = {
  name: "notes.delete", arguments: { id: "n1" },
  definition: { inputSchema: schema },
};

test("summarizes a read-only call", () => {
  const s = confirmSummary(read, "en");
  expect(s.risk).toBe("read");
  expect(s.target).toEqual({ field: "id", value: "n1" });
  expect(s.text).toBe('Read: Get note (notes.get)\nTarget: id = n1\nDetails: fields = ["title"]');
  expect(confirmSummary(read, "ja").text).toBe('読み取り：Get note (notes.get)\n対象：id = n1\n詳細：fields = ["title"]');
  expect(confirmSummary(read, "zh").text).toBe('读取：Get note (notes.get)\n目标：id = n1\n详情：fields = ["title"]');
});

test("summarizes a write with the target and the changed fields", () => {
  const s = confirmSummary(write, "en");
  expect(s.target).toEqual({ field: "noteId", value: "42" });
  expect(s.changes).toEqual([{ field: "title", value: "Groceries" }, { field: "pinned", value: "true" }]);
  expect(s.text).toBe("Change: Update note (notes.update)\nTarget: noteId = 42\nChanges: title = Groceries, pinned = true");
  expect(confirmSummary(write, "ja").text)
    .toBe("変更：Update note (notes.update)\n対象：noteId = 42\n変更内容：title = Groceries、pinned = true");
  expect(confirmSummary(write, "zh").text)
    .toBe("修改：Update note (notes.update)\n目标：noteId = 42\n修改内容：title = Groceries，pinned = true");
});

test("summarizes a destructive call, deriving the risk from the annotations", () => {
  expect(confirmSummary(destructive, "en").text).toBe("Destructive change: notes.delete\nTarget: id = n1\nChanges: (none)");
  expect(confirmSummary(destructive, "ja").text).toBe("破壊的な変更：notes.delete\n対象：id = n1\n変更内容：なし");
  expect(confirmSummary(destructive, "zh").text).toBe("破坏性修改：notes.delete\n目标：id = n1\n修改内容：无");
});

test("falls back to English for unsupported languages", () => {
  expect(confirmSummary(write, "fr").text).toBe(confirmSummary(write, "en").text);
  expect(confirmSummary(write, "").riskLabel).toBe("Change");
});

test("truncates long values and flattens line breaks", () => {
  const long = "x".repeat(200);
  const s = confirmSummary({ ...write, arguments: { noteId: 1, body: `${long}\nnext` } }, "en");
  expect(s.changes[0]!.value).toBe(`${"x".repeat(79)}…`);
  const short = confirmSummary({ ...write, arguments: { body: "a\nb" } }, "en", { maxValueLength: 10 });
  expect(short.target).toBeUndefined();
  expect(short.changes).toEqual([{ field: "body", value: "a b" }]);
  expect(short.text).toContain("Target: (none)");
});
