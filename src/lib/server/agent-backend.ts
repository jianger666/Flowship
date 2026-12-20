/**
 * Agent 后端抽象层（v1.2.x 引入自定义 provider）
 *
 * 把「起会话 / 续会话 / 单发 prompt」三个入口收敛到一个 `Agent` facade，
 * 按本窗口的 providerId 分发到两套实现：
 *   - `cursor`：直通 @cursor/sdk（历史行为零变化）
 *   - 自定义 id：走 pi（@earendil-works/pi-coding-agent）承接用户 HTTP API
 *
 * 关键设计：
 * 1. `Agent` facade 的签名与返回值**完全沿用 @cursor/sdk 的类型**（`AgentInstance`
 *    / `AgentRun` 就是 SDK 的 Agent / Run 类型）。custom 后端把自己适配出的对象
 *    cast 成这些形状——四个调用点只改 import、下游事件管线一行不动。
 * 2. **pi 懒加载**：custom-agent-backend（及其拖入的 pi 依赖）只在自定义分支里
 *    动态 `import()`——cursor 默认路径不加载 pi，避免 pi 的 ESM/动态 import
 *    被 webpack 提前拖进 server bundle。
 *
 * 凭据来源：cursor 用调用方传的 apiKey；自定义读 config.json 里对应条目的
 * baseUrl/apiKey/format，调用方传的 apiKey 被忽略。
 */

import { randomUUID } from "node:crypto";

import { Agent as CursorAgent } from "@cursor/sdk";

import {
  DANGLING_TASK_PROVIDER_MESSAGE,
  findCustomProvider,
  isTaskProviderDangling,
  migrateProviderSettings,
  resolveTaskProvider,
} from "@/lib/agent-provider";
import { withoutHiddenModelSelection } from "@/lib/model-params";
import { isAntigravityProvider, isCursorProvider } from "@/lib/types";

import { CURSOR_SUBAGENT_TOOL_NAME } from "@/lib/cursor-subagent-display";

import type { AntigravityAgentInput } from "./antigravity-agent-backend";
import {
  createCursorSubagentLinkForSession,
  withNativeTaskDisabled,
  type SubagentLink,
} from "./cursor-subagent";
import type { CustomAgentInput } from "./custom-agent-backend";
import { isBrowserBridgeAvailable, isDesktopBridgeAvailable } from "./browser/bridge";
import { getBrowserSettingsSync } from "./browser/settings";
import { isComputerUseEnabledSync } from "./desktop/tools";
import { buildSdkCustomTools, withFlowshipSdkCustomTools } from "./flowship-tools";
import { withCursorJsonlStore } from "./sdk-agent-store";
import { interruptWaits } from "./session-wait";
import { readSettingsFile } from "./settings-fs";
import { startSubagentRun } from "./subagent-transcript";

/** 与 @cursor/sdk 的 Agent.create 返回类型一致（下游类型零改动） */
export type AgentInstance = Awaited<ReturnType<typeof CursorAgent.create>>;
/** 与 @cursor/sdk 的 agent.send 返回类型一致 */
export type AgentRun = Awaited<ReturnType<AgentInstance["send"]>>;

/** 与 @/lib/types 的 CustomProviderFormat 一致（含 auto 自动路由档） */
export type CustomProviderFormat = "auto" | "openai" | "anthropic";

export type BackendCreds =
  | { kind: "cursor"; apiKey: string }
  | { kind: "antigravity"; binaryPath?: string }
  | {
      kind: "custom";
      apiKey: string;
      baseUrl: string;
      format: CustomProviderFormat;
    };

type CursorCreateInput = Parameters<typeof CursorAgent.create>[0];
type CursorResumeInput = Parameters<typeof CursorAgent.resume>[1];
type CursorPromptInput = Parameters<typeof CursorAgent.prompt>[1];

/** facade 额外字段，传给 SDK 前会剥掉 */
export type AgentCreateInput = CursorCreateInput & {
  providerId?: string;
  /** 会话身份；有值才挂系统 customTools（正式会话、属主一次性 agent）。受限答疑不传。 */
  callerToken?: string;
  /**
   * 只挂这些名字的 Flowship 系统工具（不传 = 全挂）。属主一次性 agent（task 页还没有会话时的那条通道）传
   * `ONE_SHOT_SYSTEM_TOOL_NAMES`（one-shot-tools.ts）：提问 / 定时 / 等待这类不依赖 action 的才有，交卷 / 提 MR 这类不挂。
   * 浏览器工具与子代理不受它影响。只在有 callerToken 时才起作用。
   */
  systemToolNames?: readonly string[];
  /** 只读轮次：两边走各自原生工具开关（cursor tools 白名单 / pi 白名单），写类工具执行层拒掉 */
  readOnly?: boolean;
  /** 任务 id：custom 后端做超预算全量落盘用；Cursor 路径不下发给 SDK，只用来给后台子代理的收尾事件定投递键 */
  taskId?: string;
  /**
   * chat 会话传 true：Cursor 路径的 `subagent` 工具开「后台运行」（run_in_background + 用户插话自动转后台），
   * 收尾事件按 `taskId` 投递（所以需要同时传 taskId）。task 模式 / 一次性调用不传。pi 路径忽略。
   */
  backgroundSubagents?: boolean;
  /**
   * 本会话的 shell / 子代理 bash 不继承 FLOWSHIP_GITLAB_TOKEN（N3-01）。
   * 只有需求群「非属主答疑旁路」（restricted-question.ts）传 true——它的输入来自群里任何能 @ 机器人的人。
   * 受限 agent 现在只有 read / grep(/ glob) 白名单、没有 shell 工具，所以这个标记目前是纵深防御：
   * 哪天给受限 agent 放开 shell，它就是挡住 `printenv` 拿 PAT 的那道。
   * **新增任何由非属主输入驱动的会话也必须传 true**（显式标记是 fail-open 的，
   * 没传就默认带 token；之所以不按「无 callerToken」推断，是为了不把「有没有身份」和「该不该带 token」绑死：属主 one-shot 也有 callerToken、同样该保留）。
   * ⚠️ 只对 pi provider 有效：Cursor 路径的本地 agent shell 由 SDK 拉起、原样继承 server 的 process.env，
   * SDK 没有 env 选项、也不能临时删进程全局 env（会弄坏属主并行会话）——所以 Cursor 下该标记是空操作，
   * 不下发给 SDK（见 git-token-env.ts 头部）。
   */
  omitGitToken?: boolean;
  /** 异步分配真实会话 ID 的后端（如 Antigravity）在拿到真实 ID 后回调 */
  onAgentIdResolved?: (agentId: string) => void;
  /** 后端向用户展示的降级/配置提示（如 ACP 降级 stream-json、思考档回退默认） */
  onNotice?: (message: string) => void;
};
export type AgentResumeInput = NonNullable<CursorResumeInput> & {
  providerId?: string;
  callerToken?: string;
  /** 同 create */
  systemToolNames?: readonly string[];
  readOnly?: boolean;
  /** 同 create */
  taskId?: string;
  /** 同 create */
  backgroundSubagents?: boolean;
  /** 同 create（含「Cursor 下无效」的限制） */
  omitGitToken?: boolean;
  /** 同 create */
  onNotice?: (message: string) => void;
}; 
export type AgentPromptInput = NonNullable<CursorPromptInput> & {
  providerId?: string;
};

type FacadeExtras = {
  providerId?: string;
  callerToken?: string;
  systemToolNames?: readonly string[];
  readOnly?: boolean;
  taskId?: string;
  backgroundSubagents?: boolean;
  omitGitToken?: boolean;
  onAgentIdResolved?: (agentId: string) => void;
  onNotice?: (message: string) => void;
};

/**
 * Cursor 内置白名单（read/grep only）：`readOnly: true` 时作为 `tools`（allowed-tools，SDK 服务端强制、本地无法验证）下发。
 * 有真实接线：需求群受限答疑旁路（restricted-question.ts）传 `readOnly: true`——Cursor 路径用本数组，
 * pi 路径用 custom-agent-backend 的 `RESTRICTED_READONLY_TOOL_NAMES`（pi-coding-tools.READONLY_CUSTOM_TOOL_NAMES
 * 去掉 merge_test_mr，只剩 read / grep / glob）。受限 agent 因此没有 shell / 写类工具；
 * 但 Cursor 路径的 read 由 SDK 本地执行、没有路径约束（见 restricted-question.ts 里的残余风险说明）。
 */
export const READONLY_BUILTIN_TOOLS = ["read", "grep"] as const;

const stripFacadeExtras = <T extends FacadeExtras>(
  input: T,
): {
  providerId?: string;
  callerToken?: string;
  systemToolNames?: readonly string[];
  readOnly?: boolean;
  taskId?: string;
  backgroundSubagents?: boolean;
  omitGitToken?: boolean;
  onAgentIdResolved?: (agentId: string) => void;
  onNotice?: (message: string) => void;
  rest: Omit<
    T,
    | "providerId"
    | "callerToken"
    | "systemToolNames"
    | "readOnly"
    | "taskId"
    | "backgroundSubagents"
    | "omitGitToken"
    | "onAgentIdResolved"
    | "onNotice"
  >;
} => {
  const {
    providerId,
    callerToken,
    systemToolNames,
    readOnly,
    taskId,
    backgroundSubagents,
    omitGitToken,
    onAgentIdResolved,
    onNotice,
    ...rest
  } = input;
  return {
    providerId,
    callerToken,
    systemToolNames,
    readOnly,
    taskId,
    backgroundSubagents,
    omitGitToken,
    onAgentIdResolved,
    onNotice,
    rest,
  };
};

/**
 * Cursor 路径：正式会话把系统工具挂进 local.customTools。
 * 同时挂 `subagent`（能指定模型 / effort、能 resume 的子代理）——只在挂系统工具时
 * 才有（受限答疑 / 只读轮次没有 callerToken，也就没有子代理；属主一次性 agent 有 callerToken，系统工具收窄到 systemToolNames，子代理照挂）。
 * 挂了它就**同时关掉 SDK 原生 `task`**（加进 `disallowedTools`）：原生 task 本地固定用 composer 系、
 * 选不了模型，留着会让模型顺手选到它、子任务悄悄降级。没挂 `subagent` 的会话不动。
 * `disallowedTools` 不持久化，create / resume 每次都要传——两条路径都经过这里。
 * 返回的 link 要在 agent 创建后 `attach(agent)`，把父 run 的取消联动到子 run。
 */
const cursorToolCapabilitySignature = (): string => {
  let adv = true;
  try {
    adv = getBrowserSettingsSync().advancedTools === true;
  } catch {
    adv = false;
  }
  return [
    isBrowserBridgeAvailable() ? "1" : "0",
    isDesktopBridgeAvailable() ? "1" : "0",
    isComputerUseEnabledSync() ? "1" : "0",
    adv ? "1" : "0",
  ].join(":");
};

/**
 * Cursor SDK 1.0.37 支持通过 SendOptions.local.customTools 逐轮替换工具表。
 * 当用户在设置中切换 computerUse / browserAdvancedTools 或桥接状态变化时，
 * 下一轮 send 自动刷新工具集合，无需重建会话。
 */
export const __wrapAgentWithLiveToolsForTest = <A extends object>(
  agent: A,
  refresh: {
    initialSig: string;
    callerToken: string;
    subagentTool: Parameters<typeof withFlowshipSdkCustomTools>[2];
    opts: Parameters<typeof withFlowshipSdkCustomTools>[3];
    getSig?: () => string;
    buildTools?: (
      callerToken: string,
      opts: Parameters<typeof withFlowshipSdkCustomTools>[3],
    ) => Record<string, unknown>;
  },
): A => {
  let lastSig = refresh.initialSig;
  const readSig = refresh.getSig ?? cursorToolCapabilitySignature;
  const makeTools = refresh.buildTools ?? buildSdkCustomTools;
  return new Proxy(agent, {
    get(target, prop, receiver) {
      if (prop === "send") {
        const origSend = Reflect.get(target, prop, target) as (
          prompt: string,
          sendOpts?: Record<string, unknown>,
        ) => unknown;
        return (prompt: string, sendOpts?: Record<string, unknown>) => {
          const sig = readSig();
          const localObj =
            sendOpts?.local && typeof sendOpts.local === "object"
              ? (sendOpts.local as Record<string, unknown>)
              : undefined;
          if (sig !== lastSig && !localObj?.customTools) {
            const prevSig = lastSig;
            const customTools = {
              ...makeTools(refresh.callerToken, refresh.opts),
              ...(refresh.subagentTool ?? {}),
            };
            const mergedOpts = {
              ...(sendOpts ?? {}),
              local: {
                ...(localObj ?? {}),
                customTools,
              },
            };
            // P2-1: 仅在 origSend 成功后才提交 lastSig；同步抛错或 reject 时回滚，确保下次重试仍带上新工具表
            lastSig = sig;
            try {
              const out = origSend.call(target, prompt, mergedOpts);
              if (out && typeof (out as PromiseLike<unknown>).then === "function") {
                return Promise.resolve(out).catch((err) => {
                  if (lastSig === sig) lastSig = prevSig;
                  throw err;
                });
              }
              return out;
            } catch (err) {
              if (lastSig === sig) lastSig = prevSig;
              throw err;
            }
          }
          return sendOpts === undefined
            ? origSend.call(target, prompt)
            : origSend.call(target, prompt, sendOpts);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
};

const wrapAgentWithLiveTools = __wrapAgentWithLiveToolsForTest;

const attachFlowshipTools = <
  T extends {
    local?: CursorCreateInput["local"];
    apiKey?: string;
    model?: CursorCreateInput["model"];
    disallowedTools?: CursorCreateInput["disallowedTools"];
  },
>(
  input: T,
  callerToken: string | undefined,
  /** chat 会话：开后台运行，收尾事件按 taskId 投递；缺任一项 = 一律前台 */
  background?: { taskId?: string; enabled?: boolean },
  /** 只挂这些名字的系统工具（不传 = 全挂），见 AgentCreateInput.systemToolNames */
  systemToolNames?: readonly string[],
): {
  input: T;
  subagent: SubagentLink | undefined;
  wrapLiveTools: (<A extends object>(agent: A) => A) | undefined;
} => {
  if (!callerToken) return { input, subagent: undefined, wrapLiveTools: undefined };
  // 本 agent 实例的 `wait` 等待 scope：run 被取消 / 会话被关时（懒重启、错误收尾、超时……）
  // 经 subagent 的取消联动按它叫醒——按实例不按 taskId，新旧实例同属一个任务时不互相误伤
  const waitScope = `wait-scope:${randomUUID()}`;
  const subagent = createCursorSubagentLinkForSession({
    apiKey: input.apiKey ?? "",
    parentModel: input.model,
    cwd: input.local?.cwd,
    ...(background?.enabled && background.taskId
      ? { backgroundTaskId: background.taskId }
      : {}),
    onParentCancel: () => {
      interruptWaits(waitScope, "cancel");
    },
    // 子代理过程记录（详情面板）：task / chat 两种模式都记，按 taskId 落到任务目录
    ...(background?.taskId
      ? {
          transcripts: {
            start: (init) =>
              startSubagentRun({
                ...init,
                taskId: background.taskId!,
                provider: "cursor",
              }),
          },
        }
      : {}),
  });
  const toolOpts = {
    taskId: background?.taskId,
    waitScope,
    ...(systemToolNames ? { systemToolNames } : {}),
  };
  const extraTools = { [CURSOR_SUBAGENT_TOOL_NAME]: subagent.tool };
  const initialSig = cursorToolCapabilitySignature();
  return {
    input: {
      ...input,
      local: withFlowshipSdkCustomTools(
        input.local,
        callerToken,
        extraTools,
        // taskId 给 `wait`：停止 / 插话 / 「跳过等待」按它唤醒（background.taskId 在两条路径都会传）；
        // waitScope：本实例被取消 / 关闭时按它唤醒
        toolOpts,
      ),
      disallowedTools: withNativeTaskDisabled(input.disallowedTools),
    },
    subagent,
    wrapLiveTools: (agent) =>
      wrapAgentWithLiveTools(agent, {
        initialSig,
        callerToken,
        subagentTool: extraTools,
        opts: toolOpts,
      }),
  };
};

/** 上下文窗口不给用户选、发给 SDK 前剥掉，走模型默认 */
const stripHiddenModelParams = <
  T extends { model?: { id: string; params?: Array<{ id: string; value: string }> } },
>(
  input: T,
): T => {
  if (!input.model) return input;
  const model = withoutHiddenModelSelection(input.model);
  if (model === input.model) return input;
  return { ...input, model };
};

/** pi 只在自定义分支动态加载，cursor 路径不拖进 webpack server bundle */
const loadCustomBackend = () => import("./custom-agent-backend");
/** Antigravity CLI 后端按需加载，不用不占启动开销 */
const loadAntigravityBackend = () => import("./antigravity-agent-backend");

/**
 * 解析本窗口的 agent 后端凭据：
 * - providerId 指向 antigravity → antigravity（本地 agy CLI + Google 登录态）
 * - providerId 指向一条自定义（含地址被清空）→ custom，空地址让后面失败
 * - 已删的 id / cursor → cursor（用调用方传的 apiKey）
 */
export const resolveBackendCreds = async (
  clientApiKey: string,
  providerId?: string,
  sessionAgentId?: string,
): Promise<BackendCreds> => {
  const result = await readSettingsFile();
  const raw = result.status === "ok" ? result.settings : null;
  const migrated = migrateProviderSettings({
    provider: raw?.provider,
    customProvider: raw?.customProvider,
    customProviders: raw?.customProviders,
  });
  const settings = { customProviders: migrated.customProviders };
  const id = resolveTaskProvider(
    { provider: providerId, sessionAgentId },
    settings,
  );
  if (isAntigravityProvider(id)) {
    const binaryPath =
      typeof raw?.antigravityPath === "string" && raw.antigravityPath.trim()
        ? raw.antigravityPath.trim()
        : undefined;
    return {
      kind: "antigravity",
      ...(binaryPath ? { binaryPath } : {}),
    };
  }
  if (!isCursorProvider(id)) {
    const cp = findCustomProvider(settings, id);
    // 明确是自定义就不要 silently 掉回 Cursor（空地址让后面失败，避免跑错后端）
    return {
      kind: "custom",
      apiKey: cp?.apiKey ?? "",
      baseUrl: cp?.baseUrl.trim() ?? "",
      format:
        cp?.format === "anthropic"
          ? "anthropic"
          : cp?.format === "openai"
            ? "openai"
            : "auto",
    };
  }
  return { kind: "cursor", apiKey: clientApiKey };
};

export const resolveProviderIdFromDisk = async (task: {
  provider?: string;
  sessionAgentId?: string;
}): Promise<string> => {
  const result = await readSettingsFile();
  const migrated = migrateProviderSettings(
    result.status === "ok" ? result.settings : {},
  );
  return resolveTaskProvider(task, migrated);
};

/**
 * 起新会话用的 providerId：同 resolveProviderIdFromDisk，但任务绑定的自定义提供方已被删除时直接报错，
 * 不静默落回 Cursor（第三轮 D1-03：旧对话的上下文 / 代码会悄悄改走云端，违背选内网网关的初衷）。
 * 配置读不出来时不判「已删除」（空的 customProviders 只是读盘失败的副产物）。
 */
export const resolveProviderIdForCreate = async (task: {
  provider?: string;
  sessionAgentId?: string;
}): Promise<string> => {
  const result = await readSettingsFile();
  const migrated = migrateProviderSettings(
    result.status === "ok" ? result.settings : {},
  );
  if (result.status === "ok" && isTaskProviderDangling(task, migrated)) {
    throw new Error(DANGLING_TASK_PROVIDER_MESSAGE);
  }
  return resolveTaskProvider(task, migrated);
};

/**
 * `Agent` facade——签名 / 返回类型与 @cursor/sdk 的 Agent 完全一致，
 * 四个调用点只需把 `import { Agent } from "@cursor/sdk"` 换成这里。
 */
export const Agent = {
  async create(input: AgentCreateInput): Promise<AgentInstance> {
    const {
      providerId,
      callerToken,
      systemToolNames,
      readOnly,
      taskId,
      backgroundSubagents,
      omitGitToken,
      onAgentIdResolved,
      onNotice,
      rest,
    } = stripFacadeExtras(input);
    const creds = await resolveBackendCreds(rest.apiKey ?? "", providerId);
    const sanitized = stripHiddenModelParams(
      readOnly ? { ...rest, tools: [...READONLY_BUILTIN_TOOLS] } : rest,
    );
    // readOnly 时不挂系统 customTools（submit_work 等能落盘）：Cursor 的 tools 白名单
    // 只管内置工具，customTools 走 "mcp" 族——默认按管不住处理，和 pi 对齐（双收敛）。
    const effectiveCallerToken = readOnly ? undefined : callerToken;
    if (creds.kind === "antigravity") {
      const { createAntigravityAgent } = await loadAntigravityBackend();
      return createAntigravityAgent({
        ...sanitized,
        ...(creds.binaryPath ? { binaryPath: creds.binaryPath } : {}),
        callerToken: effectiveCallerToken,
        ...(systemToolNames ? { systemToolNames } : {}),
        ...(readOnly ? { readOnly: true } : {}),
        ...(omitGitToken ? { omitGitToken: true } : {}),
        ...(taskId ? { taskId } : {}),
        ...(onAgentIdResolved ? { onAgentIdResolved } : {}),
        ...(onNotice ? { onNotice } : {}),
      } as AntigravityAgentInput) as unknown as AgentInstance;
    }
    if (creds.kind === "custom") {
      const { createCustomAgent } = await loadCustomBackend();
      return createCustomAgent({
        ...sanitized,
        ...creds,
        callerToken: effectiveCallerToken,
        ...(systemToolNames ? { systemToolNames } : {}),
        ...(readOnly ? { readOnly: true } : {}),
        // 仅 pi 路径下发：Cursor 路径摘不掉 token（SDK 继承 server env），见 AgentCreateInput.omitGitToken
        ...(omitGitToken ? { omitGitToken: true } : {}),
        ...(taskId ? { taskId } : {}),
      } as CustomAgentInput) as unknown as AgentInstance;
    }
    const attached = attachFlowshipTools(
      sanitized,
      effectiveCallerToken,
      {
        taskId,
        enabled: backgroundSubagents,
      },
      systemToolNames,
    );
    const withTools = await withCursorJsonlStore(attached.input);
    const agent = await CursorAgent.create(withTools);
    // 必须在 subagent.attach 之前包 live-tools Proxy，确保 WeakMap（parentModel / displayLookup / sessionControl）
    // 以最终返回给调用方的 wrapped 对象引用为键，避免后台子代理/回收保护/徽标失配
    const liveAgent = attached.wrapLiveTools ? attached.wrapLiveTools(agent) : agent;
    return attached.subagent ? attached.subagent.attach(liveAgent) : liveAgent;
  },

  async resume(
    agentId: string,
    input: AgentResumeInput,
  ): Promise<AgentInstance> {
    const {
      providerId,
      callerToken,
      systemToolNames,
      readOnly,
      taskId,
      backgroundSubagents,
      omitGitToken,
      onNotice,
      rest,
    } = stripFacadeExtras(input);
    const creds = await resolveBackendCreds(
      rest.apiKey ?? "",
      providerId,
      agentId,
    );
    const sanitized = stripHiddenModelParams(
      readOnly ? { ...rest, tools: [...READONLY_BUILTIN_TOOLS] } : rest,
    );
    // 同 create：readOnly 不挂系统 customTools（双收敛）。
    const effectiveCallerToken = readOnly ? undefined : callerToken;
    if (creds.kind === "antigravity") {
      const { resumeAntigravityAgent } = await loadAntigravityBackend();
      return resumeAntigravityAgent(agentId, {
        ...sanitized,
        ...(creds.binaryPath ? { binaryPath: creds.binaryPath } : {}),
        callerToken: effectiveCallerToken,
        ...(systemToolNames ? { systemToolNames } : {}),
        ...(readOnly ? { readOnly: true } : {}),
        ...(omitGitToken ? { omitGitToken: true } : {}),
        ...(taskId ? { taskId } : {}),
        ...(onNotice ? { onNotice } : {}),
      } as AntigravityAgentInput) as unknown as AgentInstance;
    }
    if (creds.kind === "custom") {
      const { resumeCustomAgent } = await loadCustomBackend();
      return resumeCustomAgent(agentId, {
        ...sanitized,
        ...creds,
        callerToken: effectiveCallerToken,
        ...(systemToolNames ? { systemToolNames } : {}),
        ...(readOnly ? { readOnly: true } : {}),
        ...(omitGitToken ? { omitGitToken: true } : {}),
        ...(taskId ? { taskId } : {}),
      } as CustomAgentInput) as unknown as AgentInstance;
    }
    const attachedResume = attachFlowshipTools(
      sanitized,
      effectiveCallerToken,
      {
        taskId,
        enabled: backgroundSubagents,
      },
      systemToolNames,
    );
    const withToolsResume = await withCursorJsonlStore(attachedResume.input);
    const agent = await CursorAgent.resume(agentId, withToolsResume);
    // 同 create：先包 live-tools Proxy 再 attach，保持 WeakMap 引用一致
    const liveResumeAgent = attachedResume.wrapLiveTools
      ? attachedResume.wrapLiveTools(agent)
      : agent;
    return attachedResume.subagent
      ? attachedResume.subagent.attach(liveResumeAgent)
      : liveResumeAgent;
  },

  async prompt(
    prompt: string,
    input: AgentPromptInput,
  ): Promise<Awaited<ReturnType<typeof CursorAgent.prompt>>> {
    const { providerId, rest } = stripFacadeExtras(input);
    const creds = await resolveBackendCreds(rest.apiKey ?? "", providerId);
    const sanitized = stripHiddenModelParams(rest);
    if (creds.kind === "antigravity") {
      const { promptOnceAntigravity } = await loadAntigravityBackend();
      return promptOnceAntigravity(prompt, {
        ...sanitized,
        ...(creds.binaryPath ? { binaryPath: creds.binaryPath } : {}),
      } as AntigravityAgentInput) as unknown as Awaited<
        ReturnType<typeof CursorAgent.prompt>
      >;
    }
    if (creds.kind === "custom") {
      const { promptOnceCustom } = await loadCustomBackend();
      return promptOnceCustom(prompt, {
        ...sanitized,
        ...creds,
      } as CustomAgentInput) as unknown as Awaited<
        ReturnType<typeof CursorAgent.prompt>
      >;
    }
    return CursorAgent.prompt(prompt, await withCursorJsonlStore(sanitized));
  },
};
