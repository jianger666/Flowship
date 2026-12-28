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
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";

import {
  CUSTOM_EFFORT_PARAM_ID,
  DEFAULT_THINKING_VALUE,
  effortParamFromValues,
} from "@/lib/custom-effort";
import { buildOpenUrlSpec } from "@/lib/local-file-os";
import {
  translateUsageBucketLabel,
  translateUsageGroupLabel,
  type ProviderUsageBucket,
  type ProviderUsageGroup,
  type ProviderUsageSnapshot,
} from "@/lib/provider-usage";
import { ANTIGRAVITY_PROVIDER_ID, type ModelOption } from "@/lib/types";

import { redactSecretsInText } from "./event-secret-redact";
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
const USAGE_CACHE_TTL_MS = 60_000;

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
  __agyUsageCache?: {
    key: string;
    snapshot: ProviderUsageSnapshot;
    ts: number;
  } | null;
  __agyUsageInFlight?: Map<string, Promise<ProviderUsageSnapshot>>;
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
  G.__agyUsageCache = null;
  G.__agyUsageInFlight?.clear();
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

/** 判定 `agy` 是否因版本较旧（< v1.5.28）而不支持 `login` 子命令 */
export const isUnsupportedLoginSubcommandError = (text: string): boolean =>
  /unexpected argument\s+["']?login["']?|unknown (?:sub)?command\s+["']?login["']?|unrecognized (?:sub)?command\s+["']?login["']?/i.test(
    text,
  );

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
    // agy < 1.5.28 没有独立的 `agy login --status` 子命令，回退用 `agy models` 探测登录态
    if (isUnsupportedLoginSubcommandError(out)) {
      try {
        const { stdout } = await execFileAsync(bin, ["models"], {
          timeout: 10_000,
          env: stripHostInjectedEnvAndGitToken(),
        });
        if (parseAgyModelsOutput(stdout).length > 0) {
          return {
            loggedIn: true,
            detail: "已登录（建议运行 agy update 升级）",
          };
        }
      } catch {
        // 旧版 agy 未登录或 models 不可用，按未登录处理
      }
      return {
        loggedIn: false,
        detail: "未登录",
      };
    }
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

const AGY_EFFORT_ORDER = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

const AGY_EFFORT_RANK = new Map<string, number>(
  AGY_EFFORT_ORDER.map((v, i) => [v, i]),
);

const AGY_EFFORT_ID_RE =
  /^(.+)-(none|off|minimal|low|medium|high|xhigh|extra|max)$/i;

const AGY_EFFORT_LABEL_RE =
  /\s*\((?:none|off|minimal|low|medium|high|xhigh|extra(?:\s*high)?|max)\)\s*$/i;

const normalizeAgyEffortToken = (raw: string): string => {
  const lower = raw.trim().toLowerCase();
  if (lower === "none") return "off";
  if (lower === "extra") return "xhigh";
  return lower;
};

/** 拆解带 effort 后缀的 agy 模型 slug（如 `gemini-4-neon-high` → `{ baseId: "gemini-4-neon", effort: "high" }`） */
export const splitAgyEffortSlug = (
  id: string,
): { baseId: string; effort: string } | null => {
  const m = AGY_EFFORT_ID_RE.exec(id.trim());
  if (!m) return null;
  const baseId = m[1].trim();
  if (!baseId) return null;
  return {
    baseId,
    effort: normalizeAgyEffortToken(m[2]),
  };
};

/**
 * 将 `agy models` 中按思考档展开的模型条目（如 `gemini-4-neon-{low,medium,high,xhigh}`）
 * 折叠为单个基础模型 + Flowship 原生 `thinking` 参数选项，避免下拉菜单里重复出现多条同系列模型。
 *
 * 折叠条件：
 * - 同一 `baseId` 下出现 ≥ 2 个 effort 变体；或
 * - 单条变体的 `displayName` 明确带有括号档位后缀（如 `Gemini 4 Neon (High)`）。
 * 其余模型（如无档位后缀的 `gemini-2.5-pro` 或独立命名的模型）保持原样。
 */
export const foldAgyEffortModels = (raw: ModelOption[]): ModelOption[] => {
  type EffortGroup = {
    baseId: string;
    baseDisplayName: string;
    description?: string;
    entries: Array<{ model: ModelOption; effort: string; hasLabelSuffix: boolean }>;
  };

  const groups = new Map<string, EffortGroup>();
  const items: Array<
    | { kind: "single"; model: ModelOption }
    | { kind: "group"; baseId: string }
  > = [];

  for (const model of raw) {
    // 已经自带参数的条目不二次折叠
    if (model.parameters && model.parameters.length > 0) {
      items.push({ kind: "single", model });
      continue;
    }
    const split = splitAgyEffortSlug(model.id);
    if (!split) {
      items.push({ kind: "single", model });
      continue;
    }
    const hasLabelSuffix = AGY_EFFORT_LABEL_RE.test(model.displayName);
    const strippedName =
      model.displayName.replace(AGY_EFFORT_LABEL_RE, "").trim() || split.baseId;
    let g = groups.get(split.baseId);
    if (!g) {
      g = {
        baseId: split.baseId,
        baseDisplayName: strippedName,
        description: model.description,
        entries: [],
      };
      groups.set(split.baseId, g);
      items.push({ kind: "group", baseId: split.baseId });
    }
    g.entries.push({ model, effort: split.effort, hasLabelSuffix });
  }

  const out: ModelOption[] = [];
  const emittedIds = new Set<string>();

  for (const item of items) {
    if (item.kind === "single") {
      if (emittedIds.has(item.model.id)) continue;
      emittedIds.add(item.model.id);
      out.push(item.model);
      continue;
    }
    const g = groups.get(item.baseId);
    if (!g) continue;
    const shouldFold =
      g.entries.length >= 2 || g.entries.some((e) => e.hasLabelSuffix);
    if (!shouldFold) {
      for (const e of g.entries) {
        if (emittedIds.has(e.model.id)) continue;
        emittedIds.add(e.model.id);
        out.push(e.model);
      }
      continue;
    }
    if (emittedIds.has(g.baseId)) continue;
    emittedIds.add(g.baseId);

    const sortedEfforts = [...new Set(g.entries.map((e) => e.effort))].sort(
      (a, b) => (AGY_EFFORT_RANK.get(a) ?? 99) - (AGY_EFFORT_RANK.get(b) ?? 99),
    );
    const param = effortParamFromValues(sortedEfforts);
    out.push({
      id: g.baseId,
      displayName: g.baseDisplayName,
      ...(g.description ? { description: g.description } : {}),
      ...(param ? { parameters: [param] } : {}),
      ...(param
        ? {
            variants: [
              {
                params: [
                  { id: CUSTOM_EFFORT_PARAM_ID, value: DEFAULT_THINKING_VALUE },
                ],
                displayName: g.baseDisplayName,
                isDefault: true,
              },
            ],
          }
        : {}),
    });
  }

  return out;
};

/**
 * 解析 `agy models` 输出为 Flowship `ModelOption[]`：
 * - 支持两列文本格式：`gemini-4-neon-high   Gemini 4 Neon (High)`
 * - 支持纯 slug 行：`gemini-3-pro`
 * - 兼容 JSON 数组格式（若未来 CLI 增加 JSON 输出）
 * - 自动将同系列 effort 变体折叠为单个模型 + Flowship 思考档参数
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
      if (out.length > 0) return foldAgyEffortModels(out);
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
  return foldAgyEffortModels(out);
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

    const makeLineFeeder = () => {
      const decoder = new StringDecoder("utf8");
      let pending = "";
      return {
        onData: (buf: Buffer | string) => {
          pending += typeof buf === "string" ? buf : decoder.write(buf);
          const lines = pending.split(/\r?\n/);
          pending = lines.pop() ?? "";
          for (const line of lines) log(line);
        },
        flush: () => {
          pending += decoder.end();
          if (pending) {
            const rest = pending;
            pending = "";
            log(rest);
          }
        },
      };
    };
    const stdoutFeeder = makeLineFeeder();
    const stderrFeeder = makeLineFeeder();
    child.stdout?.on("data", stdoutFeeder.onData);
    child.stderr?.on("data", stderrFeeder.onData);
    child.stdout?.on("end", stdoutFeeder.flush);
    child.stderr?.on("end", stderrFeeder.flush);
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

const EARLY_EXIT_CHECK_MS = 600;

interface LoginAttemptResult {
  exitedEarly: boolean;
  code: number | null;
  tailText: string;
  error?: string;
}

const spawnLoginAttempt = (
  bin: string,
  args: string[],
  state: AntigravityLoginState,
  spawnFn: typeof spawn = spawn,
  earlyExitCheckMs: number = EARLY_EXIT_CHECK_MS,
): Promise<LoginAttemptResult> =>
  new Promise<LoginAttemptResult>((resolve) => {
    let settled = false;
    const done = (result: LoginAttemptResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(earlyTimer);
      resolve(result);
    };

    let child: ChildProcess;
    try {
      child = spawnFn(bin, args, {
        stdio: ["ignore", "pipe", "pipe"],
        detached: !isWin,
        windowsHide: true,
        env: stripHostInjectedEnvAndGitToken(),
      });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      settleLogin(state, { exitCode: null, error });
      done({ exitedEarly: true, code: null, tailText: error, error });
      return;
    }

    let markExited!: () => void;
    const entry: ManagedChild = {
      child,
      exited: new Promise<void>((res) => {
        markExited = res;
      }),
      release: () => {
        if (G.__agyCliLoginChild === entry) G.__agyCliLoginChild = null;
        markExited();
      },
    };
    G.__agyCliLoginChild = entry;

    const earlyTimer = setTimeout(() => {
      done({ exitedEarly: false, code: null, tailText: state.tail.slice(-3).join(" | ") });
    }, earlyExitCheckMs);
    earlyTimer.unref?.();

    const timeoutTimer = setTimeout(() => {
      if (!state.running) return;
      state.timedOut = true;
      void terminateLoginChild(entry, state);
    }, LOGIN_TIMEOUT_MS);
    timeoutTimer.unref?.();

    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    let stdoutBuf = "";
    let stderrBuf = "";

    const consumeLine = (rawLine: string) => {
      if (!state.running) return;
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      state.tail.push(trimmed);
      if (state.tail.length > 50) state.tail.shift();
      const trustedUrl = extractTrustedAntigravityAuthUrl(trimmed);
      if (trustedUrl && trustedUrl !== state.authUrl) {
        state.authUrl = trustedUrl;
        if ((state.openedUrls ?? 0) < 2) {
          state.openedUrls = (state.openedUrls ?? 0) + 1;
          const opener = buildOpenUrlSpec(trustedUrl, process.platform);
          try {
            if (spawnFn === spawn && opener) {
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
        // 已经拿到可信授权链接，立刻放行返回 ok: true
        done({ exitedEarly: false, code: null, tailText: state.tail.slice(-3).join(" | ") });
      }
    };

    const feedStdout = (buf: Buffer | string) => {
      if (!state.running) return;
      stdoutBuf += typeof buf === "string" ? buf : stdoutDecoder.write(buf);
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? "";
      for (const line of lines) consumeLine(line);
    };

    const feedStderr = (buf: Buffer | string) => {
      if (!state.running) return;
      stderrBuf += typeof buf === "string" ? buf : stderrDecoder.write(buf);
      const lines = stderrBuf.split(/\r?\n/);
      stderrBuf = lines.pop() ?? "";
      for (const line of lines) consumeLine(line);
    };

    const flushStdout = () => {
      stdoutBuf += stdoutDecoder.end();
      if (stdoutBuf) {
        const rest = stdoutBuf;
        stdoutBuf = "";
        consumeLine(rest);
      }
    };

    const flushStderr = () => {
      stderrBuf += stderrDecoder.end();
      if (stderrBuf) {
        const rest = stderrBuf;
        stderrBuf = "";
        consumeLine(rest);
      }
    };

    const flushBuffers = () => {
      flushStdout();
      flushStderr();
    };

    child.stdout?.on("data", feedStdout);
    child.stderr?.on("data", feedStderr);
    child.stdout?.on("end", flushStdout);
    child.stderr?.on("end", flushStderr);
    let finalized = false;
    child.on("close", (code) => {
      if (finalized) return;
      finalized = true;
      clearTimeout(timeoutTimer);
      flushBuffers();
      entry.release();
      const tailText = state.tail.slice(-3).join(" | ");
      if (!state.running) {
        done({ exitedEarly: true, code, tailText, error: state.error });
        return;
      }
      if (code === 0) {
        settleLogin(state, { exitCode: 0 });
        done({ exitedEarly: true, code: 0, tailText });
        return;
      }
      let error: string | undefined;
      if (state.timedOut) {
        error = "登录超时（10 分钟内未完成授权），已取消，可重新发起";
      } else if (!state.cancelRequested) {
        error = `登录进程退出 code=${code}${tailText ? `：${tailText}` : ""}`;
      }
      settleLogin(state, { exitCode: code, error });
      done({ exitedEarly: true, code, tailText, error });
    });
    child.on("error", (err) => {
      if (finalized) return;
      finalized = true;
      clearTimeout(timeoutTimer);
      flushBuffers();
      entry.release();
      settleLogin(state, { error: err.message });
      done({ exitedEarly: true, code: null, tailText: err.message, error: err.message });
    });
  });

export const startAntigravityLogin = async (
  opts: {
    binaryPath?: string;
    resolveBinaryFn?: (customPath?: string) => Promise<string | null>;
    spawnFn?: typeof spawn;
    earlyExitCheckMs?: number;
  } = {},
): Promise<{ ok: boolean; error?: string }> => {
  if (G.__agyCliLogin?.running) {
    return { ok: false, error: "登录流程已在进行中" };
  }
  const state: AntigravityLoginState = { running: true, tail: [] };
  G.__agyCliLogin = state;

  const bin = await (opts.resolveBinaryFn ?? resolveAgyBinary)(opts.binaryPath);
  if (state.cancelRequested || !state.running) {
    settleLogin(state);
    return { ok: false, error: "已取消登录" };
  }
  if (!bin) {
    const error = "尚未安装 Antigravity CLI（agy），请先点击安装";
    settleLogin(state, { error });
    return { ok: false, error };
  }

  const earlyExitCheckMs = opts.earlyExitCheckMs ?? EARLY_EXIT_CHECK_MS;
  let attempt = await spawnLoginAttempt(bin, ["login"], state, opts.spawnFn, earlyExitCheckMs);

  // agy < v1.5.28 不支持独立的 `agy login` 子命令，自动回退到 `agy acp --login`
  if (
    attempt.exitedEarly &&
    attempt.code !== 0 &&
    !state.cancelRequested &&
    isUnsupportedLoginSubcommandError(attempt.tailText)
  ) {
    state.running = true;
    state.tail = [];
    state.error = undefined;
    state.exitCode = undefined;
    state.authUrl = undefined;
    attempt = await spawnLoginAttempt(bin, ["acp", "--login"], state, opts.spawnFn, earlyExitCheckMs);
  }

  if (state.cancelRequested) {
    settleLogin(state);
    return { ok: false, error: "已取消登录" };
  }

  if (attempt.exitedEarly && attempt.code !== 0) {
    const error =
      attempt.error ??
      state.error ??
      "登录进程提前退出（可尝试在终端运行 agy update 升级后重试）";
    state.error = error;
    return { ok: false, error };
  }

  return { ok: true };
};

export const cancelAntigravityLogin = async (): Promise<{ cancelled: boolean }> => {
  const state = G.__agyCliLogin;
  if (!state?.running) return { cancelled: false };
  state.cancelRequested = true;
  const entry = G.__agyCliLoginChild;
  if (entry) await terminateLoginChild(entry, state);
  else settleLogin(state);
  return { cancelled: !state.running && state.exitCode !== 0 };
};

// ----------------- 账号用量 / 配额查询 -----------------

const isPlainObj = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v);

const toFiniteNumber = (v: unknown): number | undefined => {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim()) {
    const n = Number(v.trim());
    if (Number.isFinite(n)) return n;
  }
  return undefined;
};

const parseBucketRecord = (
  raw: Record<string, unknown>,
  index: number,
  nowMs: number,
): ProviderUsageBucket => {
  const rawId = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : `bucket-${index}`;
  const rawLabel =
    (typeof raw.name === "string" && raw.name.trim()) ||
    (typeof raw.label === "string" && raw.label.trim()) ||
    (typeof raw.window === "string" && raw.window.trim()) ||
    (typeof raw.kind === "string" && raw.kind.trim()) ||
    rawId;

  const frac = toFiniteNumber(raw.remaining_fraction ?? raw.remainingFraction);
  const pct = toFiniteNumber(
    raw.remaining_percent ?? raw.remainingPercent ?? raw.percent_remaining,
  );
  let remainingPercent: number | null = null;
  if (frac !== undefined) {
    remainingPercent =
      frac > 1 ? Math.min(100, Math.round(frac)) : Math.max(0, Math.min(100, Math.round(frac * 100)));
  } else if (pct !== undefined) {
    remainingPercent = Math.max(0, Math.min(100, Math.round(pct)));
  } else if (raw.available === true) {
    remainingPercent = 100;
  }

  const rawAmt = raw.remaining_amount ?? raw.remainingAmount;
  const remainingAmount =
    typeof rawAmt === "number" && Number.isFinite(rawAmt)
      ? String(rawAmt)
      : typeof rawAmt === "string" && rawAmt.trim()
        ? rawAmt.trim()
        : undefined;

  const resetTimeRaw = raw.reset_time ?? raw.resetTime ?? raw.resetAt;
  const resetTime =
    typeof resetTimeRaw === "string" && resetTimeRaw.trim()
      ? resetTimeRaw.trim()
      : undefined;

  let resetInSeconds = toFiniteNumber(
    raw.reset_in_seconds ?? raw.resetInSeconds ?? raw.resetsInSeconds,
  );
  if (resetInSeconds === undefined && resetTime) {
    const targetMs = Date.parse(resetTime);
    if (Number.isFinite(targetMs)) {
      resetInSeconds = Math.max(0, Math.floor((targetMs - nowMs) / 1000));
    }
  }

  return {
    id: rawId,
    label: translateUsageBucketLabel(rawLabel),
    rawLabel,
    remainingPercent,
    ...(remainingAmount ? { remainingAmount } : {}),
    ...(resetTime ? { resetTime } : {}),
    ...(resetInSeconds !== undefined ? { resetInSeconds } : {}),
    ...(raw.disabled === true ? { disabled: true } : {}),
  };
};

const extractRawGroups = (root: unknown): unknown[] => {
  if (!isPlainObj(root)) return [];
  if (isPlainObj(root.command) && isPlainObj(root.command.data)) {
    const d = root.command.data;
    if (Array.isArray(d.groups)) return d.groups;
  }
  if (isPlainObj(root.data) && Array.isArray(root.data.groups)) {
    return root.data.groups;
  }
  if (isPlainObj(root.result) && Array.isArray(root.result.groups)) {
    return root.result.groups;
  }
  if (Array.isArray(root.groups)) return root.groups;
  if (Array.isArray(root.buckets)) {
    return [{ id: "default", description: "模型额度", buckets: root.buckets }];
  }
  return [];
};

/**
 * 解析 `agy usage --json`（或旧版 `agy -p "/usage" --output-format json`）输出为统一中文用量结构。
 */
export const parseAgyUsageOutput = (
  stdout: string,
  nowMs: number = Date.now(),
): ProviderUsageSnapshot => {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return {
      provider: ANTIGRAVITY_PROVIDER_ID,
      fetchedAt: nowMs,
      groups: [],
      note: "Antigravity 未返回用量数据",
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    const firstBrace = trimmed.indexOf("{");
    const lastBrace = trimmed.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        parsed = JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
      } catch {
        parsed = null;
      }
    }
  }

  if (isPlainObj(parsed)) {
    const errText =
      typeof parsed.error === "string" && parsed.error.trim()
        ? parsed.error.trim()
        : isPlainObj(parsed.command) && typeof parsed.command.error === "string"
          ? parsed.command.error.trim()
          : undefined;
    if (errText) {
      throw new Error(sanitizeUsageErrorText(errText) || "获取 Antigravity 用量失败");
    }

    const rawGroups = extractRawGroups(parsed);
    const groups: ProviderUsageGroup[] = [];
    for (let gi = 0; gi < rawGroups.length; gi += 1) {
      const g = rawGroups[gi];
      if (!isPlainObj(g)) continue;
      const rawBuckets = Array.isArray(g.buckets)
        ? g.buckets
        : Array.isArray(g.limits)
          ? g.limits
          : [];
      const buckets: ProviderUsageBucket[] = [];
      for (let bi = 0; bi < rawBuckets.length; bi += 1) {
        const b = rawBuckets[bi];
        if (!isPlainObj(b)) continue;
        buckets.push(parseBucketRecord(b, bi, nowMs));
      }
      if (buckets.length === 0) continue;
      const rawGroupLabel =
        (typeof g.name === "string" && g.name.trim()) ||
        (typeof g.title === "string" && g.title.trim()) ||
        (typeof g.description === "string" && g.description.trim()) ||
        (typeof g.id === "string" && g.id.trim()) ||
        `group-${gi}`;
      const groupId =
        typeof g.id === "string" && g.id.trim()
          ? g.id.trim()
          : `${rawGroupLabel}-${gi}`;
      groups.push({
        id: groupId,
        label: translateUsageGroupLabel(rawGroupLabel),
        rawLabel: rawGroupLabel,
        buckets,
      });
    }

    return {
      provider: ANTIGRAVITY_PROVIDER_ID,
      fetchedAt: nowMs,
      groups,
      ...(groups.length === 0 ? { note: "暂无可展示的额度数据" } : {}),
    };
  }

  return {
    provider: ANTIGRAVITY_PROVIDER_ID,
    fetchedAt: nowMs,
    groups: [],
    note: "无法解析 Antigravity 用量返回",
  };
};

const USAGE_ERROR_MAX_LEN = 160;
const ANSI_ESCAPE_RE = /\u001b\[[0-9;]*[A-Za-z]/g;
const USAGE_INLINE_SECRET_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{12,}/gi, "$1 [REDACTED]"],
  [/\bya29\.[0-9A-Za-z._-]{12,}/g, "[REDACTED:token]"],
  [/\bAIza[0-9A-Za-z_-]{20,}/g, "[REDACTED:apiKey]"],
];

const sanitizeUsageErrorText = (
  raw: string,
  maxLen: number = USAGE_ERROR_MAX_LEN,
): string => {
  let cleaned = redactSecretsInText(raw.replace(ANSI_ESCAPE_RE, ""));
  for (const [re, replacement] of USAGE_INLINE_SECRET_RULES) {
    cleaned = cleaned.replace(re, replacement);
  }
  cleaned = cleaned.replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen)}…`;
};

const isUnsupportedUsageSubcommandError = (text: string): boolean =>
  /unexpected argument\s+["']?usage["']?|unknown (?:sub)?command\s+["']?usage["']?|unrecognized (?:sub)?command\s+["']?usage["']?/i.test(
    text,
  );

const formatAgyUsageExecError = (err: unknown): Error => {
  const e = err as { stdout?: string; stderr?: string; message?: string; code?: number };
  const combined = [e.stderr, e.stdout, e.message]
    .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    .join(" ")
    .trim();
  if (/api[_ ]?key|gemini_api_key/i.test(combined)) {
    return new Error(
      "当前使用 Gemini API Key 登录，不支持账号额度查询，请在 Google AI Studio 查看用量",
    );
  }
  if (/auth|login|not signed in|unauthenticated|credential/i.test(combined)) {
    return new Error("尚未登录 Antigravity 账号，请先在「设置 → 模型 → Antigravity」完成登录");
  }
  const safe = sanitizeUsageErrorText(combined);
  return new Error(safe ? `获取 Antigravity 用量失败：${safe}` : "获取 Antigravity 用量失败");
};

/** 调 `agy usage --json` 查询 Antigravity 账号剩余配额（带 60s 内存缓存、代数防覆盖与 single-flight 去重） */
export const getAntigravityUsage = async (
  opts: {
    binaryPath?: string;
    force?: boolean;
    useCache?: boolean;
    execFileFn?: (
      file: string,
      args: string[],
      options: { timeout?: number; env?: NodeJS.ProcessEnv; maxBuffer?: number },
    ) => Promise<{ stdout: string; stderr: string }>;
  } = {},
): Promise<ProviderUsageSnapshot> => {
  const key = opts.binaryPath?.trim() ?? "";
  const cacheEnabled = opts.useCache ?? !opts.execFileFn;
  const cached = G.__agyUsageCache;
  if (
    !opts.force &&
    cacheEnabled &&
    cached &&
    cached.key === key &&
    Date.now() - cached.ts < USAGE_CACHE_TTL_MS
  ) {
    return cached.snapshot;
  }

  if (cacheEnabled) {
    const existing = G.__agyUsageInFlight?.get(key);
    if (existing) return existing;
  }

  const gen = (G.__agyStatusGen ??= 0);
  const run = (async (): Promise<ProviderUsageSnapshot> => {
    const bin = opts.execFileFn ? (key || "agy") : await resolveAgyBinary(key || undefined);
    if (!bin) {
      throw new Error(
        "未检测到 Antigravity CLI（agy），请先在「设置 → 模型 → Antigravity」一键安装并登录",
      );
    }

    const runExec = opts.execFileFn ?? execFileAsync;
    const execOpts = {
      timeout: 15_000,
      maxBuffer: 2 * 1024 * 1024,
      env: stripHostInjectedEnvAndGitToken(),
    };

    let stdout = "";
    try {
      const res = await runExec(bin, ["usage", "--json"], execOpts);
      stdout = res.stdout;
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string; message?: string };
      const combined = [e.stderr, e.stdout, e.message]
        .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
        .join(" ");
      if (isUnsupportedUsageSubcommandError(combined)) {
        try {
          const fallbackRes = await runExec(
            bin,
            ["-p", "/usage", "--output-format", "json"],
            execOpts,
          );
          stdout = fallbackRes.stdout;
        } catch (fbErr) {
          throw formatAgyUsageExecError(fbErr);
        }
      } else {
        throw formatAgyUsageExecError(err);
      }
    }

    const snapshot = parseAgyUsageOutput(stdout);
    if (cacheEnabled && G.__agyStatusGen === gen && snapshot.groups.length > 0) {
      G.__agyUsageCache = { key, snapshot, ts: Date.now() };
    }
    return snapshot;
  })();

  if (cacheEnabled) {
    const map = (G.__agyUsageInFlight ??= new Map());
    map.set(key, run);
    run
      .finally(() => {
        if (G.__agyUsageInFlight?.get(key) === run) {
          G.__agyUsageInFlight.delete(key);
        }
      })
      .catch(() => {});
  }

  return run;
};
