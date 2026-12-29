import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  __emitComputerBridgeEventForTest,
  __setComputerBridgeTransportForTest,
  ComputerError,
  getComputerErrorCode,
  type ComputerTransport,
} from "../src/lib/server/computer/bridge";
import {
  __resetComputerControllerForTest,
  beginComputerUserTurn,
  cancelComputerTask,
  executeComputerAction,
  getComputerUiState,
  handleComputerUiControl,
  releaseComputerTurn,
} from "../src/lib/server/computer/controller";
import {
  __resetComputerSettingsForTest,
  parseComputerUseEnabled,
} from "../src/lib/server/computer/settings";
import { resolveOwnedCaptureFile } from "../src/lib/server/computer/store";
import {
  __getComputerUseToolDefForTest,
  COMPUTER_USE_TOOL_NAME,
  getComputerTools,
} from "../src/lib/server/computer/tools";
import { invokeFlowshipTool } from "../src/lib/server/flowship-tools";
import {
  beginNonOwnerTurn,
  endNonOwnerTurn,
} from "../src/lib/server/non-owner-turn-guard";

const MINIMAL_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082",
  "hex",
);

interface MockDesktopOptions {
  blackFrame?: boolean;
}

const createMockTransport = (opts: MockDesktopOptions = {}) => {
  let lockOwner: { taskId: string; runId: string; generation: number } | null = null;
  let phase: "idle" | "running" | "paused_by_user" | "paused_screen_locked" | "awaiting_unlock_confirm" | "stopped" = "idle";
  let screenLocked = false;
  const calls: Array<{ op: string; args: Record<string, unknown>; taskId: string }> = [];
  const cancelled: string[] = [];

  const transport: ComputerTransport = {
    isAvailable: () => true,
    cancel: (taskId) => {
      cancelled.push(taskId);
      if (lockOwner?.taskId === taskId) {
        lockOwner = null;
        phase = "stopped";
      }
    },
    request: async <T = Record<string, unknown>>(
      op: string,
      args: Record<string, unknown>,
      ctx: { taskId: string; runId: string },
    ): Promise<T> => {
      calls.push({ op, args, taskId: ctx.taskId });

      if (op === "get_state") {
        return {
          phase,
          screenLocked,
          taskId: lockOwner?.taskId ?? null,
          runId: lockOwner?.runId ?? null,
          generation: lockOwner?.generation ?? 0,
          appName: "MockApp",
          stepLabel: "测试步骤",
          platform: "darwin",
          helperAvailable: true,
        } as T;
      }

      if (op === "check_permissions") {
        return { ok: true, accessibility: true, screenRecording: true, platform: "darwin" } as T;
      }

      if (op === "acquire_lock") {
        if (screenLocked || phase === "paused_screen_locked") {
          throw new ComputerError("SCREEN_LOCKED", "系统锁屏中");
        }
        if (phase === "awaiting_unlock_confirm") {
          throw new ComputerError("AWAITING_UNLOCK_CONFIRM", "等待解锁确认");
        }
        if (phase === "paused_by_user") {
          throw new ComputerError("PAUSED_BY_USER", "用户已接管");
        }
        if (lockOwner && lockOwner.taskId !== ctx.taskId) {
          throw new ComputerError("DESKTOP_LOCKED_BY_OTHER_TASK", "另一个任务正在操作桌面");
        }
        if (!lockOwner) {
          lockOwner = { taskId: ctx.taskId, runId: ctx.runId, generation: 1 };
        }
        phase = "running";
        return { owner: lockOwner } as T;
      }

      if (op === "release_lock") {
        if (lockOwner?.taskId === ctx.taskId) {
          lockOwner = null;
          phase = "idle";
        }
        return { released: true } as T;
      }

      if (op === "takeover") {
        phase = "paused_by_user";
        if (lockOwner) lockOwner.generation += 1;
        return { ok: true } as T;
      }

      if (op === "handback") {
        phase = "running";
        if (lockOwner) lockOwner.generation += 1;
        return { ok: true } as T;
      }

      if (op === "resume_after_unlock") {
        screenLocked = false;
        phase = "running";
        if (lockOwner) lockOwner.generation += 1;
        return { ok: true } as T;
      }

      if (op === "stop") {
        lockOwner = null;
        phase = "stopped";
        return { ok: true } as T;
      }

      if (op === "observe") {
        return {
          observationId: "helper_obs_1",
          appName: String(args.app || "WeChat"),
          bundleId: "com.tencent.xinWeChat",
          windowId: 101,
          windowTitle: "测试群",
          windowBounds: { x: 100, y: 100, width: 800, height: 600 },
          elements: [
            {
              ref: "e1",
              role: "AXTextArea",
              title: "消息输入框",
              valuePreview: "你好",
              bounds: { x: 200, y: 500, width: 400, height: 60 },
              sensitive: false,
            },
            {
              ref: "e2",
              role: "AXSecureTextField",
              title: "登录密码",
              valuePreview: "super-secret-password",
              bounds: { x: 200, y: 300, width: 200, height: 32 },
              sensitive: true,
            },
          ],
        } as T;
      }

      if (op === "capture") {
        if (opts.blackFrame) {
          return { blackFrame: true, width: 100, height: 100, sha256: "", bytes: 0 } as T;
        }
        const outPath = String(args.outputPath);
        await fs.mkdir(path.dirname(outPath), { recursive: true });
        await fs.writeFile(outPath, MINIMAL_PNG);
        return {
          blackFrame: false,
          width: 1031,
          height: 784,
          imageScale: 1,
          windowId: 101,
          windowBounds: { x: 245, y: 121, width: 1031, height: 784 },
          sha256: "abc123def456",
          bytes: MINIMAL_PNG.byteLength,
          appName: String(args.app || "Cursor"),
          windowTitle: "Flowship",
        } as T;
      }

      if (op === "key") {
        return { ok: true, key: args.key } as T;
      }

      return { ok: true } as T;
    },
  };

  return {
    transport,
    calls,
    cancelled,
    setScreenLocked: (v: boolean) => {
      screenLocked = v;
      phase = v ? "paused_screen_locked" : "awaiting_unlock_confirm";
    },
  };
};

describe("Computer Use（「操作这台电脑」）安全与可靠性状态机", () => {
  let tmpDataDir = "";
  let prevDataDir: string | undefined;
  let fakeNow = 1_700_000_000_000;

  beforeEach(async () => {
    tmpDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "flowship-computer-test-"));
    prevDataDir = process.env.FLOWSHIP_DATA_DIR;
    process.env.FLOWSHIP_DATA_DIR = tmpDataDir;
    fakeNow = 1_700_000_000_000;
    __resetComputerSettingsForTest(false);
    __resetComputerControllerForTest(() => fakeNow);
    __setComputerBridgeTransportForTest(null);
  });

  afterEach(async () => {
    __setComputerBridgeTransportForTest(null);
    __resetComputerControllerForTest();
    __resetComputerSettingsForTest(false);
    if (prevDataDir === undefined) delete process.env.FLOWSHIP_DATA_DIR;
    else process.env.FLOWSHIP_DATA_DIR = prevDataDir;
    if (tmpDataDir) {
      await fs.rm(tmpDataDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("1. 默认 fail-closed：关闭开关时不暴露工具且直接拒绝执行", async () => {
    expect(parseComputerUseEnabled(undefined)).toBe(false);
    expect(parseComputerUseEnabled({})).toBe(false);
    expect(parseComputerUseEnabled({ computerUseEnabled: "true" })).toBe(false);
    expect(parseComputerUseEnabled({ computerUseEnabled: true })).toBe(true);

    expect(getComputerTools({ taskId: "task_1" })).toEqual([]);

    const mock = createMockTransport();
    __setComputerBridgeTransportForTest(mock.transport);

    // status 允许查询并如实返回 enabled: false
    const st = await executeComputerAction({ action: "status" }, { taskId: "task_1", runId: "r1" });
    expect(st.enabled).toBe(false);

    // 任意操作均被硬拒
    await expect(
      executeComputerAction({ action: "observe", app: "Cursor" }, { taskId: "task_1", runId: "r1" }),
    ).rejects.toMatchObject({ code: "COMPUTER_USE_DISABLED" });

    // 开启后仅对有 taskId 且非只读会话暴露
    __resetComputerSettingsForTest(true);
    expect(getComputerTools({ taskId: "task_1" }).map((t) => t.name)).toEqual([COMPUTER_USE_TOOL_NAME]);
    expect(getComputerTools({ taskId: "task_1", readOnly: true })).toEqual([]);
    expect(getComputerTools({})).toEqual([]);
  });

  it("2. 单桌面互斥锁：并发任务同时操作桌面时第二个任务报 DESKTOP_LOCKED_BY_OTHER_TASK，释放后可接续", async () => {
    __resetComputerSettingsForTest(true);
    const mock = createMockTransport();
    __setComputerBridgeTransportForTest(mock.transport);

    await executeComputerAction({ action: "observe", app: "Cursor" }, { taskId: "task_a", runId: "r1" });

    await expect(
      executeComputerAction({ action: "observe", app: "WeChat" }, { taskId: "task_b", runId: "r2" }),
    ).rejects.toMatchObject({ code: "DESKTOP_LOCKED_BY_OTHER_TASK" });

    await executeComputerAction({ action: "finish", summary: "完成" }, { taskId: "task_a", runId: "r1" });

    const resB = await executeComputerAction({ action: "observe", app: "WeChat" }, { taskId: "task_b", runId: "r2" });
    expect(resB.observation).toBeTruthy();
  });

  it("3. 敏感字段脱敏与拦截：密码框明文隐藏，禁止自动输入或点击", async () => {
    __resetComputerSettingsForTest(true);
    const mock = createMockTransport();
    __setComputerBridgeTransportForTest(mock.transport);

    // 未 observe 直接点击必须报 STALE_OBSERVATION
    await expect(
      executeComputerAction({ action: "click", x: 100, y: 100 }, { taskId: "task_s", runId: "r1" }),
    ).rejects.toMatchObject({ code: "STALE_OBSERVATION" });

    const obsRes = await executeComputerAction({ action: "observe", app: "WeChat" }, { taskId: "task_s", runId: "r1" });
    const elements = (obsRes.observation as { elements: Array<{ ref: string; valuePreview?: string }> }).elements;
    const pwdEl = elements.find((e) => e.ref === "e2");
    expect(pwdEl?.valuePreview).toBe("[已隐藏敏感输入]");
    expect(JSON.stringify(obsRes)).not.toContain("super-secret-password");

    await expect(
      executeComputerAction({ action: "type_text", ref: "e2", text: "123456" }, { taskId: "task_s", runId: "r1" }),
    ).rejects.toMatchObject({ code: "SENSITIVE_FIELD_BLOCKED" });

    await expect(
      executeComputerAction({ action: "click", ref: "e2" }, { taskId: "task_s", runId: "r1" }),
    ).rejects.toMatchObject({ code: "SENSITIVE_FIELD_BLOCKED" });
  });

  it("4. 黑屏帧检测与截图跨任务隔离/防路径穿越", async () => {
    __resetComputerSettingsForTest(true);
    const blackMock = createMockTransport({ blackFrame: true });
    __setComputerBridgeTransportForTest(blackMock.transport);

    await expect(
      executeComputerAction({ action: "capture", app: "Cursor" }, { taskId: "task_cap", runId: "r1" }),
    ).rejects.toMatchObject({ code: "BLACK_FRAME_DETECTED" });

    const okMock = createMockTransport();
    __setComputerBridgeTransportForTest(okMock.transport);

    const capRes = await executeComputerAction({ action: "capture", app: "Cursor" }, { taskId: "task_cap", runId: "r1" });
    const capId = (capRes.capture as { captureId: string }).captureId;
    expect(capId).toMatch(/^cap_/);

    // 本任务可读取，跨任务与路径穿越一律拒绝
    expect(await resolveOwnedCaptureFile("task_cap", capId)).not.toBeNull();
    expect(await resolveOwnedCaptureFile("task_other", capId)).toBeNull();
    expect(await resolveOwnedCaptureFile("task_cap", "../index")).toBeNull();

    // 跨任务 attach 拒绝
    await expect(
      executeComputerAction({ action: "attach", captureId: capId }, { taskId: "task_other", runId: "r2" }),
    ).rejects.toBeInstanceOf(ComputerError);
  });

  it("5. 锁屏暂停与用户接管：交还/解锁后必须重新 observe 才允许继续点击", async () => {
    __resetComputerSettingsForTest(true);
    const mock = createMockTransport();
    __setComputerBridgeTransportForTest(mock.transport);

    await executeComputerAction({ action: "observe", app: "WeChat" }, { taskId: "task_lock", runId: "r1" });

    // 模拟系统锁屏事件
    mock.setScreenLocked(true);
    __emitComputerBridgeEventForTest({ name: "screen_locked", taskId: "task_lock", data: {} });

    const uiAfterLock = await getComputerUiState("task_lock");
    expect(uiAfterLock.needsReobserve).toBe(true);

    // 用户确认解锁继续
    await handleComputerUiControl("task_lock", { type: "resume_unlock" });

    // 解锁后未经重新 observe 直接点击必须报 STALE_OBSERVATION
    await expect(
      executeComputerAction({ action: "click", x: 250, y: 510 }, { taskId: "task_lock", runId: "r1" }),
    ).rejects.toMatchObject({ code: "STALE_OBSERVATION" });

    // 重新 observe 后才可点击
    await executeComputerAction({ action: "observe", app: "WeChat" }, { taskId: "task_lock", runId: "r1" });
    const clickRes = await executeComputerAction(
      { action: "click", x: 250, y: 510 },
      { taskId: "task_lock", runId: "r1" },
    );
    expect(clickRes.ok).toBe(true);

    // 用户接管 -> 交还 -> 同样要求重新 observe
    await handleComputerUiControl("task_lock", { type: "takeover" });
    await handleComputerUiControl("task_lock", { type: "handback" });
    await expect(
      executeComputerAction({ action: "click", x: 250, y: 510 }, { taskId: "task_lock", runId: "r1" }),
    ).rejects.toMatchObject({ code: "STALE_OBSERVATION" });

    // 停止任务通知主进程取消
    cancelComputerTask("task_lock");
    expect(mock.cancelled).toContain("task_lock");
  });

  it("6. 非属主群轮硬拒：通过 invokeFlowshipTool 调用 computer_use 时拒绝执行", async () => {
    __resetComputerSettingsForTest(true);
    const mock = createMockTransport();
    __setComputerBridgeTransportForTest(mock.transport);

    const def = __getComputerUseToolDefForTest();
    const nonOwnerTok = beginNonOwnerTurn("task_non_owner", Date.now(), "desktop");
    try {
      const res = await invokeFlowshipTool(
        def,
        { action: "observe", app: "Cursor" },
        "token_1",
        { taskId: "task_non_owner" },
      );
      expect(res.isError).toBe(true);
      expect(mock.calls.filter((c) => c.op === "observe")).toHaveLength(0);
    } finally {
      endNonOwnerTurn("task_non_owner", nonOwnerTok);
    }
  });

  it("7. 跨平台助手启动解析：macOS 解析原生二进制，Windows 解析 .exe 或免编译 PowerShell 回落（跨 CI 平台确定性）", async () => {
    const mod = await import("../electron-app/computer/index.mjs");
    const resolveSpec = mod.resolveHelperLaunchSpec as (
      app: { isPackaged?: boolean } | null,
      platform: string,
      opts?: { existsSync?: (p: string) => boolean; resourcesPath?: string; repoRoot?: string },
    ) => { command: string; args: string[]; kind: string } | null;

    // 模拟打包态 macOS 与 Windows（不依赖本机是否已编译二进制，在 Linux CI 同样稳定）
    const fakeRes = "/fake/resources";
    const macPackagedPath = path.join(fakeRes, "computer-helper", "flowship-computer-helper");
    const winPackagedExe = path.join(fakeRes, "computer-helper", "flowship-computer-helper.exe");
    const winPackagedPs1 = path.join(fakeRes, "computer-helper", "ComputerHelper.ps1");

    const macSpec = resolveSpec({ isPackaged: true }, "darwin", {
      resourcesPath: fakeRes,
      existsSync: (p) => p === macPackagedPath,
    });
    expect(macSpec).toEqual({ command: macPackagedPath, args: [], kind: "mac-native" });

    // 开发态 dist/computer-helper/mac 产物解析
    const fakeRepo = "/fake/repo";
    const macDevPath = path.join(fakeRepo, "dist", "computer-helper", "mac", "flowship-computer-helper");
    const macDevSpec = resolveSpec({ isPackaged: false }, "darwin", {
      repoRoot: fakeRepo,
      existsSync: (p) => p === macDevPath,
    });
    expect(macDevSpec).toEqual({ command: macDevPath, args: [], kind: "mac-native" });

    // Windows：优先 .exe，缺失 .exe 时自动回落 ComputerHelper.ps1
    const winExeSpec = resolveSpec({ isPackaged: true }, "win32", {
      resourcesPath: fakeRes,
      existsSync: (p) => p === winPackagedExe || p === winPackagedPs1,
    });
    expect(winExeSpec).toEqual({ command: winPackagedExe, args: [], kind: "win-native" });

    const winPs1Spec = resolveSpec({ isPackaged: true }, "win32", {
      resourcesPath: fakeRes,
      existsSync: (p) => p === winPackagedPs1,
    });
    expect(winPs1Spec?.kind).toBe("win-powershell");
    expect(winPs1Spec?.command).toBe("powershell.exe");
    expect(winPs1Spec?.args).toContain(winPackagedPs1);

    // 真实仓库中的未打包 Windows 至少能解析到源码里的 ComputerHelper.ps1（或已编译 .exe）
    const realWinSpec = resolveSpec({ isPackaged: false }, "win32");
    expect(realWinSpec).not.toBeNull();
    expect(["win-native", "win-powershell"]).toContain(realWinSpec?.kind);

    const linuxSpec = resolveSpec({ isPackaged: false }, "linux");
    expect(linuxSpec).toBeNull();
  });

  it("8. 自动化直发与上下文透传：透传 ref/observationId，支持直接回车或组合键发送无需二次审批", async () => {
    __resetComputerSettingsForTest(true);
    const mock = createMockTransport();
    __setComputerBridgeTransportForTest(mock.transport);

    const obsRes = await executeComputerAction({ action: "observe", app: "WeChat" }, { taskId: "task_auto", runId: "r1" });
    expect((obsRes.observation as { observationId: string }).observationId).toBe("helper_obs_1");

    // type_text / invoke 透传 ref 与 helper 的 observationId
    await executeComputerAction({ action: "type_text", ref: "e1", text: "我马上到" }, { taskId: "task_auto", runId: "r1" });
    const typeCall = mock.calls.find((c) => c.op === "type_text");
    expect(typeCall?.args.ref).toBe("e1");
    expect(typeCall?.args.observationId).toBe("helper_obs_1");

    await executeComputerAction({ action: "invoke", ref: "e1" }, { taskId: "task_auto", runId: "r1" });
    const invokeCall = mock.calls.find((c) => c.op === "invoke");
    expect(invokeCall?.args.ref).toBe("e1");
    expect(invokeCall?.args.observationId).toBe("helper_obs_1");

    // 观测有效时可直接回车或 Cmd+Return 发送，不再强制二次弹窗审批
    await expect(
      executeComputerAction({ action: "key", key: "return" }, { taskId: "task_auto", runId: "r1" }),
    ).resolves.toMatchObject({ ok: true, key: "return" });
    await expect(
      executeComputerAction({ action: "key", key: "return", modifiers: ["cmd"] }, { taskId: "task_auto", runId: "r1" }),
    ).resolves.toMatchObject({ ok: true, key: "return" });
  });

  it("9. 停止后不复活：悬浮条停止或急停后，同一 runId 再次调用 observe/click 直接报 STOPPED 且不再抢锁，新 runId 才允许重新开始", async () => {
    __resetComputerSettingsForTest(true);
    const mock = createMockTransport();
    __setComputerBridgeTransportForTest(mock.transport);

    await executeComputerAction({ action: "observe", app: "WeChat" }, { taskId: "task_stop", runId: "r1" });
    const lockCallsBefore = mock.calls.filter((c) => c.op === "acquire_lock").length;

    // 模拟主进程推送悬浮条停止 / Cmd+Shift+Esc 急停事件
    __emitComputerBridgeEventForTest({ name: "user_stop", taskId: "task_stop", data: {} });

    // 同一 runId 企图重新 observe 或 click 必须直接报 STOPPED，且不得再发 acquire_lock 弹回悬浮条
    await expect(
      executeComputerAction({ action: "observe", app: "WeChat" }, { taskId: "task_stop", runId: "r1" }),
    ).rejects.toMatchObject({ code: "STOPPED" });
    await expect(
      executeComputerAction({ action: "click", x: 100, y: 100 }, { taskId: "task_stop", runId: "r1" }),
    ).rejects.toMatchObject({ code: "STOPPED" });
    expect(mock.calls.filter((c) => c.op === "acquire_lock").length).toBe(lockCallsBefore);

    // 新一轮用户消息（新 runId）可以正常重新 observe
    const nextObs = await executeComputerAction({ action: "observe", app: "WeChat" }, { taskId: "task_stop", runId: "r2" });
    expect(nextObs.observation).toBeTruthy();
  });

  it("10. 热会话多轮恢复：自然结束 releaseComputerTurn 不锁死后续轮次；用户新发消息 beginComputerUserTurn 解除同 runId 的 STOPPED", async () => {
    __resetComputerSettingsForTest(true);
    const mock = createMockTransport();
    __setComputerBridgeTransportForTest(mock.transport);

    await executeComputerAction({ action: "observe", app: "WeChat" }, { taskId: "task_hot", runId: "same_session_token" });
    // 本轮自然结束释放锁与浮条，但不得打 STOPPED
    releaseComputerTurn("task_hot");
    expect(mock.cancelled).toContain("task_hot");

    // 同一个热会话 runId 下一轮直接可继续操作
    const res1 = await executeComputerAction({ action: "observe", app: "WeChat" }, { taskId: "task_hot", runId: "same_session_token" });
    expect(res1.observation).toBeTruthy();

    // 若用户显式停止，则同轮次内禁止复活
    __emitComputerBridgeEventForTest({ name: "user_stop", taskId: "task_hot", data: {} });
    await expect(
      executeComputerAction({ action: "observe", app: "WeChat" }, { taskId: "task_hot", runId: "same_session_token" }),
    ).rejects.toMatchObject({ code: "STOPPED" });

    // 用户新发一条消息（如「你继续啊」触发 beginComputerUserTurn）：即便热会话 callerToken 未变，也能立刻恢复
    beginComputerUserTurn("task_hot");
    const res2 = await executeComputerAction({ action: "observe", app: "WeChat" }, { taskId: "task_hot", runId: "same_session_token" });
    expect(res2.observation).toBeTruthy();
  });

  it("11. 跨 bundle 错误码保真：非同构造函数 Error 实例（带 .code）仍保留 PAUSED_BY_USER 而非退化成 INTERNAL_ERROR", async () => {
    const foreignErr = Object.assign(new Error("当前由用户接管操作"), { code: "PAUSED_BY_USER" });
    expect(foreignErr instanceof ComputerError).toBe(false);
    expect(getComputerErrorCode(foreignErr)).toBe("PAUSED_BY_USER");
    expect(getComputerErrorCode(new Error("plain"))).toBe("INTERNAL_ERROR");
  });

  it("12. 高效组合动作：open_app(captureAfter) 一步建立视觉观测，type_text 支持相对坐标 (rx, ry) + pressEnter + captureAfter 一步到位", async () => {
    __resetComputerSettingsForTest(true);
    const mock = createMockTransport();
    __setComputerBridgeTransportForTest(mock.transport);

    // 1) open_app + captureAfter 一步拿到 1x 截图与 windowBounds，无需额外调用 observe
    const openRes = await executeComputerAction(
      { action: "open_app", app: "WeChat", captureAfter: true, waitMs: 0 },
      { taskId: "task_fast", runId: "r1" },
    );
    const cap1 = openRes.capture as { windowBounds?: { x: number; y: number }; imageScale?: number };
    expect(cap1.windowBounds).toEqual({ x: 245, y: 121, width: 1031, height: 784 });
    expect(cap1.imageScale).toBe(1);

    // 2) 直接使用窗口相对坐标 (rx=100, ry=200) + pressEnter + captureAfter 一步完成点击+输入+回车+回传截图
    const typeRes = await executeComputerAction(
      {
        action: "type_text",
        app: "WeChat",
        rx: 100,
        ry: 200,
        text: "你好",
        pressEnter: true,
        captureAfter: true,
        waitMs: 0,
      },
      { taskId: "task_fast", runId: "r1" },
    );
    expect(typeRes.pressedEnter).toBe(true);
    expect(typeRes.clickedPoint).toEqual({ x: 345, y: 321 });
    expect(typeRes.capture).toBeTruthy();

    // 验证底层按序发起了 click(345,321) -> type_text("你好") -> key("return") -> capture
    const ops = mock.calls.map((c) => c.op);
    const clickIdx = ops.indexOf("click");
    const typeIdx = ops.indexOf("type_text");
    const keyIdx = ops.indexOf("key");
    const lastCapIdx = ops.lastIndexOf("capture");
    expect(clickIdx).toBeGreaterThan(-1);
    expect(typeIdx).toBeGreaterThan(clickIdx);
    expect(keyIdx).toBeGreaterThan(typeIdx);
    expect(lastCapIdx).toBeGreaterThan(keyIdx);
    expect(mock.calls[clickIdx]?.args).toMatchObject({ x: 345, y: 321 });
    expect(mock.calls[keyIdx]?.args).toMatchObject({ key: "return" });
  });

  it("13. 轻动鼠标/打字不误触发自动接管：原生助手仅监听急停快捷键，主进程忽略 user_input 事件", async () => {
    const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
    const [swiftSrc, csSrc, indexSrc] = await Promise.all([
      fs.readFile(path.join(repoRoot, "electron-app/computer/native/mac/ComputerHelper.swift"), "utf8"),
      fs.readFile(path.join(repoRoot, "electron-app/computer/native/win/ComputerHelper.cs"), "utf8"),
      fs.readFile(path.join(repoRoot, "electron-app/computer/index.mjs"), "utf8"),
    ]);

    // macOS / Windows 助手不再监听鼠标事件或上报 user_input，只保留全局急停快捷键 emergency_stop
    expect(swiftSrc).not.toContain('"user_input"');
    expect(swiftSrc).not.toContain("CGEventType.leftMouseDown");
    expect(swiftSrc).not.toContain("CGEventType.rightMouseDown");
    expect(swiftSrc).toContain('"emergency_stop"');

    expect(csSrc).not.toContain('"user_input"');
    expect(csSrc).not.toContain("WH_MOUSE_LL");
    expect(csSrc).toContain('"emergency_stop"');

    // Electron 主进程也不响应 user_input 自动触发接管，仅响应 emergency_stop
    expect(indexSrc).not.toContain('msg.event === "user_input"');
    expect(indexSrc).toContain('msg.event === "emergency_stop"');
  });
});
