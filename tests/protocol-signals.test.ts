/**
 * 协议信号 ↔ prompt 模板一致性测试（V0.6.27）
 *
 * 防的事故：信号常量改了 / 加了、prompt 里教 agent 的字面量没同步（或反之）——
 * agent 按旧文档解析、拿到结果却不认识。历史真实案例：INTERNAL_ERROR 在 grep 终态
 * 列表里、_super.md 却没教过 agent 这个头。
 *
 * 还顺带对账 prompt 模板占位符：模板里 {{xxx}} 出现但渲染端没供值 →
 * 渲染成「（未提供）」混进 prompt、这类漏配在运行时无报错、只能测试期抓。
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  SIGNALS,
  SIGNAL_PREFIXES,
  buildNextActionHead,
} from "@/lib/protocol-signals";
import { askSubmittedText, mapSubmitWorkNotifyToToolText } from "@/lib/server/flowship-tools";

const promptsDir = path.resolve(import.meta.dirname, "..", "prompts");
const superMd = readFileSync(path.join(promptsDir, "_super.md"), "utf-8");

describe("信号常量 ↔ _super.md 一致性", () => {
  it("agent 面向的固定信号、_super.md 都要教（字面量出现）", () => {
    // V0.13.x：send 消息头（用户回复 / 统一消息 / NEXT_ACTION 前缀）+ 附件段头
    const agentFacing = [
      SIGNALS.USER_REPLY,
      SIGNALS.USER_MESSAGE,
      SIGNALS.ATTACHED_IMAGES,
    ];
    for (const sig of agentFacing) {
      expect(superMd, `_super.md 缺信号说明：${sig}`).toContain(sig);
    }
  });

  it("带参信号前缀（NEXT_ACTION）在 _super.md 出现", () => {
    expect(superMd).toContain(SIGNAL_PREFIXES.NEXT_ACTION);
  });

  it("工具返回头（SUBMITTED / ASK_SUBMITTED / ASK_USER_REPLY）在 _super.md 出现", () => {
    // 这些头由系统工具返回 / ask-reply 路由拼、_super.md 教 agent 怎么读
    expect(superMd).toContain("[SUBMITTED]");
    expect(superMd).toContain("[ASK_SUBMITTED]");
    expect(superMd).toContain("[ASK_USER_REPLY]");
    expect(superMd).toContain("[ASK_USER_REPLY deferred]");
  });

  it("ask_user 收尾不得硬限制「不要再输出任何文本」（宿主空完成会塞续跑）", () => {
    expect(superMd).not.toContain("不要再输出任何文本");
  });

  it("交卷顺序是先调 submit_work、拿到 SUBMITTED 后再说结论", () => {
    expect(superMd).toContain("拿到 `[SUBMITTED]` 后再说");
    expect(superMd).not.toContain("先说再交卷");
    expect(superMd).not.toContain("说一句无妨");
    expect(superMd).not.toContain("交卷后再开口");
    expect(superMd).not.toContain("你不用自己说这句");
  });

  it("〈产出审阅中〉两处说法一致：chat-pending 与 _super.md 都是先交后说", () => {
    // 2026-09-10 实盘：chat-pending 曾写“先说后交”，与 _super.md 2a-edit/2b 的
    // “先调 submit_work 重新交卷，拿到回执后再说”完全相反，agent 同一轮看到两句。
    // 代码真相是两边都不丢字（只有 askSeen 消音），顺序按状态机安全定：先交后说。
    // 两边互相锁死，下次改一边另一边必红。
    const chatPendingSrc = readFileSync(
      path.join(
        path.resolve(import.meta.dirname, "..", "src", "lib", "server"),
        "chat-pending.ts",
      ),
      "utf-8",
    );
    expect(chatPendingSrc).toContain("〈产出审阅中〉");
    expect(chatPendingSrc).toContain("重新交卷");
    expect(chatPendingSrc).toContain("[SUBMITTED]");
    expect(chatPendingSrc).not.toContain("先说后交");
    expect(chatPendingSrc).not.toContain("先把完整答案");
    expect(chatPendingSrc).not.toContain("先说的内容会正常显示");
  });

  it("task 提示词含飞书缺权限指引（只推免审、不重试、不静默降级）", () => {
    expect(superMd).toContain("app_scope_not_applied");
    expect(superMd).toContain("只推免审");
    expect(superMd).toContain("静默降级");
    expect(superMd).not.toContain("wait_for_user");
    // P2：免审举例不得再含群成员（成员列表要审核、只告知）
    expect(superMd).not.toContain("群成员、群信息");
    expect(superMd).toContain("im:chat:members:read");
  });

  it("旧协议残留不该再出现在 _super.md（已退役）", () => {
    for (const legacy of [
      "[SHELL_WAIT_GUIDE",
      "[KEEPALIVE",
      "[TASK_DONE]",
      "[TASK_ABANDONED]",
      "[STALE]",
      "[INVALID_TOKEN]",
      "wait-ack",
      "long-poll",
      "wait_for_user",
      "先交卷再补说",
      // V0.13.x：revise / 问一问 双通道并入 [USER_MESSAGE] 统一消息
      "[ACTION_ACK",
      "[USER_QUESTION]",
    ]) {
      expect(superMd, `_super.md 残留旧协议字样：${legacy}`).not.toContain(
        legacy,
      );
    }
  });
});

describe("信号构造函数格式", () => {
  it("buildNextActionHead 全参形态与 _super.md 教的格式一致", () => {
    const head = buildNextActionHead({
      actionId: "act_3",
      actionType: "build",
      n: 3,
      artifactPath: "actions/3-build.md",
    });
    expect(head).toBe(
      "[NEXT_ACTION action_id=act_3 type=build n=3 artifact_path=actions/3-build.md]",
    );
    // _super.md 里教 agent 的格式样例必须与构造端字段顺序一致（type 枚举含 custom）
    expect(superMd).toContain(
      "[NEXT_ACTION action_id=<id> type=<plan|build|review|ship|dev|custom> n=<N> artifact_path=actions/<N>-<type>.md]",
    );
  });

  it("buildNextActionHead 省参形态正确收缩", () => {
    expect(buildNextActionHead({})).toBe("[NEXT_ACTION]");
    expect(buildNextActionHead({ actionType: "plan" })).toBe(
      "[NEXT_ACTION type=plan]",
    );
  });
});

describe("prompt 模板占位符对账（防漏渲染）", () => {
  const extractPlaceholders = (text: string): Set<string> => {
    const out = new Set<string>();
    for (const m of text.matchAll(/\{\{(\w+)\}\}/g)) out.add(m[1]);
    return out;
  };

  it("_super.md 占位符 ⊆ buildSuperPromptWithBudget 供值表", () => {
    // 跟 task-prompts.buildSuperPromptWithBudget 的 renderSuperPromptTemplate vars 对账——
    // 在那边加占位符忘了供值、这里炸
    const supplied = new Set([
      "taskId",
      "taskTitle",
      "reqIdLine",
      "userIdentityLine",
      "repoSection",
      // 仅 Cursor 后端非空（task-prompts 按 isCursorBackend 供值；pi / 自定义后端供空串，见 task-prompt-cursor-rules.test.ts）
      "projectRulesSection",
      "cursorAccountRulesNote",
      "lightweightDailySection",
      "repoBranchSection",
      "repoPath",
      "contextDocsSection",
      "gitlabAccessSection",
      "larkCliAuthSection",
      "companyEnvBriefSection",
      "rulesSection",
      "skillsSection",
      "eventsLogPath",
      "actionArtifactsDir",
      // 任务工作目录（非 artifact 产出兜底落点、tasks/<id>/workspace/）
      "taskWorkspaceDir",
      "sharedRules",
      "actionHistorySection",
      "firstActionDirective",
      "currentActionPlaybook",
      // Windows 工具翻车纪律（仅 win32 非空；mac 供空串）
      "windowsToolDiscipline",
    ]);
    for (const ph of extractPlaceholders(superMd)) {
      expect(supplied, `_super.md 用了未供值占位符 {{${ph}}}`).toContain(ph);
    }
  });

  it("_shared.md 占位符 ⊆ loadSharedPrompt 供值表", () => {
    const sharedMd = readFileSync(path.join(promptsDir, "_shared.md"), "utf-8");
    const supplied = new Set(["repoPath", "taskId"]);
    for (const ph of extractPlaceholders(sharedMd)) {
      expect(supplied, `_shared.md 用了未供值占位符 {{${ph}}}`).toContain(ph);
    }
  });

  it("action-*.md 占位符 ⊆ loadActionPrompt 供值表", () => {
    const supplied = new Set([
      "taskId",
      "taskTitle",
      "repoPath",
      "actionArtifactsDir",
      "eventsLogPath",
      // ship 精简版兜底时让 agent read 全量版用（值 = PROMPTS_DIR 拼 action-ship.md）
      "shipFullPlaybookPath",
      // ship 冲突按需手册绝对路径 + 随包 ship-repo-push.sh 命令
      "shipConflictPlaybookPath",
      "shipPushScriptCmd",
    ]);
    // ship-update = 「再次提测」精简版（loadActionPrompt 按 shouldUseShipUpdatePlaybook 选用）
    for (const type of ["plan", "build", "review", "ship", "ship-update", "dev"]) {
      const md = readFileSync(
        path.join(promptsDir, `action-${type}.md`),
        "utf-8",
      );
      for (const ph of extractPlaceholders(md)) {
        expect(
          supplied,
          `action-${type}.md 用了未供值占位符 {{${ph}}}`,
        ).toContain(ph);
      }
    }
  });
});

describe("ask_user 收尾文案（对齐 Cursor SDK、去掉空完成硬限制）", () => {
  it("askSubmittedText 引导前台 curl 等答案、不硬限制输出、不对抗宿主续跑", () => {
    const text = askSubmittedText(
      "ask_test",
      'curl -NsS --no-buffer "http://127.0.0.1:8676/api/tasks/t1/ask-wait?token=abc"',
    );
    expect(text).not.toContain("不要再输出任何文本");
    expect(text).not.toContain("Please continue");
    expect(text).toContain("[ASK_SUBMITTED]");
    expect(text).toContain("[ASK_USER_REPLY]");
    expect(text).toContain("ask-wait");
    expect(text).toContain("前台");
    expect(text).toContain("86400000");
    expect(text).not.toContain("wait-ack");
  });

  it("askSubmittedText 的细则逐条在（审代码 r30：删掉「不要 grep / 禁止后台 / 不要自己编 URL / 不要为交卷挂 curl」测试仍全绿——这几句只在这一处）", () => {
    const curl = 'curl -NsS --no-buffer "http://127.0.0.1:8676/api/tasks/t1/ask-wait?token=abc"';
    const text = askSubmittedText("ask_test", curl);
    // 本轮没结束、前台跑、不许放后台
    expect(text).toContain("**本轮还没结束。**");
    expect(text).toContain("禁止 `&` / nohup / 后台");
    // 不许自己摸索：grep / read / 再调本工具 / 自己编 URL
    expect(text).toContain("不要 grep / read / 再调本工具，也不要自己编 URL");
    // 超时：24 小时，别用宿主默认的 2 分钟
    expect(text).toContain("timeout 填 86400000");
    expect(text).toContain("不要用默认 120000");
    // 怎么读输出：# 开头是空闲心跳，答案只认 [ASK_USER_REPLY]（含 deferred）
    expect(text).toContain("以 `#` 开头的行是空闲输出，忽略");
    expect(text).toContain("`[ASK_USER_REPLY deferred]`");
    // 拿到答案后：同一轮继续；交卷走 submit_work，不为交卷挂 curl
    expect(text).toContain("拿到答案后在同一轮继续干活");
    expect(text).toContain("交卷仍然走 `submit_work`，不要为交卷挂 curl");
    // curl 原样附在最后；没传就不附（不能凭空造一条）
    expect(text.endsWith(curl)).toBe(true);
    expect(askSubmittedText("ask_test")).not.toContain("curl -");
  });
});

describe("submit_work 回执（收尾槽位）", () => {
  it("交卷成功回执引导 1-3 句业务结论、禁止复述交卷", () => {
    const text = mapSubmitWorkNotifyToToolText({ status: "accepted" }, "act_1");
    expect(text).toContain("[SUBMITTED]");
    expect(text).toContain("1-3 句");
    expect(text).toContain("不要再调本工具");
    expect(text).toContain("不要复述交卷");
  });
});
