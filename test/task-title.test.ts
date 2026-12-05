import assert from "node:assert/strict";
import { test } from "node:test";
import { taskTitle } from "../server/task-title";

test("uses the first meaningful clause without Markdown or link destinations", () => {
  assert.equal(taskTitle("\n- **排查订单同步失败**，重点检查重试日志", "12345678"), "A2A · 排查订单同步失败");
  assert.equal(taskTitle("[spec](https://example.org/spec)\n### Fix v1.2 exports. Add tests.", "12345678"),
    "A2A · Fix v1.2 exports");
});

test("falls back to the context ID for empty, link-only and code-only input", () => {
  const contextId = "1a2b3c4d-2345";
  for (const input of [" ", "<https://example.org/spec>", "~~~js\nconst result = 1;\n~~~"]) {
    assert.equal(taskTitle(input, contextId), "A2A · 1a2b3c4d");
  }
});

test("bounds the full title length without splitting Unicode code points", () => {
  const title = taskTitle("修复导出".repeat(10) + "🚀后续说明", "12345678");
  assert.equal(Array.from(title).length, 48);
  assert.ok(title.endsWith("🚀…"));
});
