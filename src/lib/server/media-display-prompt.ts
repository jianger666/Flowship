/**
 * 「本地文件展示」提示词段（单一来源，只放**通用核心规则**）：告诉 AI——Flowship 能在对话里直接预览 / 播放本机文件，
 * 向用户展示 / 交付的每个本机文件（成品图片、音视频、文档、网页、导出文件……）都要写完整绝对路径（行内代码），
 * 不要只写文件名、不要「先给目录、再列一串文件名」、不要 `~/` 开头，也别为了展示去 `open` / `open -R` 弹 Finder 或系统播放器。
 *
 * 范围为什么是「展示给用户的本机文件」而不是「音视频」（R7-15）：原来只写「音频 / 视频」，同一条回复里 mp4 有播放入口、
 * 紧跟着的四张 jpg 只写了文件名——渲染端对裸文件名无能为力（`looksLikePath` 要求含 `/`；相对路径按任务 cwd 解析、
 * `~/` 不展开，都会指错地方），**绝对路径是唯一可靠的写法**，所以规则对所有「给用户看的文件」一视同仁。
 * 范围只是「给用户看的产物文件」，不是所有路径：仓库代码引用（`path:line`、从仓库根起算的相对路径）与 action artifact 的写法不变，
 * `prompts/_shared.md` §3 第 5 条的例外也只覆盖展示 / 交付的文件。
 * 函数名 / 常量名（`MEDIA_DISPLAY_*` / `mediaDisplayPromptSection`）为了少改动没有改；skill 仍叫 `media-playback`。
 *
 * 为什么只剩一句核心规则（R7-02）：规则只在会话第一条消息出现一次，长对话里模型会逐渐不照做（实测：同一个会话里 12 条回复写对过
 * 完整路径、4 条只写文件名，用户要「听听」时它只写了文件名、还自己 `open -R` 弹了 Finder）。原来的完整写法 + 反例把预算占满（1186 / 1200
 * 字节），加不进「别只写文件名 / 别用 open 弹窗口」。所以：主提示词压成一句不针对任何场景 / 用词的核心规则，细节（时间段 / 成组 /
 * 支持格式 / 反例）搬进平台 skill `skills/media-playback/SKILL.md`（随包、进 chat / task 的 skill 索引，按需读）。
 * 不做渲染端兜底、不做按关键词的轮次提醒（用户明确不要「专门命中」式的补丁）。
 *
 * 谁用：Chat 的 `buildInitialPrompt`（chat-runner）、任务的 `loadSharedPrompt`（task-prompts，追加在
 * sharedRules 末尾 → 预算 L1，永不被裁、字节计入）。**不要把同一段文字手抄进 prompts/_shared.md**——
 * 纯 md 引不了这个 helper，抄了必漂移（_shared.md §3 第 5 条只有一句指向本段的例外）。
 * 不注入：飞书群答疑只读 prompt（restricted-question）、子代理 prompt、标题生成等与对话界面无关的 prompt
 * （理由与完整清单见 docs/HANDOFF.md「提示词内置」一节）。
 *
 * 这里写的每一句都必须和真实解析器 / 真实界面一致：`tests/media-display-prompt.test.ts` 把本段里的行内代码示例喂给真实的
 * `parseMediaRefToken` / `looksLikePath` / `resolveLocalFileAbsolute`（示例路径解析出的绝对路径必须等于原路径），
 * 并用反例钉住「为什么必须是绝对路径」（裸文件名不是路径、`~/` 不展开）；skill 里的行内代码 / 链接示例也喂给真实的
 * `parseMediaRefToken` / `extractMediaRefsFromMarkdown`，skill 里的扩展名清单与 `VIDEO_EXTS` / `AUDIO_EXTS` 对账——
 * 谁改了解析规则而没改这里 / skill 会红。
 * 篇幅 ≤ 700 字节（测试守着，防膨胀；R7-15 从 500 放宽是因为范围由「音视频」扩到「所有展示给用户的文件」、
 * 多了「不要先给目录再列文件名 / 不要 `~/`」两条反例和一个 jpg 示例；细节仍进 skill，别塞回来）。
 *
 * ——每轮路径提醒（2026-11-30 补，见 {@link mediaDisplayReminder}）——
 * 上面「只在起手 prompt 里出现一次」被实测证伪了：规则在长会话里会漂。用户（原话「AI老是不给对路径，每次都需要我手动说」）的一个 chat
 * （11-26 起、27 条用户消息）里，AI 写对过 4 次完整路径，也有 3 次把成品写成「绝对目录 + 裸文件名 / 相对子目录」，其中一次整条回复
 * 一张图的路径都没给、只列了 `发布_上_175/` 这种相对目录；每次都是用户说「把成品的路径给我」「路径给对啊」之后下一条才改对。
 * 更要命的是起手规则对**已经在跑的会话不生效**（要新开才有）——那个会话已经 5 天，改起手提示词救不了它。
 * 所以补一句每轮重复的提醒：每轮现拼、不依赖会话是什么时候起的，改完对所有在跑的会话立刻生效。
 * 这是对 R7-15「没做每轮 reminder」的修正（当时没有证据，现在有了）；不是 R7-02 里用户拒绝的「专门命中」——
 * 不看关键词、不分场景、每轮同一句，也不重复起手规则里的示例和细节。渲染端兜底仍然不做（用户 11-10 的取舍没变）。
 * 注入点只有两处（别扩散，`tests/media-display-prompt.test.ts` 钉着）：chat 的 `composeChatPrompt`、任务 / one-shot 的 `buildAgentMessage`；
 * 两处都先问 {@link shouldAppendMediaReminder}：回复会原文发到飞书群的消息不带（群成员没有 Flowship 预览，见该函数）。
 */

import { GROUP_REPLY_WHERE } from "../group-non-owner-prompt";

export const MEDIA_DISPLAY_PROMPT_TITLE = "## 本地文件展示（Flowship 能在对话里直接预览 / 播放）";

/** 主提示词里指向 skill 的名字（skills/media-playback/SKILL.md 的 `name`） */
export const MEDIA_DISPLAY_SKILL_NAME = "media-playback";

export const mediaDisplayPromptSection = (): string =>
  [
    MEDIA_DISPLAY_PROMPT_TITLE,
    "",
    `向用户展示 / 交付本机文件（成品图片、音视频、文档、网页、导出文件……）时，每个文件都写**完整绝对路径**的行内代码（一个文件一个反引号，里面只放路径）：\`/Users/xxx/out/final.mp4\`、\`/Users/xxx/out/result.jpg\`。不要只写文件名；不要「先给目录、再列一串文件名」；不要 \`~/\` 开头；不要为了展示去 \`open\` / \`open -R\` 弹 Finder 或系统播放器。时间段、成组对比、支持格式等细节读 skill \`${MEDIA_DISPLAY_SKILL_NAME}\`。`,
  ].join("\n");

/**
 * 每轮消息末尾的那一句（与起手规则同一口径，只是每轮重复一次；为什么要有它见文件头「每轮路径提醒」）。
 *
 * 每个说法都对得上真解析器（`tests/media-display-prompt.test.ts` 喂真 `looksLikePath` / `resolveLocalFileAbsolute` 钉着）：
 * - 目录点不开：`looksLikePath` 要求最后一段非空且带 `.`，所以以 `/` 结尾的目录（绝对的、相对的都一样）不会变成入口；
 * - 「目录+文件名」点不开：目录本身不是入口、文件名又没有目录信息，两头都点不开——要每个文件各写完整路径；
 * - 裸文件名点不开：不含 `/` 就不是路径；
 * - 相对路径是「常指错地方」而不是「点不开」：它按任务工作目录解析，文件恰好在那里才对；AI 写的相对路径多半相对的是前文提到的某个目录，
 *   落到任务目录下就指错了。所以措辞没有写成「都点不开」——对任务目录内的相对路径那样说是夸大。
 *
 * 措辞取舍：括号 + 「系统提醒，不用回应」——防模型把它当用户说的话去答、或在回复里复述；
 * 不含任何场景 / 用词（不写「听 / 封面 / 截图」），只点名这个会话里真实踩过的几种错写法。每轮约 200 字节。
 */
export const MEDIA_DISPLAY_REMINDER =
  "（系统提醒，不用回应：给用户看的本机文件，每个都写完整绝对路径的行内代码；只给目录、「目录+文件名」、裸文件名，用户点不开，相对路径也常指错地方。）";

export const mediaDisplayReminder = (): string => MEDIA_DISPLAY_REMINDER;

/**
 * 这条要送给 agent 的消息，末尾要不要带那一句路径提醒。
 *
 * 正文里已经带着 {@link GROUP_REPLY_WHERE}（「你这一轮写的文字会原文发到该群……别出现 Flowship、事件流、产物文件路径这些群里看不到的东西」）
 * 就不带：两句话直接相反，而提醒排在整条消息的最后一段、模型对末段指令最敏感，会盖过前面那句——群成员点不开路径，还会露出本机目录结构
 * （第 35 轮评审 P2-1）。带着这一句的消息：
 *   - **所有者本人**在需求群里发的话——group-route 经 `agentContext` 把 `buildOwnerGroupNote` 拼在原文后面（尾注就在这里）；
 *   - 非属主 / 同权成员的约束段与「限制已关」声明——那两种由 `buildAgentMessage` 自己在后面追加，另有标志位，不在这里判。
 * 排队 / 推进占格时没有回群登记，尾注是 `replyToGroup:false` 的版本、不含这句 → 照常带（这一轮的回复只去 Flowship，路径是有用的）。
 *
 * 判据看**最终要送出去的那段文本**，而不是各条入口各传一个标志：直送 / 排队重放 / 「立即发送」steer / 唤醒后送达拼的是同一段文本，
 * 同一个判断就不会漏路（标志位要穿过 chat 队列 / task 队列 / 重放各一遍，漏一处就是又一个自相矛盾的点）。
 * 与群规则共用 {@link GROUP_REPLY_WHERE} 这同一个常量：规则那句怎么改，这里的判断都跟着走。
 */
export const shouldAppendMediaReminder = (messageText: string): boolean =>
  !messageText.includes(GROUP_REPLY_WHERE);
