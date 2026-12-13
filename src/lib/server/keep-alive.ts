/**
 * 「答完保持连接」（keepAliveAfterReply）的判定与准入。
 *
 * 为什么是**同步**判定：chat 的 `sendChatMessage` 从「占 runActive → agent.send」这一段不允许出现 await
 * （外来内容中途标记必须紧贴 send），而 task 的注入链也只想读一次不做额外 IO。
 * 所以统一读 settings-fs 的进程快照（`readSettingsSnapshot`，由每次读盘 / 写盘刷新）。
 *
 * 快照没读过 = 关：宁可少挂一次保活，也不能让一个本来该正常结束的轮次挂住。
 */
import { isScheduledRunText } from "./chat-reclaim";
import { readSettingsSnapshot } from "./settings-fs";

export const keepAliveEnabledNow = (): boolean =>
  readSettingsSnapshot()?.keepAliveAfterReply === true;

/**
 * 开关的**三态**（供“某个已经在跑的等待该不该继续”类判定用）：
 * `true` 开 / `false` 明确关 / `null` 快照还没读过（不知道）。
 *
 * 为什么不直接用 {@link keepAliveEnabledNow}：它把“没读过”也归成 false，对“要不要**开始**保活”是安全方向；
 * 但对“已经在挂的保活要不要**提前收尾**”就不是了——快照没读过时贸然收尾会把一个本该继续的会话断掉。
 */
export const keepAliveSettingNow = (): boolean | null => {
  const snap = readSettingsSnapshot();
  if (!snap) return null;
  const v = snap.keepAliveAfterReply;
  return typeof v === "boolean" ? v : null;
};

/**
 * 这一轮该不该带「答完保持连接」的提示。
 *
 * chat 与 task 两条注入链共用同一把尺子（评审 P1-1：chat 侧此前无条件注入，口径与 task 不一致）：
 * - **外来内容轮**（foreignContentTurn）：这一轮带着 midRun 限制标记（scope=desktop），
 *   那个标记只在**正常收尾**时按名清；保活让这一轮永不收尾 ⇒ 群里别人 @ 一次之后，
 *   属主后面几条消息的 desktop_* / submit_work 会一直被硬拒、且看不出原因。
 * - **定时触发轮**（isScheduledRunText）：系统托管的一次性回合，没有「用户下一条消息」可等。
 * - 其余（属主自己的对话轮）才带。
 */
export const shouldKeepAliveTurn = (args: {
  /** 设置页开关（`keepAliveEnabledNow()`；新会话起手时用当次读到的 settings 结果） */
  enabled: boolean;
  /** 这条消息的内容出自别人（所有者空 @ 引用别人 / 一句话再引用别人） */
  foreignContentTurn?: boolean;
  /** 这条消息的文本（用来认定时触发轮） */
  text: string;
}): boolean =>
  args.enabled &&
  args.foreignContentTurn !== true &&
  !isScheduledRunText(args.text ?? "");
