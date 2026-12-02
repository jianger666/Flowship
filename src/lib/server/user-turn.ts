/**
 * 「用户这一轮的话」交给 agent 的文本拼装（chat-inject / task-question-inject 共用的纯函数）。
 *
 * 为什么抽出来（2026-12-01「task 和 chat 保持一致」）：两条注入链各自拼了一份同样的配方——
 * 〔前缀声明〕+ skill 指引 + 用户原文 + 只给 agent 看的上下文（引用块 / 浏览器活动摘要…）。
 * 拼法各写一遍就会各漂各的，已经漂出来两处：
 *  - 纯附件消息（没有正文）+ 有上下文：chat 先垫一句占位再接上下文，task 直接接成「\n\n上下文」，
 *    agent 在 task 里只看到一个孤零零的引用块；
 *  - 纯附件消息的事件气泡：chat 不放占位文案（2026-07-20 用户拍板：缩略图 / chip 本身就是内容），
 *    task 却写进了「(用户附了图片 / 文件提问)」（见 task-question-inject 的 user_reply 落盘）。
 *
 * 只管「文本怎么拼」，不管「怎么送」：送达 / 排队 / 唤醒这些状态机两种会话不一样（task 有 action 容器），
 * 留在各自的注入链里。注意这份文本只进 `agent.send`——事件日志 / 界面里的用户消息仍是原文。
 */

/** 纯附件消息（没有正文）喂给 agent 的占位句：免得 agent 收到一条空消息，或只看到一个孤零零的上下文块 */
export const ATTACHMENT_ONLY_AGENT_TEXT = "(用户附了图片 / 文件)";

/** 有图片 / 文件路径但没有正文时给占位句，否则空串 */
export const attachmentOnlyFallback = (
  text: string,
  hasAttachments: boolean,
): string => (text.length === 0 && hasAttachments ? ATTACHMENT_ONLY_AGENT_TEXT : "");

export interface ComposeUserTurnInput {
  /**
   * 放在最前面的声明（含各自的换行）：关联回执的「只当数据用」头、隐式跳过提问的提示等。
   * 由调用方按顺序拼好——它们是会话形态 / 来源相关的，不属于共用配方。
   */
  prefix?: string;
  /** skill 指引（buildSkillDirective 的结果；没有 = 空串） */
  skillDirective: string;
  /** 用户原文（已 trim） */
  text: string;
  /** 只给 agent 看的上下文段（引用块 / 浏览器活动摘要…）：空串 / null / undefined 会被丢掉 */
  contexts: ReadonlyArray<string | null | undefined>;
  /** 这条消息带了图片 / 文件路径（决定纯附件时要不要垫占位句） */
  hasAttachments: boolean;
}

/**
 * 拼出这一轮喂给 agent 的文本：`prefix + skill 指引 + 原文 + 上下文尾巴`。
 * 上下文尾巴：有原文 → `\n\n` 隔开；原文为空而带了附件 → 先垫占位句再接上下文（agent 不会只看到一个引用块）。
 *
 * 不兜底成占位句：全部为空时返回空串，由调用方按需 `|| attachmentOnlyFallback(...)`
 * （前缀 / skill 指引非空时它们本身就是内容，不该再叠一句占位）。
 */
export const composeUserTurnText = (p: ComposeUserTurnInput): string => {
  const contexts = p.contexts.filter(
    (c): c is string => typeof c === "string" && c.length > 0,
  );
  const fallback = attachmentOnlyFallback(p.text, p.hasAttachments);
  const tail =
    contexts.length === 0
      ? ""
      : `${p.text.length > 0 ? "\n\n" : fallback ? `${fallback}\n\n` : ""}${contexts.join("\n\n")}`;
  return (p.prefix ?? "") + p.skillDirective + p.text + tail;
};
