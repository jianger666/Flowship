import { describe, expect, it } from "vitest";
import { readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";

import { AgyRunAdapter } from "@/lib/server/antigravity-agent-backend";
import { gitEnv } from "@/lib/server/git-exec";
import { readMetaRaw, taskDir } from "@/lib/server/task-fs-core";
import {
  commitDerivedChatTitle,
  createTask,
  deleteTask,
  getTask,
  updateTaskFields,
} from "@/lib/server/task-fs";
import { summarizeUrlForLog } from "../electron-app/external-url.mjs";

const REPO_ROOT = path.resolve(__dirname, "..");
const readSrc = (rel: string) => readFileSync(path.join(REPO_ROOT, rel), "utf-8");

describe("audit v1.11.5 Batch 1 回归测试", () => {
  describe("#3 AgyRunAdapter 状态变化监听", () => {
    it("提供 status 字段与 onDidChangeStatus，结束时触发一次并清理监听", async () => {
      const adapter = new AgyRunAdapter({ onCancel: () => {} });
      expect(adapter.status).toBe("running");

      const seen: string[] = [];
      const unsub = adapter.onDidChangeStatus((s) => seen.push(s));
      expect(typeof unsub).toBe("function");

      adapter.onAcpUpdate({ sessionUpdate: "agent_message_chunk", text: "ok" });
      adapter.onProcessExit(0, "");
      expect(adapter.status).toBe("finished");
      expect(seen).toEqual(["finished"]);

      // 重复结束不再触发
      adapter.onProcessExit(0, "");
      expect(seen).toEqual(["finished"]);

      // 已结束后再注册立即返回空退订函数且不触发
      const late: string[] = [];
      const lateUnsub = adapter.onDidChangeStatus((s) => late.push(s));
      lateUnsub();
      expect(late).toEqual([]);
    });

    it("报错与取消分别广播 error / cancelled，退订后不再收到通知", async () => {
      const a1 = new AgyRunAdapter({ onCancel: () => {}, cancelGraceMs: 10 });
      const s1: string[] = [];
      const unsub = a1.onDidChangeStatus((s) => s1.push(s));
      unsub();
      a1.onError("boom");
      expect(a1.status).toBe("error");
      expect(s1).toEqual([]);

      const a2 = new AgyRunAdapter({ onCancel: () => {}, cancelGraceMs: 10 });
      const s2: string[] = [];
      a2.onDidChangeStatus((s) => s2.push(s));
      a2.onError("boom");
      expect(s2).toEqual(["error"]);

      const a3 = new AgyRunAdapter({ onCancel: () => {}, cancelGraceMs: 10 });
      const s3: string[] = [];
      a3.onDidChangeStatus((s) => s3.push(s));
      await a3.cancel();
      await a3.wait();
      expect(a3.status).toBe("cancelled");
      expect(s3).toEqual(["cancelled"]);
    });
  });

  describe("#4 gitEnv 固定 C locale 且 team-library 按 ls-remote 退出码探测数据分支", () => {
    it("gitEnv 默认注入 LC_MESSAGES=C 与 LANGUAGE=C，且允许 extra 显式覆盖", () => {
      const env = gitEnv();
      expect(env.LC_MESSAGES).toBe("C");
      expect(env.LANGUAGE).toBe("C");

      const overridden = gitEnv({ LC_MESSAGES: "zh_CN.UTF-8" });
      expect(overridden.LC_MESSAGES).toBe("zh_CN.UTF-8");
    });

    it("fetchDataBranch 先用 ls-remote --exit-code 探测远端分支存在性", () => {
      const src = readSrc("src/lib/server/team-library.ts");
      expect(src).toMatch(/ls-remote[\s\S]*--exit-code[\s\S]*--heads/);
      expect(src).toContain("probe.exitCode === 2");
    });
  });

  describe("#36 Electron 主进程拒绝日志 URL 脱敏", () => {
    it("summarizeUrlForLog 剥离 userinfo / path / query / hash 与非 http 载荷", () => {
      const httpsWithCreds = ["https:", "", "user:secret@host.local:8443", "a", "b?token=xyz#frag"].join("/");
      const expectedHttps = ["https:", "", "host.local:8443"].join("/");
      expect(summarizeUrlForLog(httpsWithCreds)).toBe(expectedHttps);

      const localHttp = ["http:", "", "127.0.0.1:8876", "api", "secret?k=1"].join("/");
      const expectedLocal = ["http:", "", "127.0.0.1:8876"].join("/");
      expect(summarizeUrlForLog(localHttp)).toBe(expectedLocal);

      const fileUrl = ["file:", "", "", "Users", "alice", "private", "key.pem"].join("/");
      expect(summarizeUrlForLog(fileUrl)).toBe("protocol=file:");

      const mailtoUrl = "mailto:" + "a@b.local?body=sensitive";
      expect(summarizeUrlForLog(mailtoUrl)).toBe("protocol=mailto:");

      expect(summarizeUrlForLog("not a url secret-token")).toBe("(unparseable len=22)");
      expect(summarizeUrlForLog("")).toBe("(empty)");
    });

    it("electron-app/main.js 拒绝日志统一使用 summarizeUrlForLog", () => {
      const src = readSrc("electron-app/main.js");
      expect(src).toContain("summarizeUrlForLog");
      expect(src).not.toMatch(/拒绝[^\n]*\.slice\(0,\s*80\)/);
      expect(src).not.toMatch(/无法解析 URL：\$\{String\(url\)\.slice/);
    });
  });

  describe("#49 readMetaRaw 损坏 JSON 报错不回显原文", () => {
    it("meta.json 损坏时抛出错误不包含文件原始内容", async () => {
      const id = `corrupt_meta_test_${Date.now()}`;
      const dir = taskDir(id);
      mkdirSync(dir, { recursive: true });
      try {
        writeFileSync(
          path.join(dir, "meta.json"),
          '{"secret":"TOP_SECRET_VALUE_987654", broken',
          "utf-8",
        );
        await expect(readMetaRaw(id)).rejects.toThrow(/meta\.json 解析失败/);
        try {
          await readMetaRaw(id);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          expect(msg).not.toContain("TOP_SECRET_VALUE_987654");
          expect(msg).not.toContain("前 200 字符");
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe("#50 首条消息派生标题原子提交（不覆盖手动改名）", () => {
    it("占位标题且 titleAutoPending=true 时原子改名；手动改名后绝不覆盖", async () => {
      const task1 = await createTask({
        mode: "chat",
        title: "对话 · 10:00",
        repoPaths: [],
      });
      try {
        const renamed = await commitDerivedChatTitle(task1.id, "派生的新标题");
        expect(renamed?.title).toBe("派生的新标题");
        expect(renamed?.titleAutoPending).toBeUndefined();
      } finally {
        await deleteTask(task1.id).catch(() => {});
      }

      const task2 = await createTask({
        mode: "chat",
        title: "对话 · 10:01",
        repoPaths: [],
      });
      try {
        await updateTaskFields(task2.id, { title: "用户手动改名", titleAutoPending: false });
        const skipped = await commitDerivedChatTitle(task2.id, "不应覆盖");
        expect(skipped).toBeNull();
        const latest = await getTask(task2.id);
        expect(latest?.title).toBe("用户手动改名");
      } finally {
        await deleteTask(task2.id).catch(() => {});
      }
    });
  });

  describe("#7 / #12-#14 / #17-#19 前端交互与状态一致性契约", () => {
    it("#7 slash-skills 暴露 loading/error/retry 并在菜单内提供失败重试", () => {
      const src = readSrc("src/components/slash-skills.tsx");
      expect(src).toContain("fetchSkillsResult");
      expect(src).toContain('status: "loading" | "ready" | "error"');
      expect(src).toContain("正在加载技能列表…");
      expect(src).toContain("技能列表加载失败");
    });

    it("#12/#13/#14 search-dialog 隔离过期结果、输入区键盘处理与错误重试态", () => {
      const src = readSrc("src/components/search-dialog.tsx");
      expect(src).toContain("resultsQuery");
      expect(src).toContain("searchError");
      expect(src).toContain("retryNonce");
      expect(src).toContain("onKeyDown={onInputKeyDown}");
    });

    it("#17/#18 rules-card 与 custom-action-editor 防旧读取覆盖、防保存中误关", () => {
      const rules = readSrc("src/components/settings/rules-card.tsx");
      expect(rules).toContain("editReqSeqRef");
      expect(rules).toContain("onSave={async (targetName, content)");
      expect(rules).toContain("onOpenChange={(o) => !o && !busy && onClose()}");

      const editor = readSrc("src/components/custom-actions/custom-action-editor.tsx");
      expect(editor).toContain("guardCloseWhileBusy(saving, next, onOpenChange)");
      expect(editor).toContain("disabled={saving}");
    });

    it("#19 advance-dialog 自定义动作拉取失败或加载中时保留选择并阻断误提交", () => {
      const src = readSrc("src/components/tasks/advance-dialog.tsx");
      expect(src).toContain("customActionsError");
      expect(src).toContain("customActionsLoading");
      expect(src).toContain("customActionsRetryNonce");
      expect(src).toMatch(
        /actionType === "custom" &&\s*\(!selectedCustomActionId \|\| customActionsLoading \|\| customActionsError !== null\)/,
      );
    });
  });
});
