import { promises as fs } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { imageKeysFromPayloads, shortStableHash } from "@/lib/chat-payload-fingerprint";
import { isImeComposing } from "@/lib/ime";
import { writeSettingsFileAtomic } from "@/lib/server/settings-fs";
import { computeCurrentActiveMcpConfigSig } from "@/lib/server/chat-runner";

const readSrc = (rel: string) =>
  fs.readFile(path.join(process.cwd(), rel), "utf-8");

describe("audit-v1.11.5 Batch 5 regressions", () => {
  it("#8 drop handler routes non-image files to path callback and drag overlay matches capability", async () => {
    const attachSrc = await readSrc("src/hooks/use-image-attach.ts");
    expect(attachSrc).toContain("onDropNonImageFiles");
    expect(attachSrc).toContain("仅支持拖拽图片，已跳过");
    const richInputSrc = await readSrc("src/components/rich-input.tsx");
    expect(richInputSrc).toContain("松开以附图片或文件");
    expect(richInputSrc).toContain("松开以附图片");
  });

  it("#9 image attach enforces remaining quota before reading and fingerprint caches content hash", async () => {
    const attachSrc = await readSrc("src/hooks/use-image-attach.ts");
    expect(attachSrc).toContain("remainingAtStart");
    expect(attachSrc).toContain("skippedByLimit");

    const data = "A".repeat(1024);
    const expectedHash = shortStableHash(data);
    const k1 = imageKeysFromPayloads([{ data, mimeType: "image/png", filename: "shot.png" }]);
    const k2 = imageKeysFromPayloads([
      { data, mimeType: "image/png", filename: "shot.png", contentHash: expectedHash },
    ]);
    expect(k1).toEqual(k2);
    expect(k1[0]).toContain(expectedHash);
  });

  it("#10 event-stream avoids allocating unused withPending array during streamingText frames", async () => {
    const src = await readSrc("src/components/tasks/event-stream.tsx");
    const streamIdx = src.indexOf("if (streamingText) {");
    const withPendingIdx = src.indexOf("const withPending: RenderItem[]");
    expect(streamIdx).toBeGreaterThan(0);
    expect(withPendingIdx).toBeGreaterThan(streamIdx);
    expect(src).toMatch(/pendingItems\.length === 0 \? (?:\[\.\.\.flow\]|flow) : \[\.\.\.flow, \.\.\.pendingItems\]/);
  });

  it("#11 composer-editor uses unified isImeComposing for arrow history and double-Esc", async () => {
    const src = await readSrc("src/components/composer-editor.tsx");
    expect(src).not.toContain("if (event?.isComposing)");
    expect(src).not.toContain("!e.nativeEvent.isComposing");
    expect(src).toContain("!isImeComposing(e.nativeEvent)");
    expect(isImeComposing({ isComposing: false, keyCode: 229 })).toBe(true);
    expect(isImeComposing({ isComposing: false, keyCode: 27 })).toBe(false);
  });

  it("#15 image-preview traps Tab focus and global-shortcuts yields when modal dialog is open", async () => {
    const previewSrc = await readSrc("src/components/ui/image-preview.tsx");
    expect(previewSrc).toContain('if (e.key !== "Tab" || !root) return;');
    const shortcutsSrc = await readSrc("src/components/global-shortcuts.tsx");
    expect(shortcutsSrc).toContain("e.defaultPrevented");
    expect(shortcutsSrc).toContain('[role="dialog"][aria-modal="true"]');
  });

  it("#16 app-header keeps ModeSwitch in flex flow on narrow viewports and centered on >= sm", async () => {
    const headerSrc = await readSrc("src/components/app-header.tsx");
    expect(headerSrc).toContain("sm:absolute sm:left-1/2");
    expect(headerSrc).toContain("mx-auto shrink-0");
    // Windows 右上角窗口控制按钮预留间距不得被 sm:pr-* 覆盖
    expect(headerSrc).toMatch(/isWin\s*\?\s*"pr-3[468]"\s*:\s*"pr-2 sm:pr-4"/);
  });

  it("#20 use-overlay-cover reconciles coveredNow vs want with bounded backoff retries and cleanup", async () => {
    const src = await readSrc("src/components/browser/use-overlay-cover.ts");
    expect(src).toContain("MAX_COVER_RETRIES");
    expect(src).toContain("clearRetryTimer()");
    expect(src).toContain('action !== "none" || coveredNow !== want');
  });

  it("#21 media-player-dock yields slider arrow keys and button Space/Enter to focused controls", async () => {
    const src = await readSrc("src/components/media/media-player-dock.tsx");
    expect(src).toContain("shouldYieldToFocusedControl");
    expect(src).toContain('t.getAttribute("role") === "slider"');
    expect(src).toContain('isButton && (key === " " || key === "Enter")');
  });

  it("#22 diagnostics & data-transfer separate export success from clipboard copy failures", async () => {
    const diagSrc = await readSrc("src/components/settings/diagnostics-button.tsx");
    expect(diagSrc).toContain("诊断包已导出（路径未自动复制）");
    expect(diagSrc).toContain('label: "复制路径"');
    const transferSrc = await readSrc("src/components/settings/data-transfer-card.tsx");
    expect(transferSrc).toContain("路径未自动复制）");
    expect(transferSrc).toContain('label: "复制路径"');
  });

  it("#26 chat-mcp-picker surfaces read errors with retry and points empty state to Flowship", async () => {
    const src = await readSrc("src/components/tasks/chat-mcp-picker.tsx");
    expect(src).toContain("error: mcpError");
    expect(src).toContain("读取 MCP 配置失败");
    expect(src).toContain("尚未配置 Flowship MCP server");
    expect(src).not.toContain("~/.cursor/mcp.json");
  });

  it("#27 computeCurrentActiveMcpConfigSig tracks active MCP server set without exposing secrets", async () => {
    await writeSettingsFileAtomic({
      mcpServers: {
        alpha: { command: "node", args: ["alpha.js"], env: { TOKEN: "SECRET_1" } },
        beta: { command: "npx", args: ["-y", "beta-mcp"], env: { API_KEY: "SECRET_2" } },
      },
    });
    const sig1 = computeCurrentActiveMcpConfigSig([]);
    expect(sig1).toBeTruthy();
    expect(sig1).not.toContain("SECRET_1");
    expect(sig1).not.toContain("SECRET_2");

    // 仅禁用名单不变但新增服务器 → 签名必须变化
    await writeSettingsFileAtomic({
      mcpServers: {
        alpha: { command: "node", args: ["alpha.js"], env: { TOKEN: "SECRET_1" } },
        beta: { command: "npx", args: ["-y", "beta-mcp"], env: { API_KEY: "SECRET_2" } },
        gamma: { command: "node", args: ["gamma.js"] },
      },
    });
    const sig2 = computeCurrentActiveMcpConfigSig([]);
    expect(sig2).not.toBe(sig1);

    // 禁用 gamma 后回到与 sig1 等价的生效集合
    const sig3 = computeCurrentActiveMcpConfigSig(["gamma"]);
    expect(sig3).toBe(sig1);
  });

  it("#28 provider-usage-popover renders refresh error even when usage snapshot has empty groups", async () => {
    const src = await readSrc("src/components/ui/provider-usage-popover.tsx");
    const emptyHintIdx = src.indexOf("暂无可展示的额度数据");
    const refreshErrIdx = src.indexOf("刷新失败：{error}");
    expect(emptyHintIdx).toBeGreaterThan(0);
    expect(refreshErrIdx).toBeGreaterThan(emptyHintIdx);
  });

  it("#51 electron main.js reveals main window and closes splash on cold-start deep link", async () => {
    const src = await readSrc("electron-app/main.js");
    expect(src).toContain('revealMainWindow("deep-link")');
  });
});
