import { promises as fs } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "..");

describe("Round 13 / Batch 14 fixes", () => {
  it("P2-1: team-library.ts 的 indexEnv 使用 gitEnv 构造，不再直接展开 process.env", async () => {
    const src = await fs.readFile(path.join(ROOT, "src/lib/server/team-library.ts"), "utf-8");
    expect(src).toContain("const indexEnv = gitEnv({ GIT_INDEX_FILE: indexFile });");
    expect(src).not.toContain("{ ...process.env, GIT_INDEX_FILE: indexFile }");
  });

  it("P2-2 & P2-3: TaskLaunchForm 切未配凭据 Provider 清空模型、具备 submittingRef 防重入、加载态禁用启动且激活后回填 REQ-ID", async () => {
    const src = await fs.readFile(
      path.join(ROOT, "src/components/tasks/task-launch-form.tsx"),
      "utf-8",
    );
    expect(src).toContain("const submittingRef = useRef(false);");
    expect(src).toContain("if (submittingRef.current || submitting) return;");
    expect(src).toContain('if (settingsPhase === "loading") return;');
    expect(src).toContain("submittingRef.current = true;");
    expect(src).toContain("submittingRef.current = false;");
    expect(src).toContain("setReqId(activated.reqId);");
    expect(src).toContain("setWantActivate(false);");
    expect(src).toContain('disabled={submitting || settingsPhase === "loading"}');
    // 无凭据分支也会调用 fetchModels({ apiKey: "", provider: ... }) 触发 useModels abort + 清空列表
    expect(src).toContain('{ apiKey: "", provider: providerId }');
    expect(src).toContain('{ apiKey: "", provider: nextId }');
  });

  it("P3-1: card-action.ts 的 handleEndChatAction 与 handleEndAllAction 具备同步防重入占位", async () => {
    const src = await fs.readFile(
      path.join(ROOT, "src/lib/server/feishu-bridge/card-action.ts"),
      "utf-8",
    );
    expect(src).toContain("if (!claimRetry(`end_chat:${messageId}:${value.taskId}`)) return;");
    expect(src).toContain("if (messageId && !claimRetry(`end_all:${messageId}`)) return;");
  });

  it("P3-2: ConversationComposer 顶边拖柄包裹 setPointerCapture、监听 lostpointercapture 且卸载时清理", async () => {
    const src = await fs.readFile(
      path.join(ROOT, "src/components/conversation-composer.tsx"),
      "utf-8",
    );
    expect(src).toContain("const dragCleanupRef = useRef<(() => void) | null>(null);");
    expect(src).toContain("dragCleanupRef.current?.();");
    expect(src).toMatch(/try\s*\{\s*handle\.setPointerCapture\(e\.pointerId\);\s*\}\s*catch/);
    expect(src).toContain('handle.addEventListener("lostpointercapture", finish);');
    expect(src).toContain('handle.removeEventListener("lostpointercapture", finish);');
  });

  it("P3-3: TaskAttentionWatcher 通知点击跳转对 taskId 做非空校验与 encodeURIComponent 编码", async () => {
    const src = await fs.readFile(
      path.join(ROOT, "src/components/task-attention-watcher.tsx"),
      "utf-8",
    );
    expect(src).toContain("const id = typeof taskId === \"string\" ? taskId.trim() : \"\";");
    expect(src).toContain("if (!id) return;");
    expect(src).toContain("router.push(`/tasks/${encodeURIComponent(id)}`)");
  });
});
