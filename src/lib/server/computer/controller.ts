/**
 * 电脑操作（Computer Use）核心控制器：
 *
 * 落地基础安全与可靠性边界：
 * 1. fail-closed 总开关检查（computerUseEnabled === true）及关闭开关实时停机
 * 2. 单桌面互斥锁 + 接管/暂停/锁屏/停止拦截
 * 3. 观测（observe）新鲜度与 generation 绑定（接管交还/解锁后必须重新 observe 才允许继续点击输入）
 * 4. 敏感字段拦截（密码/验证码/支付框禁止 AI 自动读取明文与自动填充）
 * 5. 黑屏/无权限空白帧拦截（blackFrame === true 直接返回错误并提示检查录屏权限，不盲点）
 */

import { randomUUID } from "node:crypto";
import {
  cancelComputerMain,
  ComputerError,
  getComputerBridgeState,
  onComputerBridgeEvent,
  requestComputerMain,
} from "./bridge";
import {
  getComputerUseEnabledSync,
  onComputerUseSettingChange,
  watchComputerUseSettings,
} from "./settings";
import {
  appendComputerAudit,
  createCaptureTargetPath,
  getCaptureMetaById,
  saveCaptureMeta,
} from "./store";
import type {
  ComputerAction,
  ComputerCaptureMeta,
  ComputerObservation,
  ComputerUiState,
} from "./types";

const CONTROLLER_KEY = "__flowshipComputerControllerV1__";

interface TaskSessionState {
  taskId: string;
  runId: string;
  generation: number;
  lastObservation: ComputerObservation | null;
  needsReobserve: boolean;
  /** 本 runId 已被用户停止/急停或关开关：禁止同一轮继续复活操作，需等待新 runId */
  stopped: boolean;
}

interface ControllerHolder {
  sessions: Map<string, TaskSessionState>;
  subscribed: boolean;
  now: () => number;
}

const getHolder = (): ControllerHolder => {
  const g = globalThis as unknown as Record<string, ControllerHolder | undefined>;
  if (!g[CONTROLLER_KEY]) {
    g[CONTROLLER_KEY] = {
      sessions: new Map(),
      subscribed: false,
      now: () => Date.now(),
    };
  }
  return g[CONTROLLER_KEY]!;
};

const getOrCreateSession = (taskId: string, runId: string): TaskSessionState => {
  const h = getHolder();
  let s = h.sessions.get(taskId);
  if (!s) {
    s = {
      taskId,
      runId,
      generation: 1,
      lastObservation: null,
      needsReobserve: true,
      stopped: false,
    };
    h.sessions.set(taskId, s);
  } else if (runId && s.runId !== runId) {
    s.runId = runId;
    s.generation += 1;
    s.lastObservation = null;
    s.needsReobserve = true;
    s.stopped = false;
  }
  return s;
};

export const ensureComputerControllerSubscribed = (): void => {
  watchComputerUseSettings();
  const h = getHolder();
  if (h.subscribed) return;
  h.subscribed = true;
  onComputerUseSettingChange((enabled) => {
    if (enabled) return;
    for (const s of h.sessions.values()) {
      s.generation += 1;
      s.lastObservation = null;
      s.needsReobserve = true;
      s.stopped = true;
    }
    void requestComputerMain(
      "stop",
      { reason: "用户关闭了「允许 AI 操作这台电脑」开关" },
      { taskId: "", runId: "" },
    ).catch(() => {});
  });
  onComputerBridgeEvent((ev) => {
    if (!ev.taskId) return;
    const s = h.sessions.get(ev.taskId);
    if (!s) return;
    if (
      ev.name === "user_takeover" ||
      ev.name === "user_handback" ||
      ev.name === "screen_locked" ||
      ev.name === "screen_unlocked" ||
      ev.name === "unlock_confirmed" ||
      ev.name === "user_stop"
    ) {
      s.generation += 1;
      s.lastObservation = null;
      s.needsReobserve = true;
      if (ev.name === "user_stop") {
        s.stopped = true;
      }
    }
  });
};

const assertEnabled = (): void => {
  if (!getComputerUseEnabledSync()) {
    throw new ComputerError(
      "COMPUTER_USE_DISABLED",
      "「允许 AI 操作这台电脑」开关当前已关闭，请在设置页开启后再试",
    );
  }
};

export interface ExecuteComputerInput {
  action: ComputerAction;
  app?: string;
  windowId?: number;
  ref?: string;
  x?: number;
  y?: number;
  endX?: number;
  endY?: number;
  button?: "left" | "right" | "double";
  deltaY?: number;
  deltaX?: number;
  text?: string;
  key?: string;
  modifiers?: string[];
  captureId?: string;
  stepLabel?: string;
  waitMs?: number;
  question?: string;
  summary?: string;
}

export interface ExecuteComputerContext {
  taskId: string;
  runId: string;
}

/** 校验 ref 是否仍属于最新观测，且非敏感字段 */
const resolveObservedElement = (
  s: TaskSessionState,
  ref: string | undefined,
  requireNonSensitive: boolean,
) => {
  if (!s.lastObservation || s.needsReobserve) {
    throw new ComputerError(
      "STALE_OBSERVATION",
      "当前没有有效的界面观测（或已发生接管/解锁/切换窗口），请先调用 action='observe' 重新核对当前窗口",
    );
  }
  if (s.lastObservation.generation !== s.generation) {
    throw new ComputerError(
      "STALE_OBSERVATION",
      "界面观测已过期，请先重新调用 action='observe' 获取最新控件坐标",
    );
  }
  if (!ref) return null;
  const el = s.lastObservation.elements.find((e) => e.ref === ref);
  if (!el) {
    throw new ComputerError(
      "STALE_OBSERVATION",
      `未在最新观测中找到控件 ${ref}，请重新 observe 后再操作`,
    );
  }
  if (requireNonSensitive && el.sensitive) {
    throw new ComputerError(
      "SENSITIVE_FIELD_BLOCKED",
      "检测到密码/验证码/支付等敏感输入框，禁止 AI 自动输入或读取明文；请调用 ask 让用户手动输入",
    );
  }
  return el;
};

export const executeComputerAction = async (
  input: ExecuteComputerInput,
  ctx: ExecuteComputerContext,
): Promise<Record<string, unknown>> => {
  ensureComputerControllerSubscribed();
  const h = getHolder();
  const { taskId, runId } = ctx;
  const s = getOrCreateSession(taskId, runId);

  const audit = async (ok: boolean, code?: string, summary?: string) => {
    await appendComputerAudit({
      ts: h.now(),
      taskId,
      runId,
      action: input.action,
      appName: input.app || s.lastObservation?.appName,
      windowTitle: s.lastObservation?.windowTitle,
      ok,
      code,
      summary,
    });
  };

  try {
    // status 允许在关闭时查询，用于如实返回关闭状态与权限状态
    if (input.action === "status") {
      const enabled = getComputerUseEnabledSync();
      const uiState = await getComputerUiState(taskId);
      const perms = enabled
        ? await requestComputerMain<Record<string, unknown>>("check_permissions", {}, { taskId, runId }).catch(
            (e) => ({ error: e instanceof Error ? e.message : String(e) }),
          )
        : null;
      await audit(true, undefined, `enabled=${enabled} phase=${uiState.phase}`);
      return { enabled, state: uiState, permissions: perms };
    }

    assertEnabled();

    if (input.action === "find_app") {
      const res = await requestComputerMain<Record<string, unknown>>(
        "find_app",
        { query: input.app || "" },
        { taskId, runId },
      );
      await audit(true, undefined, `find_app=${input.app || ""}`);
      return res;
    }

    if (input.action === "windows") {
      const res = await requestComputerMain<Record<string, unknown>>(
        "list_windows",
        { app: input.app || "" },
        { taskId, runId },
      );
      await audit(true, undefined, `windows app=${input.app || "all"}`);
      return res;
    }

    if (input.action === "wait") {
      const ms = Math.max(100, Math.min(10_000, Number(input.waitMs) || 1000));
      await new Promise((r) => setTimeout(r, ms));
      await audit(true, undefined, `wait ${ms}ms`);
      return { waitedMs: ms };
    }

    if (input.action === "ask") {
      await audit(true, undefined, "ask_user");
      return {
        status: "awaiting_user",
        question: input.question || "请完成后回复我继续操作。",
      };
    }

    if (input.action === "finish") {
      await requestComputerMain("release_lock", {}, { taskId, runId }).catch(() => {});
      s.lastObservation = null;
      s.needsReobserve = true;
      await audit(true, undefined, input.summary || "finish");
      return { finished: true, summary: input.summary || "已结束桌面操作并释放控制权" };
    }

    if (s.stopped) {
      throw new ComputerError(
        "STOPPED",
        "用户已停止本次电脑操作，请立即停手并如实告知用户，不要重新发起桌面操作",
      );
    }

    // 其余动作均需持有单桌面互斥锁
    const lockRes = await requestComputerMain<{ owner?: { generation?: number } }>(
      "acquire_lock",
      {
        appName: input.app || s.lastObservation?.appName || "",
        stepLabel: input.stepLabel || input.action,
      },
      { taskId, runId },
    );
    if (typeof lockRes?.owner?.generation === "number" && lockRes.owner.generation > s.generation) {
      s.generation = lockRes.owner.generation;
      s.needsReobserve = true;
    }

    if (input.action === "open_app") {
      if (!input.app) throw new ComputerError("INTERNAL_ERROR", "open_app 需要提供 app 名称或 Bundle ID");
      s.needsReobserve = true;
      const res = await requestComputerMain<Record<string, unknown>>(
        "open_app",
        { app: input.app, stepLabel: input.stepLabel || `打开 ${input.app}` },
        { taskId, runId },
      );
      await audit(true, undefined, `open_app=${input.app}`);
      return res;
    }

    if (input.action === "focus") {
      s.needsReobserve = true;
      const res = await requestComputerMain<Record<string, unknown>>(
        "focus_window",
        {
          app: input.app || "",
          windowId: input.windowId,
          stepLabel: input.stepLabel || `切换到 ${input.app || "目标窗口"}`,
        },
        { taskId, runId },
      );
      await audit(true, undefined, `focus app=${input.app || ""}`);
      return res;
    }

    if (input.action === "observe") {
      const raw = await requestComputerMain<{
        observationId?: string;
        appName?: string;
        bundleId?: string;
        windowId?: number;
        windowTitle?: string;
        windowBounds?: { x: number; y: number; width: number; height: number };
        elements?: ComputerObservation["elements"];
      }>(
        "observe",
        {
          app: input.app || "",
          windowId: input.windowId,
          stepLabel: input.stepLabel || `查看 ${input.app || "当前窗口"}`,
        },
        { taskId, runId },
      );
      // 敏感字段彻底脱敏：确保不把任何明文 valuePreview 返回给模型
      const elements = (raw.elements || []).map((el) =>
        el.sensitive ? { ...el, valuePreview: "[已隐藏敏感输入]" } : el,
      );
      const obs: ComputerObservation = {
        observationId: raw.observationId || `obs_${Date.now()}_${randomUUID().slice(0, 6)}`,
        generation: s.generation,
        capturedAt: h.now(),
        appName: raw.appName || input.app || "",
        bundleId: raw.bundleId,
        windowId: raw.windowId,
        windowTitle: raw.windowTitle || "",
        windowBounds: raw.windowBounds,
        elements,
      };
      s.lastObservation = obs;
      s.needsReobserve = false;
      await audit(true, undefined, `observe ${obs.appName} elements=${elements.length}`);
      return { observation: obs };
    }

    if (input.action === "capture") {
      const target = await createCaptureTargetPath(taskId);
      const res = await requestComputerMain<{
        width?: number;
        height?: number;
        sha256?: string;
        bytes?: number;
        blackFrame?: boolean;
        appName?: string;
        windowTitle?: string;
      }>(
        "capture",
        {
          app: input.app || s.lastObservation?.appName || "",
          windowId: input.windowId ?? s.lastObservation?.windowId,
          outputPath: target.filePath,
          stepLabel: input.stepLabel || `截取 ${input.app || "目标窗口"}`,
        },
        { taskId, runId },
      );
      if (res.blackFrame) {
        await audit(false, "BLACK_FRAME_DETECTED", "检测到全黑/空白帧");
        throw new ComputerError(
          "BLACK_FRAME_DETECTED",
          "截取到的画面为全黑或空白帧（通常是缺少「屏幕录制」权限或窗口受保护），请检查系统权限后重试",
        );
      }
      const meta: ComputerCaptureMeta = {
        captureId: target.captureId,
        taskId,
        filePath: target.filePath,
        url: target.url,
        width: Number(res.width) || 0,
        height: Number(res.height) || 0,
        sha256: String(res.sha256 || ""),
        bytes: Number(res.bytes) || 0,
        blackFrame: false,
        appName: res.appName || input.app || s.lastObservation?.appName || "",
        windowTitle: res.windowTitle || s.lastObservation?.windowTitle || "",
        createdAt: h.now(),
      };
      await saveCaptureMeta(meta);
      await audit(true, undefined, `capture ${meta.captureId} ${meta.width}x${meta.height}`);
      return {
        capture: {
          captureId: meta.captureId,
          url: meta.url,
          width: meta.width,
          height: meta.height,
          sha256: meta.sha256,
          appName: meta.appName,
          windowTitle: meta.windowTitle,
        },
      };
    }

    if (input.action === "attach") {
      if (!input.captureId) {
        throw new ComputerError("INTERNAL_ERROR", "attach 需要提供 captureId（仅支持引用当前任务产生的截图）");
      }
      const meta = await getCaptureMetaById(taskId, input.captureId);
      if (!meta || meta.taskId !== taskId) {
        throw new ComputerError("INTERNAL_ERROR", `未找到属于当前任务的截图 ${input.captureId}`);
      }
      const res = await requestComputerMain<Record<string, unknown>>(
        "clipboard_set_file",
        { filePath: meta.filePath, stepLabel: input.stepLabel || "准备附件" },
        { taskId, runId },
      );
      await audit(true, undefined, `attach ${meta.captureId}`);
      return { attached: true, captureId: meta.captureId, sha256: meta.sha256, ...res };
    }

    if (input.action === "invoke") {
      const el = resolveObservedElement(s, input.ref, true);
      if (!el) throw new ComputerError("STALE_OBSERVATION", "invoke 需要提供有效的控件 ref");
      const res = await requestComputerMain<Record<string, unknown>>(
        "invoke",
        {
          ref: el.ref,
          observationId: s.lastObservation?.observationId,
          bounds: el.bounds,
          stepLabel: input.stepLabel || `触发 ${el.title || el.role}`,
        },
        { taskId, runId },
      );
      await audit(true, undefined, `invoke ${el.ref}`);
      return res;
    }

    if (input.action === "click") {
      let x = input.x;
      let y = input.y;
      if (input.ref) {
        const el = resolveObservedElement(s, input.ref, true);
        if (el?.bounds) {
          x = Math.round(el.bounds.x + el.bounds.width / 2);
          y = Math.round(el.bounds.y + el.bounds.height / 2);
        }
      } else {
        // 即使使用坐标，也要求当前有新鲜观测（防止接管/解锁后盲点旧坐标）
        resolveObservedElement(s, undefined, false);
      }
      if (typeof x !== "number" || typeof y !== "number") {
        throw new ComputerError("INTERNAL_ERROR", "click 需要提供有效 ref 或 (x, y) 坐标");
      }
      const res = await requestComputerMain<Record<string, unknown>>(
        "click",
        {
          x,
          y,
          button: input.button || "left",
          stepLabel: input.stepLabel || "点击目标位置",
        },
        { taskId, runId },
      );
      await audit(true, undefined, `click (${x},${y})`);
      return res;
    }

    if (input.action === "scroll") {
      resolveObservedElement(s, undefined, false);
      const res = await requestComputerMain<Record<string, unknown>>(
        "scroll",
        {
          x: input.x,
          y: input.y,
          deltaX: input.deltaX ?? 0,
          deltaY: input.deltaY ?? -3,
          stepLabel: input.stepLabel || "滚动页面",
        },
        { taskId, runId },
      );
      await audit(true, undefined, `scroll dy=${input.deltaY ?? -3}`);
      return res;
    }

    if (input.action === "drag") {
      resolveObservedElement(s, undefined, false);
      if (
        typeof input.x !== "number" ||
        typeof input.y !== "number" ||
        typeof input.endX !== "number" ||
        typeof input.endY !== "number"
      ) {
        throw new ComputerError("INTERNAL_ERROR", "drag 需要提供起点 (x, y) 与终点 (endX, endY)");
      }
      const res = await requestComputerMain<Record<string, unknown>>(
        "drag",
        {
          x: input.x,
          y: input.y,
          endX: input.endX,
          endY: input.endY,
          stepLabel: input.stepLabel || "拖拽元素",
        },
        { taskId, runId },
      );
      await audit(true, undefined, "drag");
      return res;
    }

    if (input.action === "type_text") {
      const targetEl = input.ref
        ? resolveObservedElement(s, input.ref, true)
        : (resolveObservedElement(s, undefined, false), null);
      const text = typeof input.text === "string" ? input.text : "";
      if (!text) throw new ComputerError("INTERNAL_ERROR", "type_text 需要提供非空 text");
      const res = await requestComputerMain<Record<string, unknown>>(
        "type_text",
        {
          text,
          ...(targetEl ? { ref: targetEl.ref } : {}),
          observationId: s.lastObservation?.observationId,
          stepLabel: input.stepLabel || "输入文字",
        },
        { taskId, runId },
      );
      // 审计中绝不记录原始键入内容
      await audit(true, undefined, `type_text len=${text.length}`);
      return res;
    }

    if (input.action === "key") {
      resolveObservedElement(s, undefined, false);
      if (!input.key) throw new ComputerError("INTERNAL_ERROR", "key 需要提供按键名称");
      const res = await requestComputerMain<Record<string, unknown>>(
        "key",
        {
          key: input.key,
          modifiers: Array.isArray(input.modifiers) ? input.modifiers : [],
          stepLabel: input.stepLabel || `按键 ${input.key}`,
        },
        { taskId, runId },
      );
      await audit(true, undefined, `key=${input.key}`);
      return res;
    }

    throw new ComputerError("INTERNAL_ERROR", `不支持的电脑操作动作：${String(input.action)}`);
  } catch (err) {
    const code = err instanceof ComputerError ? err.code : "INTERNAL_ERROR";
    const message = err instanceof Error ? err.message : String(err);
    await audit(false, code, message);
    throw err;
  }
};

export const getComputerUiState = async (taskId?: string): Promise<ComputerUiState> => {
  ensureComputerControllerSubscribed();
  const h = getHolder();
  const enabled = getComputerUseEnabledSync();
  const bridgeState = await getComputerBridgeState();
  const effectiveTaskId = taskId || bridgeState.taskId || "";
  const s = effectiveTaskId ? h.sessions.get(effectiveTaskId) : undefined;

  return {
    ...bridgeState,
    enabled,
    needsReobserve: s?.needsReobserve ?? false,
  };
};

/** 前端控制面板动作：接管 / 交还 / 停止 / 解锁确认 */
export const handleComputerUiControl = async (
  taskId: string,
  control:
    | { type: "takeover" }
    | { type: "handback" }
    | { type: "stop" }
    | { type: "resume_unlock" },
): Promise<ComputerUiState> => {
  ensureComputerControllerSubscribed();
  const h = getHolder();
  const s = h.sessions.get(taskId);

  if (control.type === "takeover") {
    if (s) {
      s.generation += 1;
      s.needsReobserve = true;
    }
    await requestComputerMain("takeover", {}, { taskId, runId: s?.runId || "" }).catch(() => {});
  } else if (control.type === "handback") {
    if (s) {
      s.generation += 1;
      s.needsReobserve = true;
    }
    await requestComputerMain("handback", {}, { taskId, runId: s?.runId || "" }).catch(() => {});
  } else if (control.type === "resume_unlock") {
    if (s) {
      s.generation += 1;
      s.needsReobserve = true;
    }
    await requestComputerMain("resume_after_unlock", {}, { taskId, runId: s?.runId || "" }).catch(() => {});
  } else if (control.type === "stop") {
    if (s) {
      s.generation += 1;
      s.lastObservation = null;
      s.needsReobserve = true;
      s.stopped = true;
    }
    await requestComputerMain("stop", {}, { taskId, runId: s?.runId || "" }).catch(() => {});
  }

  return getComputerUiState(taskId);
};

/** 停止任务或取消执行时的统一清理（由 stop-task.ts / task-runner.ts / chat-runner.ts / DELETE 路由调用） */
export const cancelComputerTask = (taskId: string): void => {
  const h = getHolder();
  const s = h.sessions.get(taskId);
  if (s) {
    s.generation += 1;
    s.lastObservation = null;
    s.needsReobserve = true;
    s.stopped = true;
  }
  cancelComputerMain(taskId);
};

export const __resetComputerControllerForTest = (nowFn?: () => number): void => {
  const h = getHolder();
  h.sessions.clear();
  h.now = nowFn ?? (() => Date.now());
};
