/**
 * 任务页还没有会话时（输入条 / 定时到点落到的那条通道，`startOneShotQuestion`），那个 agent 能用的 Flowship 系统工具名。
 *
 * 单独成文件：task-runner 要用这份清单，而 flowship-tools 很重（拖着 task-fs / schedule-store / 飞书等一大串模块），
 * 不值得为一个名字数组在 task-runner 里再引一份；这里只依赖几个轻量常量。
 *
 * 与「自由对话」和「正式 action 会话」对齐：只要不依赖「当前正在跑某个 action 容器」的工具全部开放，
 * 任务还没推进过也能直接提 MR、创自定义 action、分享到群、查记忆、弹答题卡、设定时、启预览、登记推进等：
 * - 唯一不挂的只有 3 个强绑定当前 action 容器的工具：`submit_work`（当前 action 交卷）、
 *   `set_feishu_testers` / `notify_group_testers`（依赖当前 action 上下文）。
 * - **定时到点那一轮**（{@link ONE_SHOT_SCHEDULED_SYSTEM_TOOL_NAMES}）只留 `schedule` 和 `wait`：
 *   定时触发时没有用户在场，不应弹答题卡、自动推进、无人值守起长驻进程、写所有者授权或执行外发/写操作。
 * - 浏览器工具与子代理随 callerToken 一起挂（见 flowship-tools 的 `buildSdkCustomTools` /
 *   pi 的 `buildCustomTools`）——不受这份清单收窄；由 tests/one-shot-system-tools.test.ts「能力面」一节钉住。
 */
import { OWNER_NOTE_TOOL_NAME } from "@/lib/owner-note";
import { SCHEDULE_TOOL_NAME } from "@/lib/schedule";
import { WAIT_TOOL_NAME } from "@/lib/wait-display";

/** 与 flowship-tools 里 `askUserDef.name` 同值 */
export const ASK_USER_TOOL_NAME = "ask_user";

/** 与 flowship-tools 里 `advanceNextDef.name` 同值（tests/advance-chain-wiring.test.ts 钉死一致） */
export const ADVANCE_NEXT_TOOL_NAME = "advance_next";

/** 与 flowship-tools 里 `previewDef.name` 同值（tests/preview-tool.test.ts 钉死一致） */
export const PREVIEW_TOOL_NAME = "preview";

/** 用户在场说话（输入条 / 属主的聊天）那条一次性通道的系统工具清单：除强绑定当前 action 的工具外全部开放 */
export const ONE_SHOT_SYSTEM_TOOL_NAMES: readonly string[] = [
  ASK_USER_TOOL_NAME,
  "submit_mr",
  "create_custom_action",
  "share_to_group",
  "expect_group_reply",
  SCHEDULE_TOOL_NAME,
  WAIT_TOOL_NAME,
  ADVANCE_NEXT_TOOL_NAME,
  PREVIEW_TOOL_NAME,
  OWNER_NOTE_TOOL_NAME,
  "search_memory",
];

/**
 * 定时到点那一轮的清单：只留 `schedule` 与 `wait`，不挂任何需要用户在场或带外部副作用的工具。
 */
export const ONE_SHOT_SCHEDULED_SYSTEM_TOOL_NAMES: readonly string[] = [
  SCHEDULE_TOOL_NAME,
  WAIT_TOOL_NAME,
];

/**
 * 这一轮一次性 agent 该挂哪份系统工具清单（每轮重新算：同一任务的共用会话里，用户轮次与定时轮次交替时，
 * 两边各拿各的——两个后端的 resume 都按本轮入参重建工具，不会沿用上一轮的清单）。
 */
export const oneShotSystemToolNames = (scheduled: boolean): readonly string[] =>
  scheduled ? ONE_SHOT_SCHEDULED_SYSTEM_TOOL_NAMES : ONE_SHOT_SYSTEM_TOOL_NAMES;
