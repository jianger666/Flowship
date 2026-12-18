/**
 * Round 8 Batch 9 回归测试：
 * 1. mcp-oauth 全局锁 Map 在任务完成后按引用回收，不常驻已 settle 的 Promise
 * 2. Antigravity 模型 ID 手填框回车判 IME 组合态
 * 3. MediaPlayerDock 字幕请求支持 AbortController 取消，且快捷键仅在聚焦或全屏时激活（不靠 hover 劫持）
 * 4. StreamOutlineRail Escape 关闭判 IME 组合态
 * 5. useConversationComposer 全局 Cmd/Ctrl+J 判 defaultPrevented 与 IME 组合态
 */
import { readFileSync } from "node:fs";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "..");
const TMP_ROOT = path.join(os.tmpdir(), `fe-r8-b9-${Date.now()}`);
process.env.FLOWSHIP_DATA_DIR = TMP_ROOT;

import { clearMcpOAuth } from "@/lib/server/mcp-oauth";

const readSrc = (rel: string): string =>
  readFileSync(path.join(ROOT, rel), "utf-8");

const getLockMap = (): Map<string, Promise<void>> | undefined =>
  (globalThis as Record<string, unknown>).__flowshipMcpOAuthLocksV1__ as
    | Map<string, Promise<void>>
    | undefined;

beforeAll(async () => {
  await fs.mkdir(path.join(TMP_ROOT, "mcp-oauth"), { recursive: true });
});

afterAll(async () => {
  await fs.rm(TMP_ROOT, { recursive: true, force: true });
});

describe("Round 8 Batch 9 — 服务端锁回收与前端键盘/IME 交互收口", () => {
  it("mcp-oauth withServerLock：单次与并发调用 settle 后均从全局锁 Map 回收", async () => {
    await clearMcpOAuth("batch9-single");
    // finally 回调在微任务里执行，等一轮微任务后再断言
    await Promise.resolve();
    expect(getLockMap()?.has("batch9-single")).toBe(false);

    await Promise.all([
      clearMcpOAuth("batch9-concurrent"),
      clearMcpOAuth("batch9-concurrent"),
      clearMcpOAuth("batch9-concurrent"),
    ]);
    await Promise.resolve();
    expect(getLockMap()?.has("batch9-concurrent")).toBe(false);
  });

  it("antigravity-card.tsx：模型 ID 输入框 Enter 守卫 IME 组合态", () => {
    const src = readSrc("src/components/settings/antigravity-card.tsx");
    expect(src).toContain('import { isImeComposing } from "@/lib/ime"');
    expect(src).toMatch(
      /if\s*\(\s*e\.key\s*===\s*"Enter"\s*&&\s*!isImeComposing\(e\)\s*\)/,
    );
  });

  it("media-player-dock.tsx：字幕 fetch 带 AbortController 且快捷键不再由 hover 触发", () => {
    const src = readSrc("src/components/media/media-player-dock.tsx");
    expect(src).toMatch(
      /const controller = new AbortController\(\);[\s\S]*fetch\(localMediaSubtitlesUrl\(path\),[\s\S]*signal:\s*controller\.signal[\s\S]*controller\.abort\(\);/,
    );
    expect(src).not.toContain("hoverRef");
    expect(src).toContain(
      "return isFullscreen || root.contains(document.activeElement);",
    );
  });

  it("stream-outline-rail.tsx：Escape 关闭前先判 IME 组合态", () => {
    const src = readSrc("src/components/tasks/stream-outline-rail.tsx");
    expect(src).toContain('import { isImeComposing } from "@/lib/ime"');
    expect(src).toMatch(
      /if\s*\(\s*isImeComposing\(e\)\s*\)\s*return;\s*\n\s*if\s*\(\s*e\.key\s*!==\s*"Escape"\s*\|\|\s*!open\s*\)\s*return;/,
    );
  });

  it("use-conversation-composer.ts：全局 Cmd/Ctrl+J 守卫 defaultPrevented 与 IME 组合态", () => {
    const src = readSrc("src/hooks/use-conversation-composer.ts");
    expect(src).toContain('import { isImeComposing } from "@/lib/ime"');
    expect(src).toMatch(
      /if\s*\(\s*e\.defaultPrevented\s*\|\|\s*isImeComposing\(e\)\s*\)\s*return;\s*\n\s*if\s*\(\s*!isModCombo\(e,\s*"j"\)\s*\)\s*return;/,
    );
  });
});
