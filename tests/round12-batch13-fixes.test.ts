import { promises as fs } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { toLoadableImageSrc } from "@/lib/local-image-src";

const ROOT = path.resolve(import.meta.dirname, "..");

describe("Round 12 / Batch 13 fixes", () => {
  it("P2-1: AdvanceDialog 切换提供方后自动关闭并置灰「续用当前会话」，且切提供方期间阻止关窗", async () => {
    const src = await fs.readFile(
      path.join(ROOT, "src/components/tasks/advance-dialog.tsx"),
      "utf-8",
    );
    expect(src).toMatch(
      /const handleProviderChange = useCallback\([\s\S]*?setReuseSession\(false\);/,
    );
    expect(src).toContain("const busy = submitting || switchingProvider;");
    expect(src).toContain("submitting: busy,");
    expect(src).toContain("checked={providerChanged ? false : reuseSession}");
    expect(src).toContain("disabled={busy || providerChanged}");
    expect(src).toMatch(
      /variant="ghost"\s+onClick=\{\(\) => onOpenChange\(false\)\}\s+disabled=\{busy\}/,
    );
  });

  it("P2-2: CodeViewer 使用 savingRef 同步单飞锁并禁用保存中冲突条按钮", async () => {
    const src = await fs.readFile(
      path.join(ROOT, "src/components/preview/code-viewer.tsx"),
      "utf-8",
    );
    expect(src).toContain("const savingRef = useRef(false);");
    expect(src).toContain("if (savingRef.current) return;");
    expect(src).toContain("savingRef.current = true;");
    expect(src).toContain("savingRef.current = false;");
    expect(src).toContain(
      "<TextButton onClick={onRequestReload} disabled={saving}>放弃我的修改并重新加载</TextButton>",
    );
    expect(src).toContain(
      "<TextButton onClick={() => setConflict(null)} disabled={saving}>稍后处理</TextButton>",
    );
  });

  it("P3-1: MarkdownLink 忽略协议大小写，且仅在 toLoadableImageSrc 非空时渲染灯箱按钮", async () => {
    const src = await fs.readFile(
      path.join(ROOT, "src/components/markdown-link.tsx"),
      "utf-8",
    );
    expect(src).toContain("const CLICKABLE = /^https?:\\/\\//i;");
    expect(src).toMatch(
      /const src = toLoadableImageSrc\(href\);\s*if \(src\) \{/,
    );
    // 百分号编码后的 UNC 路径会被 toLoadableImageSrc 拦截返回空串，不会落入空白灯箱
    expect(toLoadableImageSrc("file:///%2F%2Fhost/share/a.png")).toBe("");
  });

  it("P3-2: WorkspaceActions 具备 start/stop 同步防重入与 initSettings 卸载取消保护", async () => {
    const src = await fs.readFile(
      path.join(ROOT, "src/components/tasks/workspace-actions.tsx"),
      "utf-8",
    );
    expect(src).toMatch(
      /let cancelled = false;\s*void initSettings\(\)\.then\(\(\) => \{\s*if \(cancelled\) return;/,
    );
    expect(src).toMatch(
      /const start = async \(repoPath: string\) => \{\s*if \(pendingRef\.current\.has\(repoPath\)\) return;/,
    );
    expect(src).toMatch(
      /const stop = async \(repoPath: string\) => \{\s*if \(pendingRef\.current\.has\(repoPath\)\) return;/,
    );
  });
});
