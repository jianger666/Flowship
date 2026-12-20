/**
 * 上下文文档的「会话绑定快照」签名。
 *
 * 为什么需要：contextDocs 只在**起会话 / 重建会话**时渲染进 prompt（chat 侧 buildInitialPrompt、
 * task 侧 buildSuperPrompt）。热会话续接（chat-inject 的 lazy-restart 判定）原来只比
 * model / MCP / repoPaths / provider，**不比 contextDocs** —— 于是「12 分钟内的热会话」或
 * 「答完保持连接挂着」的时候新加 / 改了文档，AI 这一轮根本看不到，用户以为加完就能用。
 *
 * 这里给一份稳定的字符串签名，比对「会话启动时绑定的 vs 现在 task 上的」；变了就走懒重启
 *（和切模型 / 切 MCP / 切工作目录同一套语义：切换顺带把保活结束掉）。
 *
 * # 为什么排除「所有者备注」
 * 备注也是 `task.contextDocs` 里的一条普通文本文档（见 owner-note.ts），而它 **由 AI 自己写**：
 * 模型每次说「记下了」都会调 `set_owner_note`。把它算进签名的话，下一句 chat 消息就会判「文档改过」
 * → 懒重启重建会话（保活刚挂上就被拆掉 + 1~2s 冷启动）。
 * 而备注的生效路径本来就是「非属主送达时 task-runner 现读」，属主这一侧模型自己刚写过，完全不需要为它重建会话。
 *
 * 反过来说：**不能**在 `set_owner_note` 里「就地刷签名」来绕过这件事 —— 签名不携带「是谁改的」，
 * 无条件覆盖会把期间别人并发加的文档一起认成「已知」，那份新文档就永远进不了 prompt（评审 P3）。
 * 排除来源无关的备注，才是既不让备注触发重建、也不吞并发改动的做法。
 *
 * 签名采用定长 SHA-256 摘要（`v2:<hex>`），避免把完整 contextDocs 正文再冗余落盘到 `meta.json`；
 * 同时在比对时向后兼容旧版原始 JSON 字符串签名。
 */
import { createHash } from "node:crypto";

import { OWNER_NOTE_TITLE } from "./owner-note";
import type { TaskContextDoc } from "./types";

const CONTEXT_DOCS_SIG_V2_PREFIX = "v2:";

const hashContextDocsPayload = (rawPayload: string): string =>
  `${CONTEXT_DOCS_SIG_V2_PREFIX}${createHash("sha256").update(rawPayload).digest("hex")}`;

/** 算进签名的那部分文档：排除所有者备注（见文件头） */
export const signedContextDocs = (
  docs: readonly TaskContextDoc[] | undefined | null,
): TaskContextDoc[] =>
  (docs ?? []).filter(
    (d) => !(d.type === "text" && d.title === OWNER_NOTE_TITLE),
  );

/**
 * 会话绑定签名（定长 SHA-256 摘要）：改正文 / 标题 / 类型、增删文档都会变；`createdAt` 无关。
 * 所有者备注被排除（它由 AI 自己写，且生效不靠会话重建）。
 */
export const contextDocsSignature = (
  docs: readonly TaskContextDoc[] | undefined | null,
): string => {
  const list = signedContextDocs(docs);
  if (list.length === 0) return "[]";
  return hashContextDocsPayload(
    JSON.stringify(list.map((d) => [d.id, d.title, d.content, d.type])),
  );
};

/**
 * 标记「该版本文档已按预算裁剪占位投递」（与未投递的 "" 及全量投递的原签名区分开）：
 * - 文档未变且冷恢复时可保留 resume，避免 >100KB 文档任务每次重启都丢掉会话历史；
 * - 一旦文档内容/增删发生变化，签名立刻失配并触发重建/补发。
 */
export const CONTEXT_DOCS_TRUNCATED_PREFIX = "truncated:";

export const formatDeliveredContextDocsSig = (
  rawSig: string,
  fullDelivered: boolean,
): string => (fullDelivered ? rawSig : `${CONTEXT_DOCS_TRUNCATED_PREFIX}${rawSig}`);

export const matchesDeliveredContextDocsSig = (
  persistedSig: string,
  currentSig: string,
): boolean => {
  if (
    persistedSig === currentSig ||
    persistedSig === `${CONTEXT_DOCS_TRUNCATED_PREFIX}${currentSig}`
  ) {
    return true;
  }
  // 向后兼容旧版落盘的原始 JSON 签名（或 truncated:<原始 JSON>）
  const bare = persistedSig.startsWith(CONTEXT_DOCS_TRUNCATED_PREFIX)
    ? persistedSig.slice(CONTEXT_DOCS_TRUNCATED_PREFIX.length)
    : persistedSig;
  if (!bare || bare.startsWith(CONTEXT_DOCS_SIG_V2_PREFIX)) {
    return false;
  }
  return hashContextDocsPayload(bare) === currentSig;
};
