/**
 * Agent provider 解析（client / server 共用、无 Node-only 依赖）
 *
 * - Cursor SDK 是固定第一项（id = `cursor`）
 * - 自定义条目在 settings.customProviders[]，窗口记住的是条目 id
 * - 旧档 `{ provider: "custom", customProvider: {…} }` 读盘时迁成一条 `cp_legacy`
 */

import type {
  AgentProviderId,
  CustomProviderConfig,
  CustomProviderFormat,
  FeAiFlowSettings,
  ModelSelection,
} from "@/lib/types";
import {
  ANTIGRAVITY_PROVIDER_ID,
  ANTIGRAVITY_PROVIDER_LABEL,
  CURSOR_PROVIDER_ID,
  CURSOR_PROVIDER_LABEL,
  LEGACY_CUSTOM_PROVIDER_ID,
  defaultModelForProvider,
  isAntigravityProvider,
  isCursorProvider,
} from "@/lib/types";
import { validateCustomBaseUrl } from "@/lib/custom-provider-url";
import { getSettings } from "@/lib/local-store";
import { resolveSessionModel } from "@/lib/task-model";

export interface ActiveModelCreds {
  apiKey: string;
  baseUrl?: string;
  format?: CustomProviderFormat;
  antigravityPath?: string;
}

export const newCustomProviderId = (): string =>
  `cp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

export const emptyCustomProvider = (): CustomProviderConfig => ({
  id: newCustomProviderId(),
  name: "",
  baseUrl: "",
  apiKey: "",
  format: "auto",
  defaultModel: { id: "" },
});

// 存量盘上显式写的 openai / anthropic 原样保留（当 override）；缺字段 / auto → auto
const parseFormat = (v: unknown): CustomProviderFormat => {
  if (v === "anthropic" || v === "openai") return v;
  return "auto";
};

const parseModelSelection = (raw: unknown): ModelSelection | undefined => {
  if (
    raw &&
    typeof raw === "object" &&
    "id" in raw &&
    typeof (raw as { id: unknown }).id === "string"
  ) {
    return raw as ModelSelection;
  }
  return undefined;
};

export const hostNameFromUrl = (url: string): string => {
  try {
    return new URL(url).host || "";
  } catch {
    return "";
  }
};

export const customProviderDisplayName = (p: CustomProviderConfig): string =>
  p.name.trim() || hostNameFromUrl(p.baseUrl) || "未命名";

/** 有合法 http(s) 地址才算配好，才能出现在默认提供方 / 窗口下拉里 */
export const isCustomProviderReady = (p: CustomProviderConfig): boolean => {
  const url = p.baseUrl.trim();
  if (!url) return false;
  // 含 userinfo 的地址 fetch 会直接抛错（还把密钥回显出来）：不算配好（D1-05）
  return validateCustomBaseUrl(url) === null;
};

export const providerDisplayName = (
  settings: Pick<FeAiFlowSettings, "customProviders"> | null | undefined,
  id: string,
): string => {
  if (isCursorProvider(id)) return CURSOR_PROVIDER_LABEL;
  if (isAntigravityProvider(id)) return ANTIGRAVITY_PROVIDER_LABEL;
  const row = settings?.customProviders?.find((p) => p.id === id);
  return row ? customProviderDisplayName(row) : "自定义提供方";
};

const parseOneCustom = (
  raw: unknown,
  fallbackId?: string,
): CustomProviderConfig | null => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  let id = typeof o.id === "string" ? o.id.trim() : "";
  if (!id || id === CURSOR_PROVIDER_ID || id === ANTIGRAVITY_PROVIDER_ID || id === "custom") {
    id = fallbackId ?? newCustomProviderId();
  }
  const name = typeof o.name === "string" ? o.name.trim() : "";
  const defaultModel = parseModelSelection(o.defaultModel);
  return {
    id,
    name,
    baseUrl: typeof o.baseUrl === "string" ? o.baseUrl.trim() : "",
    apiKey: typeof o.apiKey === "string" ? o.apiKey : "",
    format: parseFormat(o.format),
    ...(defaultModel ? { defaultModel } : {}),
  };
};

/**
 * 读盘迁移：旧单槽 customProvider → customProviders[]；
 * `provider: "custom"` → 迁后那条的 id。
 */
export const migrateProviderSettings = (parsed: {
  provider?: unknown;
  customProvider?: unknown;
  customProviders?: unknown;
}): { provider: AgentProviderId; customProviders: CustomProviderConfig[] } => {
  let list: CustomProviderConfig[] = [];
  if (Array.isArray(parsed.customProviders) && parsed.customProviders.length > 0) {
    const seen = new Set<string>();
    for (const item of parsed.customProviders) {
      const row = parseOneCustom(item);
      if (!row || seen.has(row.id)) continue;
      seen.add(row.id);
      list.push(row);
    }
  } else {
    const legacy = parseOneCustom(
      parsed.customProvider,
      LEGACY_CUSTOM_PROVIDER_ID,
    );
    if (legacy?.baseUrl) {
      if (!legacy.name) legacy.name = hostNameFromUrl(legacy.baseUrl);
      list = [legacy];
    }
  }

  let provider =
    typeof parsed.provider === "string" && parsed.provider.trim()
      ? parsed.provider.trim()
      : CURSOR_PROVIDER_ID;
  if (provider === "custom") {
    provider =
      list.find((p) => p.id === LEGACY_CUSTOM_PROVIDER_ID && isCustomProviderReady(p))
        ?.id ??
      list.find(isCustomProviderReady)?.id ??
      CURSOR_PROVIDER_ID;
  }
  if (
    provider !== CURSOR_PROVIDER_ID &&
    provider !== ANTIGRAVITY_PROVIDER_ID &&
    !list.some((p) => p.id === provider && isProviderKeepableAsDefault(p))
  ) {
    provider = CURSOR_PROVIDER_ID;
  }
  return { provider, customProviders: list };
};

/**
 * 默认提供方指向的条目能不能原样保留：配好的当然可以；**地址写了但校验不过**（含 userinfo / 缺协议头…）也保留——
 * 不能因为「不算配好」就把默认静默改成 Cursor（新对话会默认走 Cursor 云端、数据出域且无提示，第四轮 Q2-07）。
 * 保留后发送时由 `customProviderNotReadyReason` 说明真实原因；只有没填地址的草稿 / 已删的条目才回退 Cursor。
 */
const isProviderKeepableAsDefault = (p: CustomProviderConfig): boolean =>
  isCustomProviderReady(p) || p.baseUrl.trim() !== "";

/**
 * 自定义提供方「不能发请求」的具体原因（给 toast / 错误文案用）；能发（或是 Cursor / Antigravity / 条目不存在）→ null。
 * 地址为空 → 「缺少自定义 Provider 接口地址」；地址写了但无效 → validateCustomBaseUrl 的原因（别说「缺少地址」，用户明明填了）。
 */
export const customProviderNotReadyReason = (
  settings: Pick<FeAiFlowSettings, "customProviders"> | null | undefined,
  providerId: string,
): string | null => {
  if (isCursorProvider(providerId) || isAntigravityProvider(providerId)) return null;
  const cp = findCustomProvider(settings, providerId);
  if (!cp) return null;
  if (!cp.baseUrl.trim()) return "缺少自定义 Provider 接口地址";
  const invalid = validateCustomBaseUrl(cp.baseUrl);
  return invalid ? `自定义 Provider「${customProviderDisplayName(cp)}」的接口地址无效：${invalid}` : null;
};

export const findCustomProvider = (
  settings: Pick<FeAiFlowSettings, "customProviders"> | null | undefined,
  id: string,
): CustomProviderConfig | undefined =>
  settings?.customProviders?.find((p) => p.id === id);

/**
 * 切提供方准入的最小任务面（前后端同款、直接传整个 task/meta，现场推 currentAction）。
 * 传散状态容易前后端漂移，别拆开传 runStatus/currentActionStatus/repoStatus。
 */
export interface ProviderSwitchTaskLike {
  mode?: string;
  runStatus?: string;
  repoStatus?: string;
  sessionAgentId?: string;
  currentActionId?: string | null;
  actions?: Array<{ id: string; status: string }>;
}

/** 当前步骤是否真在跑（只有 running 算活）。
 *
 * 注意 awaiting_ack 不算活：去掉手动「通过」按钮后、action 会在 awaiting_ack
 * 停留到下次推进（推进时隐式认可），run 早已结束、没有活会话——此时锁死会导致
 * task 模式几乎永远切不了提供方（v1.9.14 用户实测）。切的安全由三处兜底：
 * setTaskProvider 清 sessionAgentId 锚点、复用时提供方对不上强制 fresh、
 * 交卷后流式尾巴由 runStatus=running + 详情页 runActive latch + 后端复判覆盖。
 */
const hasRunningAction = (task: ProviderSwitchTaskLike): boolean => {
  const cur = (task.actions ?? []).find((a) => a.id === task.currentActionId);
  return cur?.status === "running";
};

/**
 * 提供方能不能再切（V2a：chat 空闲可切；task 空闲可切、running/终态锁）。
 * - chat：runStatus running → 锁；其余放行（有锚点也行，切时清锚点、下轮 create）。
 * - task：runStatus running → 锁；repoStatus merged/abandoned → 锁；
 *   当前 action 为 running → 锁（注意这是 action 状态、不是 runStatus）；
 *   awaiting_ack 不锁（run 已结束、等的是人审阅不是 agent 干活，见 hasRunningAction）；
 *   runStatus idle/awaiting_user/error + 无运行中步骤 → 放行（error 正是换家重试的场景）。
 * 不做原生 resume、不做自动故障转移，切即丢精细上下文。
 */
export const isProviderSwitchLocked = (task: ProviderSwitchTaskLike): boolean => {
  if (task.mode !== "chat" && task.mode !== "task") return true;
  if (task.runStatus === "running") return true;
  if (task.mode === "chat") return false;
  if (task.repoStatus === "merged" || task.repoStatus === "abandoned")
    return true;
  if (hasRunningAction(task)) return true;
  return false;
};

/**
 * 内存会话的提供方跟当前提供方是不是同一家。
 * cursor 家不分 id；自定义按条目 id 精确比（两条自定义锚点同形、这里必须按 id 比）。
 */
export const isSameProvider = (a: string, b: string): boolean => {
  if (isCursorProvider(a) && isCursorProvider(b)) return true;
  if (isAntigravityProvider(a) && isAntigravityProvider(b)) return true;
  return a === b;
};

/** Antigravity 会话锚点前缀（与 Cursor 裸 UUID、pi-sessions 路径严格区分） */
export const ANTIGRAVITY_SESSION_PREFIX = "agy:";
/** Antigravity 尚未拿到真实 conversation_id 时的内存占位前缀（禁止落盘到 meta.json） */
export const ANTIGRAVITY_PENDING_SESSION_PREFIX = `${ANTIGRAVITY_SESSION_PREFIX}pending-`;

export const ANTIGRAVITY_TASK_MODE_UNSUPPORTED_MESSAGE =
  "Antigravity 当前仅支持自由对话（Chat）模式：暂未桥接任务工作流所需的系统工具（submit_work / submit_mr 等），请先在任务栏切换为 Cursor 或自定义提供方后再推进";

/** pi 会话落在 dataRoot/pi-sessions，Cursor 的 agentId 是裸 UUID */
export const sessionAgentIdLooksCustom = (id: string): boolean =>
  id.includes("pi-sessions");

/** Antigravity 的 agentId 统一带 `agy:` 前缀 */
export const sessionAgentIdLooksAntigravity = (id: string): boolean =>
  id.startsWith(ANTIGRAVITY_SESSION_PREFIX);

/** 是否为尚未拿到真实 conversation_id 的 Antigravity 临时占位 ID */
export const isPendingAntigravityAgentId = (id: string | undefined): boolean =>
  typeof id === "string" && id.startsWith(ANTIGRAVITY_PENDING_SESSION_PREFIX);

/**
 * 老任务没有 `provider` 字段时，「它用的是自定义提供方」**只剩锚点这一份证据**（pi-sessions 形态；
 * {@link resolveTaskProvider} / setTaskProvider 都靠它推断）。这种任务的锚点不能被「非必须」的清理清掉——
 * 一清，下次发消息 `resolveTaskProvider` 无声落回 Cursor，对话改走云端（评审 R16-03）。
 */
export const providerRestsOnAnchorOnly = (task: {
  provider?: string;
  sessionAgentId?: string;
}): boolean =>
  !task.provider?.trim() &&
  !!task.sessionAgentId &&
  (sessionAgentIdLooksCustom(task.sessionAgentId) ||
    sessionAgentIdLooksAntigravity(task.sessionAgentId));

/** 落盘锚点能不能用这个 provider resume（跨 Cursor / Antigravity / 自定义必开新会话）。
 * 两条自定义之间锚点形态一样（都是 pi-sessions），分不开——切提供方时由
 * setTaskProvider 清掉 sessionAgentId，禁止拿 B 的凭据 resume A 的会话。
 */
export const sessionMatchesProvider = (
  sessionAgentId: string | undefined,
  providerId: string,
): boolean => {
  if (!sessionAgentId) return true;
  if (isAntigravityProvider(providerId)) {
    return sessionAgentIdLooksAntigravity(sessionAgentId);
  }
  if (isCursorProvider(providerId)) {
    return (
      !sessionAgentIdLooksCustom(sessionAgentId) &&
      !sessionAgentIdLooksAntigravity(sessionAgentId)
    );
  }
  return sessionAgentIdLooksCustom(sessionAgentId);
};

/**
 * 切提供方时落到 task.model 的值。
 * 有合法 id 就换成新提供方的默认模型；没有就清空——两套模型 id 空间不同，
 * 绝不能把 Cursor 的 composer-2.5 留到 DeepSeek / Antigravity 上。
 */
export const modelForProviderSwitch = (
  incoming?: ModelSelection | null,
): ModelSelection | undefined => {
  const id = incoming?.id?.trim();
  if (!id) return undefined;
  return incoming?.params?.length
    ? { id, params: incoming.params }
    : { id };
};

/**
 * 本窗口该用哪个 provider：
 * - 有合法 task.provider → 用它（设置页默认改了也不劫持）
 * - 老任务没字段：agy 锚点 → antigravity；pi 锚点 → 迁后的自定义；否则 cursor
 */
export const resolveTaskProvider = (
  task: { provider?: string; sessionAgentId?: string },
  settings: Pick<FeAiFlowSettings, "customProviders"> | null | undefined,
): AgentProviderId => {
  const list = settings?.customProviders ?? [];
  const known = (id: string | undefined): AgentProviderId | null => {
    if (!id) return null;
    if (id === CURSOR_PROVIDER_ID) return CURSOR_PROVIDER_ID;
    if (id === ANTIGRAVITY_PROVIDER_ID) return ANTIGRAVITY_PROVIDER_ID;
    if (id === "custom") {
      const legacy = list.find((p) => p.id === LEGACY_CUSTOM_PROVIDER_ID);
      if (legacy) return legacy.id;
      return list.find(isCustomProviderReady)?.id ?? null;
    }
    // 条目还在就认（哪怕地址被清空）——交给凭据校验失败，不要悄悄改跑 Cursor
    return list.some((p) => p.id === id) ? id : null;
  };
  const fromTask = known(task.provider);
  if (fromTask) return fromTask;
  // 窗口绑过、但条目已删 / 地址被清空 → 不偷列表里别的自定义
  if (task.provider) return CURSOR_PROVIDER_ID;
  if (task.sessionAgentId && sessionAgentIdLooksAntigravity(task.sessionAgentId)) {
    return ANTIGRAVITY_PROVIDER_ID;
  }
  if (task.sessionAgentId && sessionAgentIdLooksCustom(task.sessionAgentId)) {
    return (
      known(LEGACY_CUSTOM_PROVIDER_ID) ??
      list.find(isCustomProviderReady)?.id ??
      CURSOR_PROVIDER_ID
    );
  }
  return CURSOR_PROVIDER_ID;
};

/**
 * 任务显式绑定了一个自定义提供方、但那条目已被删除（或「删了重加」换了新 id）。
 * resolveTaskProvider 对这种任务会落回 Cursor——发送路径若照常发，旧对话的上下文 / 代码会悄悄改走 Cursor 云端
 * （用户选内网网关的初衷是数据不出域，第三轮 D1-03）。发送前用它拦住，让用户先在底栏重新选提供方。
 * 「条目还在但地址被清空」不算：那条走凭据校验失败（有明确报错）。老值 `custom` 能映射到某条也不算。
 */
export const isTaskProviderDangling = (
  task: { provider?: string },
  settings: Pick<FeAiFlowSettings, "customProviders"> | null | undefined,
): boolean => {
  const id = task.provider;
  if (!id || isCursorProvider(id) || isAntigravityProvider(id)) return false;
  const list = settings?.customProviders ?? [];
  if (id === "custom") {
    return !list.find((p) => p.id === LEGACY_CUSTOM_PROVIDER_ID) && !list.some(isCustomProviderReady);
  }
  return !list.some((p) => p.id === id);
};

/**
 * 提供方下拉要显示的值：绑定的条目已删除时给出那个悬空 id（下拉里找不到它 → 显示占位「请重选」，
 * 选任意一家都会触发切换、写回 task.provider）；否则同 resolveTaskProvider。
 * 不能用 resolveTaskProvider 的结果直接显示——它在这种情况下落回 Cursor，用户再选 Cursor 就是
 * 「选了当前值」而不触发切换，永远摆脱不掉悬空绑定。
 */
export const resolveTaskProviderForPicker = (
  task: { provider?: string; sessionAgentId?: string },
  settings: Pick<FeAiFlowSettings, "customProviders"> | null | undefined,
): AgentProviderId =>
  task.provider && isTaskProviderDangling(task, settings)
    ? task.provider
    : resolveTaskProvider(task, settings);

export const DANGLING_TASK_PROVIDER_MESSAGE =
  "这个对话原来绑定的提供方已被删除，请先在输入框底部重新选择提供方再发送";

/** 设置页删除提供方前统计「还有多少对话 / 任务绑着它」（确认文案用） */
export const countTasksBoundToProvider = (
  tasks: ReadonlyArray<{ provider?: string }>,
  providerId: string,
): number => tasks.filter((t) => t.provider === providerId).length;

export const getModelCredsForProvider = (
  settings: Pick<FeAiFlowSettings, "apiKey" | "customProviders" | "antigravityPath">,
  providerId: string,
): ActiveModelCreds => {
  if (isCursorProvider(providerId)) {
    return { apiKey: settings.apiKey ?? "" };
  }
  if (isAntigravityProvider(providerId)) {
    return {
      apiKey: "",
      ...(settings.antigravityPath
        ? { antigravityPath: settings.antigravityPath }
        : {}),
    };
  }
  const cp = findCustomProvider(settings, providerId);
  if (!cp?.baseUrl.trim()) return { apiKey: "" };
  return {
    apiKey: cp.apiKey ?? "",
    baseUrl: cp.baseUrl,
    format: cp.format ?? "openai",
  };
};

export const hasModelCredsForProvider = (
  settings: Pick<FeAiFlowSettings, "apiKey" | "customProviders">,
  providerId: string,
): boolean => {
  if (isCursorProvider(providerId)) return !!settings.apiKey?.trim();
  if (isAntigravityProvider(providerId)) return true;
  const cp = findCustomProvider(settings, providerId);
  return !!cp && isCustomProviderReady(cp);
};

/**
 * bootArgs / resume 有没有带 apiKey 字段。
 * 自定义本地端点允许空串；只有缺字段（undefined）才算没传。
 */
export const isApiKeyFieldPresent = (apiKey: unknown): apiKey is string =>
  typeof apiKey === "string";

/** 设置页「默认提供方」的凭据（新建对话 / 就绪清单） */
export const getActiveModelCreds = (): ActiveModelCreds => {
  const s = getSettings();
  return getModelCredsForProvider(s, s.provider ?? CURSOR_PROVIDER_ID);
};

export const hasActiveModelCreds = (): boolean => {
  const s = getSettings();
  return hasModelCredsForProvider(s, s.provider ?? CURSOR_PROVIDER_ID);
};

export const bootArgsForTask = (
  task: {
    provider?: string;
    sessionAgentId?: string;
    model?: ModelSelection;
    actions?: Parameters<typeof resolveSessionModel>[0]["actions"];
  },
  settings: FeAiFlowSettings = getSettings(),
): { apiKey: string; model: ModelSelection; providerId: AgentProviderId } => {
  const providerId = resolveTaskProvider(task, settings);
  const creds = getModelCredsForProvider(settings, providerId);
  const fallback = defaultModelForProvider(settings, providerId);
  // 老任务口径缝：raw provider 为空 + 启发式判 custom（pi 锚点），旧 actions 和 task.model 全是
  // cursor 时代 id，认哪个都是拿 cursor id 调自定义地址 400。fail-closed：两个都不认，直接用新家
  // 设置页默认（没配就空 id，交给上层报“请选择模型”，比莫名其妙 400 强）。哨兵只保切过家的任务，
  // 没切过家直接推进的老任务走的就是这条路。
  const rawProvider = task.provider?.trim() || null;
  const heuristicCustom = !rawProvider && !isCursorProvider(providerId);
  // 跟说话条 / runner 同口径：最近 action.agentModel → task.model → 设置页默认。
  // 只读 task.model 会拿建任务时的旧模型（如 grok），跟输入条显示的 Composer 对不上。
  const sessionModel = heuristicCustom
    ? undefined
    : resolveSessionModel({
        model: task.model,
        actions: task.actions ?? [],
        provider: task.provider,
      });
  const model = sessionModel?.id?.trim()
    ? sessionModel
    : !heuristicCustom && task.model?.id?.trim()
      ? task.model
      : fallback.id.trim()
        ? fallback
        : { id: "" };
  return { apiKey: creds.apiKey, model, providerId };
};

export type ProviderOption = { value: string; label: string };

/** 设置页 / composer 共用：Cursor SDK + Antigravity + 已配好的自定义（没填地址的草稿不进下拉） */
export const listProviderOptions = (
  settings: Pick<FeAiFlowSettings, "customProviders">,
  opts?: { excludeAntigravity?: boolean; keepProviderId?: string },
): ProviderOption[] => {
  const includeAntigravity =
    !opts?.excludeAntigravity ||
    isAntigravityProvider(opts.keepProviderId ?? "");
  return [
    { value: CURSOR_PROVIDER_ID, label: CURSOR_PROVIDER_LABEL },
    ...(includeAntigravity
      ? [{ value: ANTIGRAVITY_PROVIDER_ID, label: ANTIGRAVITY_PROVIDER_LABEL }]
      : []),
    ...(settings.customProviders ?? [])
      .filter(isCustomProviderReady)
      .map((p) => ({
        value: p.id,
        label: customProviderDisplayName(p),
      })),
  ];
};
