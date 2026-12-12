/**
 * 文本截断尾巴的**唯一真相源**（client / server 共用，不依赖任何 IO）。
 *
 * 落盘时超长字符串会被截断并追加 `…(truncated N chars)`（见 `server/task-stream.ts` 的 `truncate`），
 * 而读取端要能从「这串已经不是合法 JSON」认出「它只是被截断了」——
 * 两边靠字符串约定耦合过一次（评审 P4）：谁改了尾巴文案，容错就静默失效。
 * 所以尾巴的生成与识别都放这里，两个模块共用。
 */

/** 生成截断尾巴（`removed` = 被砍掉的字符数） */
export const truncatedSuffix = (removed: number): string =>
  `…(truncated ${removed} chars)`;

/** 尾巴的匹配（兼容老数据里可能出现的三个 ASCII 点） */
const TRUNCATED_TAIL_RE = /(?:…|\.\.\.)\(truncated \d+ chars\)\s*$/;

/** 这串是不是被截断过（尾巴在最末） */
export const isTruncated = (s: string): boolean => TRUNCATED_TAIL_RE.test(s);
