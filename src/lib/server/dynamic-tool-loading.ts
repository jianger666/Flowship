/**
 * 动态工具分组与按需加载（pi 后端专用；Cursor 走 SendOptions.local.customTools 实时装配）。
 *
 * 目标：在普通对话/编码轮次里不把 35 个 browser_* 与 11 个 desktop_* 工具全量塞进 LLM 请求，
 * 而是先只暴露 core 工具 + 轻量 `load_tool_group` 发现工具；
 * 模型调用 `load_tool_group`（或首条消息明显命中某组意图）时，立刻经 `session.setActiveToolsByName`
 * 在同一轮下一步激活完整强类型工具 schema，并同步返回对应安全边界。
 *
 * 安全约束：
 * - 非属主受限轮次（`isNonOwnerTurnActive`）一律拒绝调用 `load_tool_group` 且外层仍强制收窄白名单；
 * - 激活状态按会话粘性保持（避免同会话内反复失效提示词缓存）；
 * - `browser_advanced` 会自动连带激活 `browser` 基础组。
 */
import { Array as TBArray, Enum as TBEnum, Object as TBObject } from "typebox/type";

import { buildNonOwnerToolDenied } from "@/lib/group-non-owner-prompt";
import { isNonOwnerTurnActive, touchNonOwnerTurn } from "./non-owner-turn-guard";
import { BROWSER_SAFETY_SECTION, DESKTOP_SAFETY_SECTION } from "./prompts/context-blocks";

export type DynamicToolGroup = "browser" | "browser_advanced" | "desktop";

export const LOAD_TOOL_GROUP_TOOL_NAME = "load_tool_group";

/** 高级浏览器调试工具名（与 browser/tools-e2.ts 装配一致）。 */
export const BROWSER_ADVANCED_TOOL_NAMES: ReadonlySet<string> = new Set([
  "browser_network_rules",
  "browser_perf",
  "browser_sources",
  "browser_debug",
  "browser_record",
]);

export const classifyToolGroup = (name: string): "core" | DynamicToolGroup => {
  if (BROWSER_ADVANCED_TOOL_NAMES.has(name)) return "browser_advanced";
  if (name.startsWith("browser_")) return "browser";
  if (name.startsWith("desktop_")) return "desktop";
  return "core";
};

/** 统计当前注册表里有哪些可延迟加载的工具组。 */
export const collectAvailableDynamicGroups = (
  toolNames: readonly string[],
): Set<DynamicToolGroup> => {
  const groups = new Set<DynamicToolGroup>();
  for (const name of toolNames) {
    const g = classifyToolGroup(name);
    if (g !== "core") groups.add(g);
  }
  return groups;
};

/** 计算某组请求实际要激活的组集合（`browser_advanced` 自动包含 `browser`）。 */
export const expandDynamicGroups = (
  requested: readonly DynamicToolGroup[],
  available: ReadonlySet<DynamicToolGroup>,
): DynamicToolGroup[] => {
  const out = new Set<DynamicToolGroup>();
  for (const g of requested) {
    if (g === "browser_advanced") {
      if (available.has("browser_advanced")) out.add("browser_advanced");
      if (available.has("browser")) out.add("browser");
    } else if (available.has(g)) {
      out.add(g);
    }
  }
  return [...out];
};

/** 按已激活组集合过滤全量工具名（保留原顺序，core 与 `load_tool_group` 始终保留）。 */
export const resolveActiveToolNames = (
  allToolNames: readonly string[],
  activated: ReadonlySet<DynamicToolGroup>,
): string[] =>
  allToolNames.filter((name) => {
    const g = classifyToolGroup(name);
    return g === "core" || activated.has(g);
  });

const BROWSER_INTENT_RE =
  /\bbrowser_[a-z_]+\b|内置浏览器|打开网页|打开页面|浏览器里|访问网页|页面效果|看页面|登录网页|抓网页|网页截图/i;
const BROWSER_ADV_INTENT_RE =
  /\bbrowser_(?:network_rules|perf|sources|debug|record)\b|断点调试|sourcemap|heap_snapshot|性能\s*trace|录制页面|export_activity/i;
const DESKTOP_INTENT_RE =
  /\bdesktop_[a-z_]+\b|电脑操作|操作电脑|控制电脑|屏幕截图|截个屏|微信窗口|打开.{0,6}(?:微信|Safari|Chrome|记事本|Figma|Excel|Word)|锁屏操作/i;

/**
 * 轻量意图预激活（仅匹配高置信度关键词，避免普通研发消息误激活 35+ 工具）。
 * 即使未命中，模型也可随时调 `load_tool_group` 在同一轮下一步拿到完整工具 schema。
 */
export const detectPreActivatedGroups = (
  prompt: string,
  available: ReadonlySet<DynamicToolGroup>,
): DynamicToolGroup[] => {
  const hits: DynamicToolGroup[] = [];
  if (available.has("browser_advanced") && BROWSER_ADV_INTENT_RE.test(prompt)) {
    hits.push("browser_advanced");
  }
  if (available.has("browser") && (BROWSER_INTENT_RE.test(prompt) || hits.includes("browser_advanced"))) {
    hits.push("browser");
  }
  if (available.has("desktop") && DESKTOP_INTENT_RE.test(prompt)) {
    hits.push("desktop");
  }
  return [...new Set(hits)];
};

/** 从 pi 会话历史消息中恢复曾调用过的动态工具组（resumeCustomAgent 用，避免恢复后丢掉已用过的工具）。 */
export const collectUsedDynamicGroupsFromMessages = (
  messages: ReadonlyArray<unknown>,
  available: ReadonlySet<DynamicToolGroup>,
): Set<DynamicToolGroup> => {
  const used = new Set<DynamicToolGroup>();
  for (const msg of messages) {
    const content = (msg as { content?: unknown } | null)?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      const b = block as { type?: unknown; name?: unknown } | null;
      if (b?.type !== "toolCall" && b?.type !== "tool_use") continue;
      if (typeof b.name !== "string") continue;
      const g = classifyToolGroup(b.name);
      if (g === "browser_advanced") {
        if (available.has("browser_advanced")) used.add("browser_advanced");
        if (available.has("browser")) used.add("browser");
      } else if (g !== "core" && available.has(g)) {
        used.add(g);
      }
    }
  }
  return used;
};

/** pi 延迟加载发现提示（仅在存在未激活组时注入一次，避免 Cursor/Antigravity 出现无关工具名）。 */
export const formatDynamicToolLoadingHint = (
  available: ReadonlySet<DynamicToolGroup>,
  activated: ReadonlySet<DynamicToolGroup>,
): string => {
  const inactive = [...available].filter((g) => !activated.has(g));
  if (inactive.length === 0) return "";
  return `（按需工具提示：${inactive.join(" / ")} 组当前未挂载；需要调用相关工具时，先调 \`${LOAD_TOOL_GROUP_TOOL_NAME}\` 激活即可在下一步直接使用。）`;
};

/** 构造轻量 `load_tool_group` 工具定义（兼容 pi `ToolDefinition`）。 */
export const createLoadToolGroupDef = (opts: {
  availableGroups: ReadonlySet<DynamicToolGroup>;
  taskId?: string;
  onActivate: (groups: DynamicToolGroup[]) => { activated: DynamicToolGroup[]; tools: string[] };
}) => {
  const availableList = [...opts.availableGroups];
  return {
    name: LOAD_TOOL_GROUP_TOOL_NAME,
    label: "按需加载工具组",
    description:
      `按需激活内置工具组（下一步立即可直接调用）：可选 ${availableList.join(" / ")}。` +
      "browser=网页导航/读取/交互/网络/截图；browser_advanced=网络规则/性能/源码/断点/录制（自动含 browser）；desktop=桌面应用与键鼠操作。",
    parameters: TBObject({
      groups: TBArray(TBEnum(["browser", "browser_advanced", "desktop"]), {
        description: "要激活的工具组列表",
      }),
    }),
    execute: async (_toolCallId: string, params: unknown) => {
      if (opts.taskId && touchNonOwnerTurn(opts.taskId)) {
        throw new Error(buildNonOwnerToolDenied(LOAD_TOOL_GROUP_TOOL_NAME));
      }
      if (opts.taskId && isNonOwnerTurnActive(opts.taskId)) {
        throw new Error(buildNonOwnerToolDenied(LOAD_TOOL_GROUP_TOOL_NAME));
      }
      const raw = (params as { groups?: unknown } | null)?.groups;
      const requested = Array.isArray(raw)
        ? raw.filter(
            (g): g is DynamicToolGroup =>
              g === "browser" || g === "browser_advanced" || g === "desktop",
          )
        : [];
      const expanded = expandDynamicGroups(requested, opts.availableGroups);
      if (expanded.length === 0) {
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                ok: false,
                error: `当前会话没有可激活的目标工具组；可选：${availableList.join("、")}`,
              }),
            },
          ],
          details: undefined,
        };
      }
      const { activated, tools } = opts.onActivate(expanded);
      const safetyBlocks: string[] = [];
      if (activated.includes("browser") || activated.includes("browser_advanced")) {
        safetyBlocks.push(BROWSER_SAFETY_SECTION);
      }
      if (activated.includes("desktop")) {
        safetyBlocks.push(DESKTOP_SAFETY_SECTION);
      }
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              ok: true,
              activated,
              tools,
              note: "工具已激活，下一步可直接调用；请遵守以下安全边界。",
              ...(safetyBlocks.length > 0 ? { safetyRules: safetyBlocks.join("\n\n") } : {}),
            }),
          },
        ],
        details: undefined,
      };
    },
  };
};
