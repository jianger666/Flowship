/**
 * Google Antigravity CLI（`agy`）管理模块
 *
 * 定位：可选内置提供方（零影响未启用 Antigravity 的用户）。
 * 负责 `agy` 二进制探测、安装、浏览器 OAuth 登录、取消登录、模型列表解析与配额探测。
 *
 * 参考 `feishu-cli.ts` 的单例状态机模式：
 * - 所有子进程均使用 `stripHostInjectedEnvAndGitToken()`，避免泄漏宿主环境变量与 GitLab PAT
 * - 状态探测带内存缓存与代数防覆盖，安装 / 登录完成或手动刷新时立即失效
 */

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { constants as fsConstants, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { buildOpenUrlSpec } from "@/lib/local-file-os";
import type { ModelOption } from "@/lib/types";

import { stripHostInjectedEnvAndGitToken } from "./host-env";

const execFileAsync = promisify(execFile);
const isWin = process.platform === "win32";

export interface AntigravityCliStatus {
  installed: boolean;
  binaryPath?: string;
  version?: string;
  loggedIn?: boolean;
  authDetail?: string;
}

export interface AntigravityInstallState {
  running: boolean;
  log: string[];
  error?: string;
  finishedAt?: number;
}

export interface AntigravityLoginState {
  running: boolean;
  authUrl?: string;
  openedUrls?: number;
  tail: string[];
  error?: string;
  exitCode?: number | null;
  cancelRequested?: boolean;
  timedOut?: boolean;
}

interface ManagedChild {
  child: ChildProcess;
  exited: Promise<void>;
  release: () => void;
  terminating?: Promise<void>;
}

const INSTALL_TIMEOUT_MS = 5 * 60_000;
const LOGIN_TIMEOUT_MS = 10 * 60_000;
const CHILD_KILL_GRACE_MS = 3_000;
const CHILD_FORCE_SETTLE_MS = 2_000;
const STATUS_CACHE_TTL_MS = 30_000;

const G = globalThis as unknown as {
  __agyCliInstall?: AntigravityInstallState;
  __agyCliInstallChild?: ManagedChild | null;
  __agyCliInstallCancelRequested?: boolean;
  __agyCliInstallTimedOut?: boolean;
  __agyCliLogin?: AntigravityLoginState | null;
  __agyCliLoginChild?: ManagedChild | null;
  __agyStatusCache?: {
    key: string;
    status: AntigravityCliStatus;
    ts: number;
  } | null;
  __agyStatusGen?: number;
};

/** 常见安装路径候选（Electron / 非登录 shell 启动时 PATH 可能不含 ~/.local/bin） */
export const defaultAgyCandidatePaths = (
  homeDir: string = os.homedir(),
  platform: NodeJS.Platform = process.platform,
): string[] => {
  if (platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA ?? path.join(homeDir, "AppData", "Local");
    return [
      path.join(homeDir, ".local", "bin", "agy.exe"),
      path.join(localAppData, "Programs", "Antigravity", "agy.exe"),
      path.join(localAppData, "Antigravity", "bin", "agy.exe"),
    ];
  }
  return [
    path.join(homeDir, ".local", "bin", "agy"),
    "/opt/homebrew/bin/agy",
    "/usr/local/bin/agy",
    path.join(homeDir, ".antigravity", "bin", "agy"),
  ];
};

const isExecutableFile = async (p: string): Promise<boolean> => {
  try {
    const st = await fs.stat(p);
    if (!st.isFile()) return false;
    if (!isWin) await fs.access(p, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/** 在 PATH 中查找 agy（不抛错） */
const findAgyInPath = async (): Promise<string | null> => {
  const cmd = isWin ? "where" : "which";
  try {
    const { stdout } = await execFileAsync(cmd, ["agy"], {
      timeout: 5_000,
      env: stripHostInjectedEnvAndGitToken(),
    });
    const first = stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find(Boolean);
    if (first && (await isExecutableFile(first))) return first;
  } catch {
    // PATH 中未找到
  }
  return null;
};

/**
 * 解析可用的 `agy` 二进制路径：
 * 1. 用户在设置里手动指定的 `customPath`
 * 2. 系统 `PATH`
 * 3. 官方默认安装位置（`~/.local/bin/agy` 等）
 */
export const resolveAgyBinary = async (
  customPath?: string,
): Promise<string | null> => {
  const manual = customPath?.trim();
  if (manual) {
    if (await isExecutableFile(manual)) return manual;
    return null;
  }
  const inPath = await findAgyInPath();
  if (inPath) return inPath;
  for (const candidate of defaultAgyCandidatePaths()) {
    if (await isExecutableFile(candidate)) return candidate;
  }
  return null;
};

export const invalidateAntigravityStatusCache = (): void => {
  G.__agyStatusGen = (G.__agyStatusGen ?? 0) + 1;
  G.__agyStatusCache = null;
};

const probeAgyVersion = async (bin: string): Promise<string | undefined> => {
  for (const args of [["--version"], ["version"]]) {
    try {
      const { stdout } = await execFileAsync(bin, args, {
        timeout: 10_000,
        env: stripHostInjectedEnvAndGitToken(),
      });
      const m = stdout.match(/\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?/);
      if (m) return m[0];
      const line = stdout.trim().split(/\r?\n/)[0]?.trim();
      if (line) return line.slice(0, 48);
    } catch {
      // 尝试下一种参数
    }
  }
  return undefined;
};

const probeAgyAuth = async (
  bin: string,
): Promise<{ loggedIn: boolean; detail?: string }> => {
  try {
    const { stdout } = await execFileAsync(bin, ["login", "--status"], {
      timeout: 10_000,
      env: stripHostInjectedEnvAndGitToken(),
    });
    const line = stdout.trim().split(/\r?\n/)[0]?.trim();
    return { loggedIn: true, detail: line || "已登录" };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    const out = [e.stdout, e.stderr]
      .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
      .join(" ")
      .trim();
    return {
      loggedIn: false,
      detail: out ? out.slice(0, 100) : "未登录",
    };
  }
};

export const getAntigravityCliStatus = async (
  opts: { binaryPath?: string; force?: boolean } = {},
): Promise<AntigravityCliStatus> => {
  const key = opts.binaryPath?.trim() ?? "";
  const cached = G.__agyStatusCache;
  if (
    !opts.force &&
    cached &&
    cached.key === key &&
    Date.now() - cached.ts < STATUS_CACHE_TTL_MS
  ) {
    return cached.status;
  }

  const gen = (G.__agyStatusGen ??= 0);
  const bin = await resolveAgyBinary(key || undefined);
  if (!bin) {
    const status: AntigravityCliStatus = {
      installed: false,
      authDetail: key ? `未在指定路径找到可执行文件：${key}` : undefined,
    };
    if (G.__agyStatusGen === gen) {
      G.__agyStatusCache = { key, status, ts: Date.now() };
    }
    return status;
  }

  const [version, auth] = await Promise.all([
    probeAgyVersion(bin),
    probeAgyAuth(bin),
  ]);
  const status: AntigravityCliStatus = {
    installed: true,
    binaryPath: bin,
    version,
    loggedIn: auth.loggedIn,
    authDetail: auth.detail,
  };
  if (G.__agyStatusGen === gen) {
    G.__agyStatusCache = { key, status, ts: Date.now() };
  }
  return status;
};

// ----------------- 模型列表解析 -----------------

const HEADER_LINE_RE = /^(?:model|slug|id|name|available|---+|=+)/i;

/**
 * 解析 `agy models` 输出为 Flowship `ModelOption[]`：
 * - 支持两列文本格式：`gemini-4-neon-high   Gemini 4 Neon (High)`
 * - 支持纯 slug 行：`gemini-3-pro`
 * - 兼容 JSON 数组格式（若未来 CLI 增加 JSON 输出）
 */
export const parseAgyModelsOutput = (stdout: string): ModelOption[] => {
  const trimmed = stdout.trim();
  if (!trimmed) return [];

  // 兼容 JSON 输出
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const arr = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === "object" && Array.isArray((parsed as { models?: unknown }).models)
          ? (parsed as { models: unknown[] }).models
          : [];
      const out: ModelOption[] = [];
      const seen = new Set<string>();
      for (const item of arr) {
        if (typeof item === "string" && item.trim() && !seen.has(item.trim())) {
          seen.add(item.trim());
          out.push({ id: item.trim(), displayName: item.trim() });
        } else if (item && typeof item === "object") {
          const obj = item as Record<string, unknown>;
          const id = String(obj.id ?? obj.slug ?? obj.model ?? "").trim();
          if (!id || seen.has(id)) continue;
          seen.add(id);
          const displayName = String(
            obj.displayName ?? obj.display_name ?? obj.name ?? id,
          ).trim();
          const description =
            typeof obj.description === "string" ? obj.description.trim() : undefined;
          out.push({
            id,
            displayName: displayName || id,
            ...(description ? { description } : {}),
          });
        }
      }
      if (out.length > 0) return out;
    } catch {
      // 回落文本逐行解析
    }
  }

  const out: ModelOption[] = [];
  const seen = new Set<string>();
  for (const rawLine of trimmed.split(/\r?\n/)) {
    // 去掉终端 ANSI 颜色码与列表前缀（如 "* " / "- " / "• "）
    const clean = rawLine
      .replace(/\u001b\[[0-9;]*m/g, "")
      .replace(/^\s*(?:[*•-]\s+)?/, "")
      .trim();
    if (!clean || HEADER_LINE_RE.test(clean)) continue;
    // 第一列作为模型 slug（字母/数字/点/横杠/下划线/斜杠）
    const m = /^([a-zA-Z0-9][a-zA-Z0-9._:/-]*)(?:\s{2,}|\t|\s+-\s+|\s+)(.*)$/.exec(clean);
    let id: string;
    let displayName: string;
    if (m) {
      id = m[1].trim();
      displayName = m[2].trim() || id;
    } else if (/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(clean)) {
      id = clean;
      displayName = clean;
    } else {
      continue;
    }
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, displayName });
  }
  return out;
};

/** 调 `agy models` 拉取 Antigravity 可用模型列表 */
export const listAntigravityModels = async (
  opts: { binaryPath?: string } = {},
): Promise<ModelOption[]> => {
  const bin = await resolveAgyBinary(opts.binaryPath);
  if (!bin) {
    throw new Error(
      "未检测到 Antigravity CLI（agy），请先在「设置 → 模型 → Antigravity」一键安装并登录",
    );
  }
  try {
    const { stdout } = await execFileAsync(bin, ["models"], {
      timeout: 15_000,
      env: stripHostInjectedEnvAndGitToken(),
    });
    const models = parseAgyModelsOutput(stdout);
    if (models.length === 0) {
      throw new Error(
        "Antigravity CLI 未返回可用模型，请确认已完成 `agy login` 登录",
      );
    }
    return models;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("未检测到 Antigravity") || msg.includes("未返回可用模型")) {
      throw err;
    }
    throw new Error(`拉取 Antigravity 模型失败（请确认已登录 agy）：${msg}`);
  }
};

// ----------------- 一键安装 -----------------

export const getAntigravityInstallState = (): AntigravityInstallState =>
  (G.__agyCliInstall ??= { running: false, log: [] });

const settleInstall = (
  state: AntigravityInstallState,
  error?: string,
): void => {
  if (!state.running) return;
  state.running = false;
  state.finishedAt = Date.now();
  if (error !== undefined) state.error = error;
  invalidateAntigravityStatusCache();
};

const terminateInstallChild = (
  entry: ManagedChild,
  state: AntigravityInstallState,
): Promise<void> => {
  entry.terminating ??= (async () => {
    const send = (signal: NodeJS.Signals) => {
      if (!isWin && entry.child.pid) {
        try {
          process.kill(-entry.child.pid, signal);
          return;
        } catch {
          // 进程组已退出或不可用，回退到单进程信号
        }
      }
      try {
        entry.child.kill(signal);
      } catch {
        // 进程已退出
      }
    };
    send("SIGTERM");
    await waitOrTimeout(entry.exited, CHILD_KILL_GRACE_MS);
    if (!state.running) return;
    send("SIGKILL");
    await waitOrTimeout(entry.exited, CHILD_FORCE_SETTLE_MS);
    if (!state.running) return;
    entry.release();
    settleInstall(
      state,
      G.__agyCliInstallTimedOut
        ? "安装超时（5 分钟内未完成），已中止，可重试"
        : "安装进程未响应终止信号，已中止，可重试",
    );
  })();
  return entry.terminating;
};

export const startAntigravityInstall = (): boolean => {
  const state = getAntigravityInstallState();
  if (state.running) return false;
  state.running = true;
  state.log = [];
  state.error = undefined;
  G.__agyCliInstallCancelRequested = false;
  G.__agyCliInstallTimedOut = false;

  const log = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    state.log.push(trimmed);
    if (state.log.length > 80) state.log.shift();
    console.log(`[antigravity-cli] ${trimmed}`);
  };

  log("开始安装 Google Antigravity CLI（agy）…");

  const cmd = isWin ? "powershell" : "bash";
  const args = isWin
    ? [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        "irm https://antigravity.google/cli/install.ps1 | iex",
      ]
    : ["-lc", "curl -fsSL https://antigravity.google/cli/install.sh | bash"];

  try {
    const child = spawn(cmd, args, {
      stdio: ["ignore", "pipe", "pipe"],
      detached: !isWin,
      windowsHide: true,
      env: stripHostInjectedEnvAndGitToken(),
    });
    let markExited!: () => void;
    const entry: ManagedChild = {
      child,
      exited: new Promise<void>((resolve) => {
        markExited = resolve;
      }),
      release: () => {
        if (G.__agyCliInstallChild === entry) G.__agyCliInstallChild = null;
        markExited();
      },
    };
    G.__agyCliInstallChild = entry;

    const timeoutTimer = setTimeout(() => {
      if (!state.running) return;
      G.__agyCliInstallTimedOut = true;
      log("安装超时（5 分钟），正在中止…");
      void terminateInstallChild(entry, state);
    }, INSTALL_TIMEOUT_MS);
    timeoutTimer.unref?.();

    const onData = (buf: Buffer) => {
      for (const line of buf.toString("utf8").split(/\r?\n/)) {
        log(line);
      }
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.on("exit", (code) => {
      clearTimeout(timeoutTimer);
      entry.release();
      if (!state.running) return;
      if (code === 0) {
        log("Antigravity CLI 安装完成");
        settleInstall(state);
      } else if (G.__agyCliInstallTimedOut) {
        const errMsg = "安装超时（5 分钟内未完成），已中止，可重试";
        log(errMsg);
        settleInstall(state, errMsg);
      } else if (G.__agyCliInstallCancelRequested) {
        log("已取消安装");
        settleInstall(state);
      } else {
        const errMsg = `安装脚本退出 code=${code}`;
        log(`安装失败：${errMsg}`);
        settleInstall(state, errMsg);
      }
    });
    child.on("error", (err) => {
      clearTimeout(timeoutTimer);
      entry.release();
      log(`安装失败：${err.message}`);
      settleInstall(state, err.message);
    });
    return true;
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    log(`安装失败：${errMsg}`);
    settleInstall(state, errMsg);
    return false;
  }
};

export const cancelAntigravityInstall = async (): Promise<{
  cancelled: boolean;
}> => {
  const state = getAntigravityInstallState();
  if (!state.running) return { cancelled: false };
  G.__agyCliInstallCancelRequested = true;
  const entry = G.__agyCliInstallChild;
  if (entry) await terminateInstallChild(entry, state);
  else settleInstall(state);
  return { cancelled: !state.running };
};

// ----------------- 浏览器 OAuth 登录 -----------------

/** 仅允许 Google / Antigravity 官方授权域的 HTTPS URL */
export const isTrustedAntigravityAuthUrl = (url: string): boolean => {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    if (u.protocol === "https:") {
      if (host === "accounts.google.com") return true;
      if (host === "oauth2.googleapis.com") return true;
      if (host === "antigravity.google" || host.endsWith(".antigravity.google")) return true;
      if (host === "google.com" || host.endsWith(".google.com")) return true;
    }
    return false;
  } catch {
    return false;
  }
};

/** 从 agy login 输出行中提取并清洗尾部标点，仅返回通过可信域名校验的授权 URL */
export const extractTrustedAntigravityAuthUrl = (line: string): string | null => {
  const m = line.match(/https:\/\/\S+/);
  if (!m) return null;
  const cleaned = m[0].replace(/[),.;:"'\]}>]+$/, "");
  if (!cleaned || !isTrustedAntigravityAuthUrl(cleaned)) return null;
  return cleaned;
};

export const getAntigravityLoginState = (): AntigravityLoginState | null =>
  G.__agyCliLogin ?? null;

const settleLogin = (
  state: AntigravityLoginState,
  patch: { exitCode?: number | null; error?: string } = {},
): void => {
  if (!state.running) return;
  state.running = false;
  if (patch.exitCode !== undefined) state.exitCode = patch.exitCode;
  if (patch.error !== undefined) state.error = patch.error;
  invalidateAntigravityStatusCache();
};

const waitOrTimeout = async (p: Promise<void>, ms: number): Promise<void> => {
  let timer!: ReturnType<typeof setTimeout>;
  try {
    await Promise.race([
      p,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

const terminateLoginChild = (
  entry: ManagedChild,
  state: AntigravityLoginState,
): Promise<void> => {
  entry.terminating ??= (async () => {
    const send = (signal: NodeJS.Signals) => {
      if (!isWin && entry.child.pid) {
        try {
          process.kill(-entry.child.pid, signal);
          return;
        } catch {
          // 进程组已退出或不可用，回退到单进程信号
        }
      }
      try {
        entry.child.kill(signal);
      } catch {
        // 进程已退出
      }
    };
    send("SIGTERM");
    await waitOrTimeout(entry.exited, CHILD_KILL_GRACE_MS);
    if (!state.running) return;
    send("SIGKILL");
    await waitOrTimeout(entry.exited, CHILD_FORCE_SETTLE_MS);
    if (!state.running) return;
    entry.release();
    settleLogin(state, {
      error: state.timedOut
        ? "登录超时（10 分钟内未完成授权），已放弃等待，可重新发起"
        : "登录进程未响应终止信号，已放弃等待，可重新发起",
    });
  })();
  return entry.terminating;
};

export const startAntigravityLogin = async (
  opts: { binaryPath?: string } = {},
): Promise<{ ok: boolean; error?: string }> => {
  if (G.__agyCliLogin?.running) {
    return { ok: false, error: "登录流程已在进行中" };
  }
  const bin = await resolveAgyBinary(opts.binaryPath);
  if (!bin) {
    return { ok: false, error: "尚未安装 Antigravity CLI（agy），请先点击安装" };
  }

  const state: AntigravityLoginState = { running: true, tail: [] };
  G.__agyCliLogin = state;

  try {
    const child = spawn(bin, ["login"], {
      stdio: ["ignore", "pipe", "pipe"],
      detached: !isWin,
      windowsHide: true,
      env: stripHostInjectedEnvAndGitToken(),
    });
    let markExited!: () => void;
    const entry: ManagedChild = {
      child,
      exited: new Promise<void>((resolve) => {
        markExited = resolve;
      }),
      release: () => {
        if (G.__agyCliLoginChild === entry) G.__agyCliLoginChild = null;
        markExited();
      },
    };
    G.__agyCliLoginChild = entry;

    const timeoutTimer = setTimeout(() => {
      if (!state.running) return;
      state.timedOut = true;
      void terminateLoginChild(entry, state);
    }, LOGIN_TIMEOUT_MS);
    timeoutTimer.unref?.();

    const onChunk = (buf: Buffer) => {
      if (!state.running) return;
      for (const line of buf.toString("utf8").split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        state.tail.push(trimmed);
        if (state.tail.length > 50) state.tail.shift();
        const trustedUrl = extractTrustedAntigravityAuthUrl(trimmed);
        if (trustedUrl && trustedUrl !== state.authUrl) {
          state.authUrl = trustedUrl;
          if ((state.openedUrls ?? 0) < 2) {
            state.openedUrls = (state.openedUrls ?? 0) + 1;
            const opener = buildOpenUrlSpec(trustedUrl, process.platform);
            try {
              if (opener) {
                spawn(opener.command, opener.args, {
                  detached: true,
                  stdio: "ignore",
                  windowsHide: true,
                  env: stripHostInjectedEnvAndGitToken(),
                })
                  .on("error", () => {})
                  .unref();
              }
            } catch {
              // 靠 UI 兜底链接打开
            }
          }
        }
      }
    };

    child.stdout?.on("data", onChunk);
    child.stderr?.on("data", onChunk);
    child.on("exit", (code) => {
      clearTimeout(timeoutTimer);
      entry.release();
      if (!state.running) return;
      if (code === 0) {
        settleLogin(state, { exitCode: 0 });
        return;
      }
      let error: string | undefined;
      if (state.timedOut) {
        error = "登录超时（10 分钟内未完成授权），已取消，可重新发起";
      } else if (!state.cancelRequested) {
        const tailText = state.tail.slice(-3).join(" | ");
        error = `登录进程退出 code=${code}${tailText ? `：${tailText}` : ""}`;
      }
      settleLogin(state, { exitCode: code, error });
    });
    child.on("error", (err) => {
      clearTimeout(timeoutTimer);
      entry.release();
      settleLogin(state, { error: err.message });
    });
    return { ok: true };
  } catch (err) {
    state.running = false;
    state.error = err instanceof Error ? err.message : String(err);
    return { ok: false, error: state.error };
  }
};

export const cancelAntigravityLogin = async (): Promise<{ cancelled: boolean }> => {
  const state = G.__agyCliLogin;
  if (!state?.running) return { cancelled: false };
  state.cancelRequested = true;
  const entry = G.__agyCliLoginChild;
  if (entry) await terminateLoginChild(entry, state);
  return { cancelled: state.exitCode !== 0 };
};
