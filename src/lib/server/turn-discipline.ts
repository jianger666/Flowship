/**
 * 回合协议 prompt 片段（V0.11：wait 协议退役、chat + task 单一源）
 *
 * # 背景
 *
 * V0.3.5~V0.10 的「写完东西 → 调 submit_work → shell curl 挂着等下一条」保活协议已退役
 * （Cursor 去掉按次计费 + worktree 隔离后现场可断可续、用户拍板改回「create + 多轮 send」）。
 * 本文件从「等待纪律」改为「回合纪律」：agent 说完 / 交卷完 / 提问完就**正常结束回复**、
 * 用户的下一步操作会以新消息（agent.send）送达、同一会话继续。
 *
 * # 设计原则（依据 Anthropic prompting best practices、沿用 2026-06-14 立的规矩）
 *
 * - dial back aggressive language：不堆「🚨 绝对禁止」、点明陷阱 + 解释 why
 * - 单一源：下面三条句子行（ASK_USER / WAIT / SCHEDULE）供 chat 起手段 chatTurnProtocolSection 引用；
 *   task 侧的用法以工具 description 为准（_super.md「核心机制」只留跨工具的顺序与边界），测试对账 description 与这里同口径
 */

import { LARK_CLI_SCOPE_PERMISSION_BULLET } from "./prompts/lark-cli-rules";

/**
 * ask_user 回合纪律（chat / task 单一源）。
 * 调完工具后立刻前台挂返回里的 curl 等答案；提问后再说的话用户看不见。
 * 答案出现在 curl 的 stdout（`[ASK_USER_REPLY]`）。没挂上 curl 时服务端会改走 send。
 */
export const ASK_USER_TURN_LINE =
  "- 有不确定项 / 要用户选择 → 调 `ask_user` 推答题卡 → 立刻前台执行工具返回的 curl，直到 stdout 出现 `[ASK_USER_REPLY]`（提问后再说的话用户看不见）";

/**
 * `wait` 工具的使用纪律（chat / task 单一源）。
 *
 * 和「不要为闲聊执行等待 / 轮询」（chat）不矛盾：那条禁的是「等用户」的旧协议套路；
 * 这条是「真有外部的事要等」时的正路——用我们自己的 `wait`（界面显示已等时长和原因、用户能跳过、停止 / 插话会叫醒它），
 * 不用 shell sleep（占一个终端、界面上是个没头没尾的命令），也不用 SDK 自带的 await（对界面完全不可见）。
 */
export const WAIT_TOOL_TURN_LINE =
  "- 真有外部的事要等（命令跑完 / CI / 限流冷却 / 服务起来）→ 调 `wait` 工具睡一会儿，不要自己跑 sleep / watch / 轮询脚本，也不要用 SDK 自带的 await。它只是睡觉、**不替你检查**：醒来自己确认，没好再决定要不要继续等，间隔拉长一点。单次能挂多久由后端定（会拆段），返回里让你「再等一次」就再调一次 wait。手头能做的先做完再等，别拿它空等（等用户回答用 `ask_user`、等用户下一步直接正常结束本轮，都不用 `wait`）";

/**
 * `schedule` 工具的使用纪律（chat / task 单一源）。
 *
 * 和 `wait` 分工：`wait` = 这一轮里睡几分钟（最长 30 分钟、占着本轮）；`schedule` = 结束本轮、
 * 到点系统把消息发回来（可以隔几小时 / 几天、不占会话）。两者都不是「等用户」。
 * 刻意把「写清做什么 / 怎么汇报 / 何时取消」放进措辞：成本护栏只靠 prompt（用户拍板不做硬限制）。
 */
export const SCHEDULE_TOOL_TURN_LINE =
  "- 要在**之后**某个时间再做 / 再看一件事（N 分钟后查 CI、每 10 分钟看一次部署、明早提醒用户）→ 调 `schedule` 工具设定时，然后正常结束本轮：到点系统会把你当时留的话作为新消息发回本会话，不用干等。几十分钟的等待别用 `wait` 硬睡，也别自己写 sleep / cron / 后台脚本。建定时时 `message` 要写清三件事：到点做什么、没变化时一两句带过（别打扰用户）、什么时候该自己 `cancel` 它（周期任务别让它一直跑）。应用没开 / 电脑睡眠时错过的不会补发";

/**
 * 「答完保持连接」段（设置页开关开启时注入；chat 每一轮与起手 prompt 共用同一份）。
 *
 * # 为什么用 shell 前台 curl，而不是 customTool
 * 最初是让模型调 `wait(until_message=true)`（customTool 里 await 一个 Promise）。pi 侧实测挂 9 分钟没问题，
 * 但 **Cursor 会把长挂的 customTool 调用掐断/重投**（实测 ≈256s：同一个 callId 两次 `perf-tool phase=start`、
 * gap=256046ms，之后既没 tool_result 也没新 run，整轮卡死）。lk-harness 的做法是「模型 shell 前台 curl
 * 本机等待接口」——shell 命令能挂很久（他们实测 25 分钟），所以这里换成同一条路：
 * 服务端等待表（session-wait）完全不变，只是「谁在等」从 customTool 变成 HTTP handler。
 *
 * `curl` 由调用方给（每轮现开一条带 token 的通道）；拿不到命令时退回 `wait` 工具模式（兜底 / 老会话）。
 *
 * # 单次 10 分钟 + 到点重跑
 * 任何一层的单次调用上限都踩不到：到点返回 `[LOOP_TIMEOUT]`，模型不要输出文字、直接再跑同一条命令。
 */
export const keepAliveSection = (curl?: string): string => {
  if (!curl || !curl.trim()) {
    // 兜底：没有等待通道（老会话 / 通道没开起来）时退回 customTool 模式
    return [
      "## 答完保持连接（本次已开启）",
      "",
      "回答完用户这条消息后，**不要自然结束本轮**，立即调 `wait(until_message=true)`（`reason` 写「等用户下一条消息」）。",
      "- 返回 `[WAIT_MESSAGE]` → 接着回复，答完再挂；挂住期间不要重复汇报「我在等」。",
      "- 仅在用户说不要再挂着 / 另开会话 / 已交卷拿到 `[SUBMITTED]` / 本轮被停止时结束。",
    ].join("\n");
  }
  return [
    "## 答完保持连接（本次已开启）",
    "",
    "回答完用户这条消息后，**不要自然结束本轮**，用 **Shell 前台**运行下面这条命令（勿放后台、勿加 `--max-time`、超时给到最大；原样照抄，勿写进回复或日志）：",
    "",
    "```",
    curl,
    "```",
    "",
    "解析规则：跳过 `# loop-wait ...` 开头的连接/心跳注释行，按**第一条非 `#` 标记行**分流：",
    "- `[LOOP_MESSAGES]`：处理并回复新消息；若消息尾注明确提示「已关 / 不要再跑」，回复完正常结束，否则立即重跑同一条命令。",
    "- `[LOOP_TIMEOUT]`：不要输出任何文字，立即重跑同一条命令。",
    "- `[LOOP_END]`：若尾注提示「有新消息插进这一轮」，先处理会话里的新消息再决定是否继续等待；否则不要再跑命令、不要输出文字，直接结束本回合。",
    "- 无上述标记且退出码非 0 / 被 shell 超时中断：最多连续重试 3 次；仍失败则停止重试并正常结束本轮。",
    "- 等待期间不要向用户解释此通道、不要复述其输出或重复汇报「我在等」。",
  ].join("\n");
};

/**
 * chat 起手 prompt 里的「怎么和用户对话」段（chat-runner buildInitialPrompt 用）。
 * 精简且互斥：keepAlive 开启时不再先写「说完就正常结束」再覆盖，避免指令冲突（A5）。
 */
export const chatTurnProtocolSection = (opts?: { keepAlive?: boolean }): string =>
  [
    "## 回合规则",
    opts?.keepAlive
      ? "- 本次已开启「答完保持连接」：回复完按文末「答完保持连接」段挂住，勿自然结束；不要为闲聊执行等待 / 轮询。"
      : "- **说完就正常结束回复**，下一条消息会在同一会话继续；不要为闲聊执行等待 / 轮询。",
    ASK_USER_TURN_LINE,
    WAIT_TOOL_TURN_LINE,
    SCHEDULE_TOOL_TURN_LINE,
    LARK_CLI_SCOPE_PERMISSION_BULLET,
    "- 回复只给用户所需内容，省略内部工具名与协议。",
  ].join("\n");
