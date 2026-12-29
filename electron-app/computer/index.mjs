/**
 * Flowship 电脑操作（Computer Use）Electron 主进程管理器。
 *
 * 职责：
 * 1. 管理本地原生 helper 进程（macOS Swift daemon；Windows 待实机实现）
 * 2. 维护单桌面互斥锁、用户接管 / 紧急停止、锁屏暂停与解锁确认状态机
 * 3. 管理悬浮状态条（不抢焦点、不遮挡目标窗口）
 * 4. 通过 `computer-*` IPC 与 Next server 通信，并通过 `computer:*` IPC 给主窗口设置页/任务栏提供能力
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  COMPUTER_CAPABILITY_ID,
  COMPUTER_ERROR_CODES,
  COMPUTER_PHASES,
  COMPUTER_PROTOCOL_VERSION,
  createDesktopLock,
  isComputerIpcMessage,
} from "./protocol.mjs";
import { createComputerOverlay } from "./overlay.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const HELPER_TIMEOUT_MS = 20_000;
const OVERLAY_ACTIVE_PHASES = new Set([
  COMPUTER_PHASES.RUNNING,
  COMPUTER_PHASES.PAUSED_BY_USER,
  COMPUTER_PHASES.PAUSED_SCREEN_LOCKED,
  COMPUTER_PHASES.AWAITING_UNLOCK_CONFIRM,
]);

/** 需要持锁且处于 running 态才能执行的底层操作 */
const LOCKED_RUNNING_OPS = new Set([
  "open_app",
  "focus_window",
  "observe",
  "invoke",
  "click",
  "scroll",
  "drag",
  "type_text",
  "key",
  "capture",
  "clipboard_set_file",
]);

/**
 * 解析当前平台的桌面控制助手启动方式（macOS Swift 原生二进制 / Windows .exe 或免编译 PowerShell 回落）。
 * @param {any} app
 * @param {string} [platform]
 * @param {{ existsSync?: (p: string) => boolean, resourcesPath?: string, repoRoot?: string }} [opts]
 * @returns {{ command: string, args: string[], kind: string } | null}
 */
export const resolveHelperLaunchSpec = (app, platform = process.platform, opts = {}) => {
  const checkExists = opts.existsSync ?? existsSync;
  const resourcesPath = opts.resourcesPath ?? process.resourcesPath;
  const repoRoot = opts.repoRoot ?? path.resolve(__dirname, "..", "..");

  if (platform === "darwin") {
    const candidates = [];
    if (app?.isPackaged && resourcesPath) {
      candidates.push(path.join(resourcesPath, "computer-helper", "flowship-computer-helper"));
    }
    candidates.push(path.join(repoRoot, "dist", "computer-helper", "mac", "flowship-computer-helper"));
    candidates.push(path.join(__dirname, "native", "mac", "bin", "flowship-computer-helper"));
    for (const p of candidates) {
      if (checkExists(p)) return { command: p, args: [], kind: "mac-native" };
    }
    return null;
  }

  if (platform === "win32") {
    const exeCandidates = [];
    if (app?.isPackaged && resourcesPath) {
      exeCandidates.push(path.join(resourcesPath, "computer-helper", "flowship-computer-helper.exe"));
    }
    exeCandidates.push(path.join(repoRoot, "dist", "computer-helper", "win", "flowship-computer-helper.exe"));
    exeCandidates.push(path.join(__dirname, "native", "win", "bin", "flowship-computer-helper.exe"));
    for (const p of exeCandidates) {
      if (checkExists(p)) return { command: p, args: [], kind: "win-native" };
    }

    const ps1Candidates = [];
    if (app?.isPackaged && resourcesPath) {
      ps1Candidates.push(path.join(resourcesPath, "computer-helper", "ComputerHelper.ps1"));
    }
    ps1Candidates.push(path.join(__dirname, "native", "win", "ComputerHelper.ps1"));
    for (const p of ps1Candidates) {
      if (checkExists(p)) {
        return {
          command: "powershell.exe",
          args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-STA", "-File", p],
          kind: "win-powershell",
        };
      }
    }
    return null;
  }

  return null;
};

/**
 * @param {{
 *   app: any,
 *   BrowserWindow: any,
 *   screen: any,
 *   ipcMain: any,
 *   shell: any,
 *   getMainWindow: () => any,
 *   isTrustedIpcSender: (e: any, channel: string) => boolean,
 *   log?: (msg: string) => void,
 * }} deps
 */
export const createComputerManager = (deps) => {
  const { app, BrowserWindow, screen, ipcMain, shell, getMainWindow, isTrustedIpcSender, log = () => {} } = deps;

  const lock = createDesktopLock();
  let phase = COMPUTER_PHASES.IDLE;
  let screenLocked = false;
  let lastReason = "";
  let destroyed = false;

  /** @type {any} */
  let serverProc = null;
  /** @type {(() => void) | null} */
  let detachServerListeners = null;

  /** @type {import("node:child_process").ChildProcess | null} */
  let helperProc = null;
  let helperBuffer = "";
  let helperNextId = 1;
  /** @type {Map<number, { resolve: Function, reject: Function, timer: NodeJS.Timeout }>} */
  const helperPending = new Map();

  const overlay = createComputerOverlay({
    BrowserWindow,
    screen,
    getMainWindow,
    onTakeover: () => handleTakeover(),
    onHandback: () => handleHandback(),
    onResumeAfterUnlock: () => handleResumeAfterUnlock(),
    onStop: () => handleStop(),
  });

  const getStateSnapshot = () => {
    const owner = lock.getOwner();
    return {
      phase,
      screenLocked,
      taskId: owner?.taskId ?? null,
      runId: owner?.runId ?? null,
      generation: owner?.generation ?? 0,
      appName: owner?.appName ?? "",
      stepLabel: owner?.stepLabel ?? "",
      reason: lastReason,
      platform: process.platform,
      helperAvailable: Boolean(resolveHelperLaunchSpec(app)),
    };
  };

  const sendToServer = (msg) => {
    if (!serverProc || serverProc.connected === false || typeof serverProc.send !== "function") return false;
    try {
      serverProc.send({ v: COMPUTER_PROTOCOL_VERSION, ...msg });
      return true;
    } catch (err) {
      log(`[computer] 发往 server 失败：${err?.message || err}`);
      return false;
    }
  };

  const pushStateToRendererAndOverlay = (avoidRect = null) => {
    const snap = getStateSnapshot();
    try {
      const mw = getMainWindow?.();
      if (mw && !mw.isDestroyed()) {
        mw.webContents.send("computer:state", snap);
      }
    } catch {
      /* ignore */
    }
    if (OVERLAY_ACTIVE_PHASES.has(phase) && snap.taskId) {
      overlay.show(snap, avoidRect);
    } else {
      overlay.hide();
    }
  };

  const emitServerEvent = (name, data = {}) => {
    const snap = getStateSnapshot();
    sendToServer({
      kind: "computer-evt",
      name,
      taskId: snap.taskId,
      data: { ...data, state: snap },
    });
  };

  const setInputMonitoring = (enabled) => {
    if (!helperProc || helperProc.killed || !helperProc.stdin?.writable) return;
    void callHelper("set_input_monitoring", { enabled: enabled === true }).catch(() => {});
  };

  const abortHelperInput = () => {
    if (!helperProc || helperProc.killed || !helperProc.stdin?.writable) return;
    void callHelper("abort_input", {}).catch(() => {});
  };

  const handleTakeover = (reason = "用户主动接管桌面操作") => {
    const owner = lock.getOwner();
    if (!owner) return getStateSnapshot();
    if (phase === COMPUTER_PHASES.PAUSED_BY_USER) return getStateSnapshot();
    phase = COMPUTER_PHASES.PAUSED_BY_USER;
    lastReason = reason;
    lock.bumpGeneration(owner.taskId);
    abortHelperInput();
    setInputMonitoring(false);
    log(`[computer] 用户接管 taskId=${owner.taskId} reason=${reason}`);
    pushStateToRendererAndOverlay();
    emitServerEvent("user_takeover", { reason });
    return getStateSnapshot();
  };

  const handleHandback = () => {
    const owner = lock.getOwner();
    if (!owner) return getStateSnapshot();
    if (screenLocked) {
      phase = COMPUTER_PHASES.PAUSED_SCREEN_LOCKED;
      pushStateToRendererAndOverlay();
      return getStateSnapshot();
    }
    if (phase !== COMPUTER_PHASES.PAUSED_BY_USER) return getStateSnapshot();
    phase = COMPUTER_PHASES.RUNNING;
    lastReason = "";
    lock.bumpGeneration(owner.taskId);
    setInputMonitoring(true);
    log(`[computer] 用户交还控制权 taskId=${owner.taskId}`);
    pushStateToRendererAndOverlay();
    emitServerEvent("user_handback", {});
    return getStateSnapshot();
  };

  const handleResumeAfterUnlock = () => {
    const owner = lock.getOwner();
    if (!owner) return getStateSnapshot();
    if (screenLocked) return getStateSnapshot();
    if (phase !== COMPUTER_PHASES.AWAITING_UNLOCK_CONFIRM) return getStateSnapshot();
    phase = COMPUTER_PHASES.RUNNING;
    lastReason = "";
    lock.bumpGeneration(owner.taskId);
    setInputMonitoring(true);
    log(`[computer] 解锁后用户确认继续 taskId=${owner.taskId}`);
    pushStateToRendererAndOverlay();
    emitServerEvent("unlock_confirmed", {});
    return getStateSnapshot();
  };

  const handleStop = (reason = "用户停止了电脑操作") => {
    const owner = lock.getOwner();
    const prevTaskId = owner?.taskId ?? null;
    phase = COMPUTER_PHASES.STOPPED;
    lastReason = reason;
    abortHelperInput();
    setInputMonitoring(false);
    lock.release();
    log(`[computer] 停止操作 taskId=${prevTaskId ?? "-"} reason=${reason}`);
    pushStateToRendererAndOverlay();
    sendToServer({
      kind: "computer-evt",
      name: "user_stop",
      taskId: prevTaskId,
      data: { reason, state: getStateSnapshot() },
    });
    // 回到 idle 以便后续新任务可重新获取锁
    phase = COMPUTER_PHASES.IDLE;
    return getStateSnapshot();
  };

  const rejectAllHelperPending = (code, message) => {
    for (const [id, item] of helperPending.entries()) {
      clearTimeout(item.timer);
      helperPending.delete(id);
      item.reject({ code, message });
    }
  };

  const handleHelperLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      log(`[computer-helper] 非 JSON 输出：${trimmed.slice(0, 160)}`);
      return;
    }
    // 异步事件（全局紧急停止快捷键；日常动鼠标/打字不再自动接管，手动接管由悬浮条/底栏「我来操作」显式触发）
    if (typeof msg.event === "string") {
      if (msg.event === "emergency_stop") {
        if (lock.getOwner()) {
          handleStop("检测到紧急停止快捷键，已立即中止操作");
        }
      }
      return;
    }
    if (typeof msg.id === "number") {
      const pending = helperPending.get(msg.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      helperPending.delete(msg.id);
      if (msg.ok) {
        pending.resolve(msg.result ?? {});
      } else {
        pending.reject({
          code: msg.error?.code || COMPUTER_ERROR_CODES.INTERNAL_ERROR,
          message: msg.error?.message || "原生桌面助手返回错误",
        });
      }
    }
  };

  const ensureHelper = () => {
    if (destroyed) {
      throw { code: COMPUTER_ERROR_CODES.UNAVAILABLE, message: "应用正在退出，电脑操作已停用" };
    }
    if (process.platform !== "darwin" && process.platform !== "win32") {
      throw {
        code: COMPUTER_ERROR_CODES.UNSUPPORTED_PLATFORM,
        message: `当前平台（${process.platform}）暂不支持本机桌面操作（支持 macOS 与 Windows）`,
      };
    }
    if (helperProc && !helperProc.killed && helperProc.exitCode === null) {
      return helperProc;
    }
    const spec = resolveHelperLaunchSpec(app);
    if (!spec) {
      throw {
        code: COMPUTER_ERROR_CODES.UNAVAILABLE,
        message: `未找到 ${process.platform} 桌面控制助手，请先运行 node scripts/build-computer-helper.mjs`,
      };
    }
    const child = spawn(spec.command, spec.args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    helperProc = child;
    helperBuffer = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      helperBuffer += chunk;
      let idx = helperBuffer.indexOf("\n");
      while (idx !== -1) {
        const line = helperBuffer.slice(0, idx);
        helperBuffer = helperBuffer.slice(idx + 1);
        handleHelperLine(line);
        idx = helperBuffer.indexOf("\n");
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d) => {
      const s = String(d).trim();
      if (s) log(`[computer-helper:err] ${s.slice(0, 300)}`);
    });
    child.on("exit", (code, signal) => {
      if (helperProc === child) helperProc = null;
      log(`[computer-helper] 退出 code=${code} signal=${signal}`);
      rejectAllHelperPending(COMPUTER_ERROR_CODES.UNAVAILABLE, "桌面操作原生助手意外退出");
    });
    child.on("error", (err) => {
      if (helperProc === child) helperProc = null;
      log(`[computer-helper] 启动失败：${err?.message || err}`);
      rejectAllHelperPending(COMPUTER_ERROR_CODES.UNAVAILABLE, `无法启动桌面操作原生助手：${err?.message || err}`);
    });
    return child;
  };

  const callHelper = (cmd, args = {}, timeoutMs = HELPER_TIMEOUT_MS) => {
    const child = ensureHelper();
    const id = helperNextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        helperPending.delete(id);
        reject({ code: COMPUTER_ERROR_CODES.INTERNAL_ERROR, message: `桌面操作指令 ${cmd} 超时（${timeoutMs}ms）` });
      }, timeoutMs);
      helperPending.set(id, { resolve, reject, timer });
      try {
        child.stdin.write(`${JSON.stringify({ id, cmd, args })}\n`);
      } catch (err) {
        clearTimeout(timer);
        helperPending.delete(id);
        reject({ code: COMPUTER_ERROR_CODES.UNAVAILABLE, message: `写入桌面操作助手失败：${err?.message || err}` });
      }
    });
  };

  const openPermissionSettings = async (kind) => {
    if (process.platform === "win32") {
      try {
        await shell.openExternal("ms-settings:privacy");
        return { ok: true };
      } catch (err) {
        return { ok: false, message: err?.message || String(err) };
      }
    }
    if (process.platform !== "darwin") return { ok: false, message: "当前平台不支持此权限跳转" };
    const url =
      kind === "screen_recording" || kind === "screenRecording"
        ? "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
        : "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility";
    try {
      await shell.openExternal(url);
      return { ok: true };
    } catch (err) {
      return { ok: false, message: err?.message || String(err) };
    }
  };

  const dispatchServerOp = async (op, args, ctx) => {
    const { taskId, runId } = ctx;
    if (op === "get_state") {
      return getStateSnapshot();
    }
    if (op === "check_permissions") {
      if (process.platform !== "darwin" && process.platform !== "win32") {
        const msg = "当前平台暂不支持本机桌面操作";
        return {
          ok: false,
          platform: process.platform,
          supported: false,
          accessibility: false,
          screenRecording: false,
          helperAvailable: false,
          error: msg,
          message: msg,
        };
      }
      const spec = resolveHelperLaunchSpec(app);
      if (!spec) {
        const msg = "未找到本地桌面控制助手";
        return {
          ok: false,
          platform: process.platform,
          supported: true,
          accessibility: false,
          screenRecording: false,
          helperAvailable: false,
          error: msg,
          message: msg,
        };
      }
      try {
        const res = await callHelper("check_permissions", {});
        return { ok: true, platform: process.platform, supported: true, helperAvailable: true, ...res };
      } catch (err) {
        const msg = err?.message || String(err);
        return {
          ok: false,
          platform: process.platform,
          supported: true,
          accessibility: false,
          screenRecording: false,
          helperAvailable: true,
          error: msg,
          message: msg,
        };
      }
    }
    if (op === "open_permission_settings") {
      return openPermissionSettings(args?.kind);
    }
    if (op === "acquire_lock") {
      if (screenLocked || phase === COMPUTER_PHASES.PAUSED_SCREEN_LOCKED) {
        throw { code: COMPUTER_ERROR_CODES.SCREEN_LOCKED, message: "电脑当前已锁屏，请解锁并确认后再继续" };
      }
      if (phase === COMPUTER_PHASES.AWAITING_UNLOCK_CONFIRM) {
        throw {
          code: COMPUTER_ERROR_CODES.AWAITING_UNLOCK_CONFIRM,
          message: "电脑已解锁，需先由用户确认继续并重新核对目标窗口",
        };
      }
      if (phase === COMPUTER_PHASES.PAUSED_BY_USER) {
        throw {
          code: COMPUTER_ERROR_CODES.PAUSED_BY_USER,
          message: "当前已暂停交由用户操作，请立即停手，等待用户点击「交还 AI」或直接回复「继续」后再重新查看窗口继续",
        };
      }
      const res = lock.acquire(taskId, runId, args?.appName || "", args?.stepLabel || "");
      if (!res.ok) throw { code: res.code, message: res.message };
      if (phase === COMPUTER_PHASES.IDLE || phase === COMPUTER_PHASES.STOPPED) {
        phase = COMPUTER_PHASES.RUNNING;
        lastReason = "";
        setInputMonitoring(true);
      }
      pushStateToRendererAndOverlay(args?.avoidRect ?? null);
      return { owner: res.owner, state: getStateSnapshot() };
    }
    if (op === "release_lock") {
      const released = lock.release(taskId);
      if (released) {
        phase = COMPUTER_PHASES.IDLE;
        lastReason = "";
        setInputMonitoring(false);
        pushStateToRendererAndOverlay();
      }
      return { released, state: getStateSnapshot() };
    }
    if (op === "update_status") {
      lock.updateStatus(taskId, args?.appName, args?.stepLabel);
      pushStateToRendererAndOverlay(args?.avoidRect ?? null);
      return getStateSnapshot();
    }
    if (op === "takeover") {
      return handleTakeover(args?.reason || "用户主动接管桌面操作");
    }
    if (op === "handback") {
      return handleHandback();
    }
    if (op === "resume_after_unlock") {
      return handleResumeAfterUnlock();
    }
    if (op === "stop") {
      return handleStop(args?.reason || "用户停止了电脑操作");
    }

    // 锁屏状态下拒绝一切采集与输入
    if (screenLocked) {
      throw { code: COMPUTER_ERROR_CODES.SCREEN_LOCKED, message: "电脑已锁屏，采集与输入已立即暂停" };
    }
    if (phase === COMPUTER_PHASES.AWAITING_UNLOCK_CONFIRM) {
      throw {
        code: COMPUTER_ERROR_CODES.AWAITING_UNLOCK_CONFIRM,
        message: "电脑已解锁，需先由用户确认继续并重新核对目标窗口",
      };
    }

    if (LOCKED_RUNNING_OPS.has(op)) {
      const owner = lock.getOwner();
      if (!owner || owner.taskId !== taskId) {
        throw {
          code: COMPUTER_ERROR_CODES.DESKTOP_LOCKED_BY_OTHER_TASK,
          message: owner
            ? "桌面控制权正被其他任务占用，同一时刻仅允许一个任务操作这台电脑"
            : "当前任务未持有桌面控制权，请先获取锁",
        };
      }
      if (phase === COMPUTER_PHASES.PAUSED_BY_USER) {
        throw {
          code: COMPUTER_ERROR_CODES.PAUSED_BY_USER,
          message: "当前已暂停交由用户操作，请立即停手，等待用户点击「交还 AI」或直接回复「继续」后再重新查看窗口继续",
        };
      }
      if (phase !== COMPUTER_PHASES.RUNNING) {
        throw {
          code: COMPUTER_ERROR_CODES.STOPPED,
          message: "电脑操作已停止或暂停，无法继续执行输入或采集",
        };
      }
      if (args?.stepLabel || args?.appName) {
        lock.updateStatus(taskId, args?.appName, args?.stepLabel);
        pushStateToRendererAndOverlay(args?.avoidRect ?? null);
      }
    }

    const helperRes = await callHelper(op, args || {});
    // 若操作返回了目标窗口边界，同步刷新悬浮控制条停靠屏与避让区
    const rect = helperRes?.windowBounds ?? helperRes?.window?.bounds ?? null;
    if (rect && typeof rect.x === "number" && OVERLAY_ACTIVE_PHASES.has(phase)) {
      pushStateToRendererAndOverlay(rect);
    }
    return helperRes;
  };

  const handleServerMessage = (msg) => {
    if (!isComputerIpcMessage(msg)) return;
    if (msg.kind === "computer-hello") {
      sendToServer({
        kind: "computer-hello-ack",
        platform: process.platform,
        capabilities: [COMPUTER_CAPABILITY_ID],
        helperAvailable: Boolean(resolveHelperLaunchSpec(app)),
      });
      return;
    }
    if (msg.kind === "computer-cancel") {
      if (typeof msg.taskId === "string" && msg.taskId) {
        const owner = lock.getOwner();
        if (owner && owner.taskId === msg.taskId) {
          log(`[computer] 收到 server 取消 taskId=${msg.taskId}，释放桌面控制权`);
          phase = COMPUTER_PHASES.IDLE;
          lastReason = "";
          abortHelperInput();
          setInputMonitoring(false);
          lock.release(msg.taskId);
          pushStateToRendererAndOverlay();
        }
      }
      return;
    }
    if (msg.kind === "computer-req") {
      const { id, taskId, runId, op, args } = msg;
      if (typeof id !== "number") return;
      void dispatchServerOp(op, args || {}, { taskId: String(taskId || ""), runId: String(runId || "") })
        .then((result) => {
          sendToServer({ kind: "computer-res", id, ok: true, result });
        })
        .catch((err) => {
          const code = err?.code || COMPUTER_ERROR_CODES.INTERNAL_ERROR;
          const message = err?.message || String(err);
          sendToServer({ kind: "computer-res", id, ok: false, error: { code, message } });
        });
    }
  };

  return {
    attachServerProc: (proc) => {
      if (detachServerListeners) {
        detachServerListeners();
        detachServerListeners = null;
      }
      serverProc = proc;
      if (!proc) return;
      const onMsg = (m) => handleServerMessage(m);
      const onExit = () => {
        if (serverProc === proc) {
          serverProc = null;
          if (lock.getOwner()) {
            phase = COMPUTER_PHASES.IDLE;
            abortHelperInput();
            setInputMonitoring(false);
            lock.release();
            pushStateToRendererAndOverlay();
          }
        }
      };
      proc.on("message", onMsg);
      proc.on("exit", onExit);
      proc.on("disconnect", onExit);
      detachServerListeners = () => {
        const off = (ev, fn) => (proc.off ?? proc.removeListener)?.call(proc, ev, fn);
        off("message", onMsg);
        off("exit", onExit);
        off("disconnect", onExit);
      };
    },

    registerIpc: () => {
      ipcMain.handle("computer:checkPermissions", async (e) => {
        if (!isTrustedIpcSender(e, "computer:checkPermissions")) throw new Error("untrusted ipc sender");
        return dispatchServerOp("check_permissions", {}, { taskId: "", runId: "" });
      });
      ipcMain.handle("computer:openPermissionSettings", async (e, kind) => {
        if (!isTrustedIpcSender(e, "computer:openPermissionSettings")) throw new Error("untrusted ipc sender");
        return openPermissionSettings(kind);
      });
      ipcMain.handle("computer:getState", (e) => {
        if (!isTrustedIpcSender(e, "computer:getState")) throw new Error("untrusted ipc sender");
        return getStateSnapshot();
      });
      ipcMain.handle("computer:takeover", (e) => {
        if (!isTrustedIpcSender(e, "computer:takeover")) throw new Error("untrusted ipc sender");
        return { ok: true, state: handleTakeover() };
      });
      ipcMain.handle("computer:handback", (e) => {
        if (!isTrustedIpcSender(e, "computer:handback")) throw new Error("untrusted ipc sender");
        return { ok: true, state: handleHandback() };
      });
      ipcMain.handle("computer:resumeAfterUnlock", (e) => {
        if (!isTrustedIpcSender(e, "computer:resumeAfterUnlock")) throw new Error("untrusted ipc sender");
        return { ok: true, state: handleResumeAfterUnlock() };
      });
      ipcMain.handle("computer:stop", (e) => {
        if (!isTrustedIpcSender(e, "computer:stop")) throw new Error("untrusted ipc sender");
        return { ok: true, state: handleStop() };
      });

      // 悬浮控制条专用通道（按 sender 身份严格校验）
      const dispatchOverlayAction = (action) => {
        if (action === "takeover") handleTakeover();
        else if (action === "handback") handleHandback();
        else if (action === "resumeAfterUnlock") handleResumeAfterUnlock();
        else if (action === "stop") handleStop();
      };
      ipcMain.on("computer-overlay:action", (e, action) => {
        if (!overlay.isOverlaySender(e.sender)) return;
        dispatchOverlayAction(action);
      });
      ipcMain.on("computer-overlay:takeover", (e) => {
        if (!overlay.isOverlaySender(e.sender)) return;
        dispatchOverlayAction("takeover");
      });
      ipcMain.on("computer-overlay:handback", (e) => {
        if (!overlay.isOverlaySender(e.sender)) return;
        dispatchOverlayAction("handback");
      });
      ipcMain.on("computer-overlay:resumeAfterUnlock", (e) => {
        if (!overlay.isOverlaySender(e.sender)) return;
        dispatchOverlayAction("resumeAfterUnlock");
      });
      ipcMain.on("computer-overlay:stop", (e) => {
        if (!overlay.isOverlaySender(e.sender)) return;
        dispatchOverlayAction("stop");
      });
    },

    onScreenLocked: () => {
      screenLocked = true;
      const owner = lock.getOwner();
      if (owner) {
        phase = COMPUTER_PHASES.PAUSED_SCREEN_LOCKED;
        lastReason = "系统已锁屏或进入休眠，已立即停止采集与输入";
        lock.bumpGeneration(owner.taskId);
        abortHelperInput();
        setInputMonitoring(false);
        log(`[computer] 锁屏暂停 taskId=${owner.taskId}`);
        pushStateToRendererAndOverlay();
        emitServerEvent("screen_locked", { reason: lastReason });
      }
    },

    onScreenUnlocked: () => {
      screenLocked = false;
      const owner = lock.getOwner();
      if (owner && phase === COMPUTER_PHASES.PAUSED_SCREEN_LOCKED) {
        phase = COMPUTER_PHASES.AWAITING_UNLOCK_CONFIRM;
        lastReason = "已解锁，等待你确认继续并重新核对目标窗口";
        log(`[computer] 屏幕已解锁，等待用户确认继续 taskId=${owner.taskId}`);
        pushStateToRendererAndOverlay();
        emitServerEvent("screen_unlocked", { reason: lastReason });
      }
    },

    onSystemResume: () => {
      // 休眠恢复时，系统若未开启「睡眠后立即锁屏」可能不会触发 unlock-screen；
      // 同步查询一次原生 helper 的实时会话锁态，避免 screenLocked 永久卡在 true。
      if (!screenLocked) return;
      const transitionIfUnlocked = (locked) => {
        if (locked) return;
        screenLocked = false;
        const owner = lock.getOwner();
        if (owner && phase === COMPUTER_PHASES.PAUSED_SCREEN_LOCKED) {
          phase = COMPUTER_PHASES.AWAITING_UNLOCK_CONFIRM;
          lastReason = "系统已从休眠恢复，等待你确认继续并重新核对目标窗口";
          log(`[computer] 休眠恢复且桌面已解锁，等待用户确认继续 taskId=${owner.taskId}`);
          pushStateToRendererAndOverlay();
          emitServerEvent("screen_unlocked", { reason: lastReason });
        }
      };
      if (resolveHelperLaunchSpec(app)) {
        void callHelper("check_permissions", {}, 4000)
          .then((res) => transitionIfUnlocked(res?.sessionLocked === true))
          .catch(() => transitionIfUnlocked(false));
      } else {
        transitionIfUnlocked(false);
      }
    },

    isOverlayWindow: (w) => {
      if (!w || w.isDestroyed?.()) return false;
      return overlay.isOverlaySender(w.webContents);
    },

    destroy: () => {
      destroyed = true;
      if (detachServerListeners) {
        detachServerListeners();
        detachServerListeners = null;
      }
      overlay.destroy();
      rejectAllHelperPending(COMPUTER_ERROR_CODES.UNAVAILABLE, "应用正在退出");
      if (helperProc && !helperProc.killed) {
        try {
          helperProc.stdin?.write(`${JSON.stringify({ id: helperNextId++, cmd: "quit", args: {} })}\n`);
        } catch {
          /* ignore */
        }
        try {
          helperProc.kill();
        } catch {
          /* ignore */
        }
        helperProc = null;
      }
    },
  };
};
