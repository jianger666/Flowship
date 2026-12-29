/**
 * 电脑操作轻量化悬浮控制条（Electron BrowserWindow）
 *
 * 设计要求：
 * - 不抢焦点（focusable: false）、不遮挡目标应用主区域（默认停靠主屏右上角外侧安全区）
 * - 展示当前状态：如「正在操作微信 · 查找联系人 [我来操作] [停止]」
 * - 支持「我来操作」「继续」「停止」一键触发，点击直接通知主进程 computerManager
 */

import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const OVERLAY_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; user-select: none; -webkit-user-select: none; }
  html, body {
    width: 100%; height: 100%; overflow: hidden; background: transparent;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Microsoft YaHei", sans-serif;
  }
  .pill {
    display: flex; align-items: center; gap: 10px;
    height: 40px; padding: 0 12px 0 14px;
    border-radius: 999px;
    background: rgba(20, 22, 27, 0.92);
    color: #f5f7fa;
    border: 1px solid rgba(255, 255, 255, 0.14);
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.28);
    backdrop-filter: blur(12px);
    -webkit-app-region: drag;
  }
  .dot {
    width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0;
    background: #22c55e;
  }
  .dot.paused { background: #f59e0b; }
  .dot.locked { background: #ef4444; }
  .label {
    font-size: 12px; line-height: 1; white-space: nowrap;
    overflow: hidden; text-overflow: ellipsis; max-width: 240px;
    color: #e5e7eb;
  }
  .actions {
    display: flex; align-items: center; gap: 6px; margin-left: auto;
    -webkit-app-region: no-drag;
  }
  button {
    border: 0; border-radius: 999px; height: 26px; padding: 0 10px;
    font-size: 12px; font-weight: 500; cursor: pointer;
    transition: opacity 0.12s ease;
  }
  button:hover { opacity: 0.9; }
  .btn-takeover { background: rgba(255, 255, 255, 0.14); color: #fff; }
  .btn-stop { background: #ef4444; color: #fff; }
</style>
</head>
<body>
  <div class="pill">
    <span id="dot" class="dot"></span>
    <span id="label" class="label">正在操作电脑</span>
    <div class="actions">
      <button id="btnTakeover" class="btn-takeover" type="button">我来操作</button>
      <button id="btnStop" class="btn-stop" type="button">停止</button>
    </div>
  </div>
  <script>
    const dotEl = document.getElementById("dot");
    const labelEl = document.getElementById("label");
    const btnTakeover = document.getElementById("btnTakeover");
    const btnStop = document.getElementById("btnStop");
    let currentPhase = "running";

    function render(state) {
      if (!state) return;
      currentPhase = state.phase || "running";
      const app = state.appName ? ("操作" + state.appName) : "操作电脑";
      const step = state.stepLabel ? (" · " + state.stepLabel) : "";
      dotEl.className = "dot";
      btnTakeover.disabled = false;
      if (currentPhase === "paused_by_user") {
        dotEl.classList.add("paused");
        labelEl.textContent = "已暂停 · 你正在操作";
        btnTakeover.textContent = "交还 AI";
      } else if (currentPhase === "paused_screen_locked") {
        dotEl.classList.add("locked");
        labelEl.textContent = "屏幕已锁定 · 操作已暂停";
        btnTakeover.textContent = "已暂停";
        btnTakeover.disabled = true;
      } else if (currentPhase === "awaiting_unlock_confirm") {
        dotEl.classList.add("locked");
        labelEl.textContent = "已解锁 · 需确认继续";
        btnTakeover.textContent = "确认继续";
      } else {
        labelEl.textContent = "正在" + app + step;
        btnTakeover.textContent = "我来操作";
      }
    }

    btnTakeover.addEventListener("click", () => {
      if (!window.__computerOverlay || btnTakeover.disabled) return;
      if (currentPhase === "paused_by_user") window.__computerOverlay.handback();
      else if (currentPhase === "awaiting_unlock_confirm") window.__computerOverlay.resumeAfterUnlock();
      else if (currentPhase === "running") window.__computerOverlay.takeover();
    });
    btnStop.addEventListener("click", () => {
      if (window.__computerOverlay) window.__computerOverlay.stop();
    });
    if (window.__computerOverlay) {
      window.__computerOverlay.onState(render);
    }
  </script>
</body>
</html>`;

/**
 * @param {{ BrowserWindow: any, screen: any, getMainWindow?: () => any, onTakeover: () => void, onHandback: () => void, onResumeAfterUnlock: () => void, onStop: () => void }} deps
 */
export const createComputerOverlay = (deps) => {
  const { BrowserWindow, screen, getMainWindow } = deps;
  /** @type {any} */
  let win = null;
  let lastState = null;

  const pickDisplayWorkArea = (avoidRect) => {
    try {
      if (avoidRect && typeof avoidRect.x === "number" && typeof avoidRect.width === "number" && screen?.getDisplayMatching) {
        const d = screen.getDisplayMatching({
          x: Math.round(avoidRect.x),
          y: Math.round(avoidRect.y),
          width: Math.max(1, Math.round(avoidRect.width)),
          height: Math.max(1, Math.round(avoidRect.height)),
        });
        if (d?.workArea) return d.workArea;
      }
      const mw = getMainWindow?.();
      if (mw && !mw.isDestroyed?.() && typeof mw.getBounds === "function" && screen?.getDisplayMatching) {
        const d = screen.getDisplayMatching(mw.getBounds());
        if (d?.workArea) return d.workArea;
      }
    } catch {
      /* fallback to primary */
    }
    return screen?.getPrimaryDisplay?.()?.workArea ?? { x: 0, y: 0, width: 1440, height: 900 };
  };

  const computeBounds = (avoidRect) => {
    const width = 430;
    const height = 44;
    const wa = pickDisplayWorkArea(avoidRect);
    // 默认放当前目标窗口（或主窗口）所在屏幕右上角安全区；如果与目标窗口重叠则放底部居中
    let x = Math.round(wa.x + wa.width - width - 16);
    let y = Math.round(wa.y + 12);
    if (avoidRect && typeof avoidRect.x === "number") {
      const overlaps =
        x < avoidRect.x + avoidRect.width &&
        x + width > avoidRect.x &&
        y < avoidRect.y + avoidRect.height &&
        y + height > avoidRect.y;
      if (overlaps) {
        x = Math.round(wa.x + (wa.width - width) / 2);
        y = Math.round(wa.y + wa.height - height - 16);
      }
    }
    return { x, y, width, height };
  };

  const ensureWindow = () => {
    if (win && !win.isDestroyed()) return win;
    const bounds = computeBounds(null);
    win = new BrowserWindow({
      ...bounds,
      frame: false,
      transparent: true,
      resizable: false,
      movable: true,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      alwaysOnTop: true,
      focusable: false,
      skipTaskbar: true,
      hasShadow: false,
      show: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        preload: path.join(__dirname, "overlay-preload.cjs"),
      },
    });
    try {
      win.setAlwaysOnTop(true, "floating");
      win.setVisibleOnAllWorkspaces?.(true, { visibleOnFullScreen: true });
      win.setContentProtection?.(true);
    } catch {
      /* best-effort */
    }
    win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(OVERLAY_HTML)}`);
    win.webContents.once("did-finish-load", () => {
      if (lastState && win && !win.isDestroyed()) {
        win.webContents.send("computer-overlay:state", lastState);
      }
    });
    win.on("closed", () => {
      win = null;
    });
    return win;
  };

  return {
    show: (state, avoidRect) => {
      if (!BrowserWindow) return;
      lastState = state;
      const w = ensureWindow();
      const wasVisible = w.isVisible();
      if (avoidRect || !wasVisible) {
        const b = computeBounds(avoidRect ?? null);
        try {
          w.setBounds(b, false);
        } catch {
          /* ignore */
        }
      }
      if (!wasVisible) {
        if (typeof w.showInactive === "function") w.showInactive();
        else w.show();
      }
      if (!w.webContents.isLoading()) {
        w.webContents.send("computer-overlay:state", state);
      }
    },
    hide: () => {
      lastState = null;
      if (win && !win.isDestroyed() && win.isVisible()) {
        win.hide();
      }
    },
    destroy: () => {
      lastState = null;
      if (win && !win.isDestroyed()) {
        win.destroy();
      }
      win = null;
    },
    isOverlaySender: (webContents) => Boolean(win && !win.isDestroyed() && win.webContents === webContents),
  };
};
