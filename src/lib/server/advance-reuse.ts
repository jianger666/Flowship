/**
 * 「推进」要不要**续用当前会话**的判定（纯函数 + 设置快照读取）。
 *
 * # 口径（v1.10.7 用户拍板）
 * 默认**续用**（设置页「推进时保持同一会话」默认开）：推进 = 你在同一个对话里让 AI 干下一件事，
 * 会话不该被悄悄重建。关掉则回到旧行为（每个 action 新起 agent）。
 * 推进弹窗里可以**单次**覆盖（`reuseAgent` 显式给值优先）。
 *
 * # 为什么还要读设置而且允许关
 * 续用有两个真实代价（设置页文案里也写了）：
 *   - **换模型不生效**：模型是起会话时定下的，续用发送不带 model（Cursor 的 send 换不了模型）；
 *   - **改 MCP / 技能不生效**：工具是会话建立时绑死的。
 * 需要「换了就立刻生效」的人把开关关掉（或临时在推进弹窗里取消勾选）。
 *
 * # 不受本判定影响的强制 fresh（task-runner 里的正确性护栏）
 * `ACTION_FRESH_AGENT_DEFAULT`（review 换人复审、custom 恒内置默认）、仓库列表漂移、切提供方、
 * 会话累计 input 超水位轮换，以及**本轮选的模型与会话实际模型不一致**（否则模型会被静默吞掉）。
 */
import { readSettingsSnapshot } from "./settings-fs";

/**
 * 最终是否续用：显式给值优先，否则跟设置走；设置没读过（快照缺）按默认 **true**——
 * 与 `local-store` 的默认值同口径，不能因为「还没读盘」就让用户每次推进都白重建一次会话。
 */
export const resolveAdvanceReuseAgent = (
  explicit: boolean | undefined,
  setting: boolean | undefined,
): boolean =>
  typeof explicit === "boolean"
    ? explicit
    : typeof setting === "boolean"
      ? setting
      : true;

/** 推进路由用：读设置快照（没读过 = undefined，交给上面的默认值） */
export const advanceReuseSessionSettingNow = (): boolean | undefined => {
  const snap = readSettingsSnapshot();
  if (!snap) return undefined;
  const v = snap.advanceReuseSession;
  return typeof v === "boolean" ? v : undefined;
};
