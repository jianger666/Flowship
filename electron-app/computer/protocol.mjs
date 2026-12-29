/**
 * Flowship 电脑操作（Computer Use）主进程 ↔ Next 服务端 IPC 协议与常量。
 *
 * 与内置浏览器（electron-app/browser/server-channel.mjs）共享同一条 child_process IPC，
 * 但使用独立的 `computer-*` kind 前缀，两边完全解耦。
 */

export const COMPUTER_PROTOCOL_VERSION = 1;
export const COMPUTER_CAPABILITY_ID = "computer.v1";

/** 电脑操作控制态 */
export const COMPUTER_PHASES = Object.freeze({
  IDLE: "idle",
  RUNNING: "running",
  PAUSED_BY_USER: "paused_by_user",
  PAUSED_SCREEN_LOCKED: "paused_screen_locked",
  AWAITING_UNLOCK_CONFIRM: "awaiting_unlock_confirm",
  STOPPED: "stopped",
});

/** 统一错误码 */
export const COMPUTER_ERROR_CODES = Object.freeze({
  DISABLED: "COMPUTER_USE_DISABLED",
  UNAVAILABLE: "COMPUTER_HELPER_UNAVAILABLE",
  PERMISSION_DENIED_ACCESSIBILITY: "PERMISSION_DENIED_ACCESSIBILITY",
  PERMISSION_DENIED_SCREEN_RECORDING: "PERMISSION_DENIED_SCREEN_RECORDING",
  DESKTOP_LOCKED_BY_OTHER_TASK: "DESKTOP_LOCKED_BY_OTHER_TASK",
  PAUSED_BY_USER: "PAUSED_BY_USER",
  SCREEN_LOCKED: "SCREEN_LOCKED",
  AWAITING_UNLOCK_CONFIRM: "AWAITING_UNLOCK_CONFIRM",
  STOPPED: "STOPPED",
  STALE_OBSERVATION: "STALE_OBSERVATION",
  SENSITIVE_FIELD_BLOCKED: "SENSITIVE_FIELD_BLOCKED",
  BLACK_FRAME_DETECTED: "BLACK_FRAME_DETECTED",
  APP_NOT_FOUND: "APP_NOT_FOUND",
  WINDOW_NOT_FOUND: "WINDOW_NOT_FOUND",
  UNSUPPORTED_PLATFORM: "UNSUPPORTED_PLATFORM",
  INTERNAL_ERROR: "INTERNAL_ERROR",
});

export const isComputerIpcMessage = (msg) =>
  Boolean(msg && typeof msg === "object" && typeof msg.kind === "string" && msg.kind.startsWith("computer-"));

/**
 * 单桌面互斥锁状态机（纯逻辑，供主进程与单测共用）。
 * 同一时刻只允许一个 task 持有桌面输入控制权。
 */
export const createDesktopLock = () => {
  /** @type {{ taskId: string, runId: string, generation: number, appName: string, stepLabel: string, acquiredAt: number } | null} */
  let owner = null;

  return {
    getOwner: () => (owner ? { ...owner } : null),
    acquire: (taskId, runId, appName = "", stepLabel = "") => {
      if (!taskId || !runId) {
        return { ok: false, code: COMPUTER_ERROR_CODES.INTERNAL_ERROR, message: "缺少 taskId 或 runId" };
      }
      if (owner && owner.taskId !== taskId) {
        return {
          ok: false,
          code: COMPUTER_ERROR_CODES.DESKTOP_LOCKED_BY_OTHER_TASK,
          message: `桌面控制权正被其他任务占用，同一时刻仅允许一个任务操作这台电脑`,
          holderTaskId: owner.taskId,
        };
      }
      if (!owner) {
        owner = {
          taskId,
          runId,
          generation: 1,
          appName,
          stepLabel,
          acquiredAt: Date.now(),
        };
      } else {
        if (owner.runId !== runId) {
          owner.runId = runId;
          owner.generation += 1;
        }
        if (appName) owner.appName = appName;
        if (stepLabel) owner.stepLabel = stepLabel;
      }
      return { ok: true, owner: { ...owner } };
    },
    bumpGeneration: (taskId) => {
      if (!owner || (taskId && owner.taskId !== taskId)) return null;
      owner.generation += 1;
      return owner.generation;
    },
    updateStatus: (taskId, appName, stepLabel) => {
      if (!owner || owner.taskId !== taskId) return;
      if (typeof appName === "string") owner.appName = appName;
      if (typeof stepLabel === "string") owner.stepLabel = stepLabel;
    },
    release: (taskId) => {
      if (!owner) return false;
      if (taskId && owner.taskId !== taskId) return false;
      owner = null;
      return true;
    },
  };
};
