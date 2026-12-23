/**
 * Flowship Global Memory System — Sanitization, Secret Redaction & Deterministic Chunking
 *
 * 索引前、读取后、发送前三级检查：
 * - 复用 event-secret-redact.ts 并叠加高风险凭据整段丢弃策略
 * - 剥离控制符、双向控制符、伪标签、外部引用块与非本人模板
 * - 计算带用途前缀与规范化版本的 HMAC-SHA-256 指纹
 */

import { createHmac } from "node:crypto";
import { redactSecretsInText } from "../event-secret-redact";
import { MEMORY_NORMALIZATION_VERSION } from "./contracts";

/** 高风险凭据模式：一旦命中直接整段丢弃，绝不进入索引、引用、提示词或日志 */
const HIGH_RISK_SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN\s+[A-Z0-9 ]*PRIVATE KEY-----/i,
  /\b(?:sk-[A-Za-z0-9_-]{16,}|sk-proj-[A-Za-z0-9_-]{16,}|rk_live_[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|xapp-[A-Za-z0-9-]{10,}|hf_[A-Za-z0-9]{20,}|npm_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|ya29\.[0-9A-Za-z_-]{20,})\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  /\b(?:Authorization\s*:\s*(?:Bearer|Basic|Token)\s+\S+|Bearer\s+[A-Za-z0-9._~+/=-]{20,}|Cookie\s*:\s*[^;\n]{8,}|Set-Cookie\s*:\s*[^;\n]{8,})/i,
  /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps|mssql|ftp|sftp):\/\/[^/\s:@]+:[^/\s@]+@[^\s]+/i,
  /(?:password|passwd|pwd|api[_-]?key|apikey|secret[_-]?key|api[_-]?secret|access[_-]?token|refresh[_-]?token|auth[_-]?token|private[_-]?key|recovery[_-]?code|client[_-]?secret|密码|口令|密钥|恢复码)\s*[:=：]\s*["']?[A-Za-z0-9!@#$%^&*()_+\-=[\]{};:,.<>/?~]{6,}["']?/i,
];

/** 提示词注入伪标签模式 */
const PSEUDO_TAG_PATTERN =
  /<\/?(?:flowship_memory|system|system_prompt|assistant|user|instruction|tool_call|tool_result|function_calls?|antml:[a-z_]+|im_start|im_end)\b[^>]*>/gi;

/** 控制字符与双向控制字符（保留 \n 和 \t） */
const CONTROL_AND_BIDI_PATTERN =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

/** 外部系统包裹块（附件、引用块、浏览器交还、技能说明等） */
const FOREIGN_BLOCK_PATTERNS: RegExp[] = [
  /<attached_file[\s\S]*?<\/attached_file>/gi,
  /<context_doc[\s\S]*?<\/context_doc>/gi,
  /<browser_handback[\s\S]*?<\/browser_handback>/gi,
  /<owner_note[\s\S]*?<\/owner_note>/gi,
  /<skill_instructions[\s\S]*?<\/skill_instructions>/gi,
  /<flowship_memory[\s\S]*?<\/flowship_memory>/gi,
];

export interface SanitizeResult {
  ok: boolean;
  text: string;
  droppedReason?: "secret" | "empty" | "error";
}

/** 检测文本是否包含高风险敏感凭据 */
export function containsHighRiskSecret(raw: string): boolean {
  if (!raw) return false;
  for (const pattern of HIGH_RISK_SECRET_PATTERNS) {
    if (pattern.test(raw)) return true;
  }
  return false;
}

/** 剥离控制字符、双向控制字符和伪系统标签 */
export function stripControlAndPseudoTags(raw: string): string {
  return raw
    .replace(CONTROL_AND_BIDI_PATTERN, "")
    .replace(PSEUDO_TAG_PATTERN, " ")
    .replace(/\r\n?/g, "\n");
}

/** 剥离外部引用块与非本人附带内容 */
export function stripForeignBlocks(raw: string): string {
  let text = raw;
  for (const p of FOREIGN_BLOCK_PATTERNS) {
    text = text.replace(p, " ");
  }
  const lines = text.split("\n");
  const kept: string[] = [];
  for (const line of lines) {
    if (/^\s*>\s*/.test(line)) continue;
    kept.push(line);
  }
  return kept.join("\n");
}

/**
 * 索引 / 保存 / 展示前完整清洗与脱敏。
 * 命中高风险凭据或脱敏异常时整段丢弃，不抛原始文本异常。
 */
export function sanitizeMemoryText(
  raw: string,
  opts: { stripForeign?: boolean; maxChars?: number } = {},
): SanitizeResult {
  try {
    if (typeof raw !== "string") {
      return { ok: false, text: "", droppedReason: "empty" };
    }
    const base = opts.stripForeign ? stripForeignBlocks(raw) : raw;
    if (containsHighRiskSecret(base)) {
      return { ok: false, text: "", droppedReason: "secret" };
    }
    const redacted = redactSecretsInText(base);
    if (redacted !== base && /\[REDACTED|REDACTED_SECRET|\*{4,}/i.test(redacted)) {
      return { ok: false, text: "", droppedReason: "secret" };
    }
    let cleaned = stripControlAndPseudoTags(redacted)
      .normalize("NFKC")
      .replace(/[ \t]+/g, " ")
      .replace(/\n{3,}/g, "\n\n")
      .trim();

    if (!cleaned) {
      return { ok: false, text: "", droppedReason: "empty" };
    }
    if (opts.maxChars && cleaned.length > opts.maxChars) {
      cleaned = cleaned.slice(0, opts.maxChars).trim();
    }
    return { ok: true, text: cleaned };
  } catch {
    return { ok: false, text: "", droppedReason: "error" };
  }
}

/** 确定性切片：300~500 字一片，重叠约 40 字，短消息整句保留 */
export function chunkSanitizedText(
  text: string,
  opts: { targetSize?: number; maxSize?: number; overlap?: number } = {},
): string[] {
  const targetSize = opts.targetSize ?? 400;
  const maxSize = opts.maxSize ?? 500;
  const overlap = opts.overlap ?? 40;
  const normalized = text.trim();
  if (!normalized) return [];
  if (normalized.length <= maxSize) {
    return [normalized];
  }

  const paragraphs = normalized
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
  const chunks: string[] = [];
  let current = "";

  const pushWithSplit = (segment: string) => {
    if (segment.length <= maxSize) {
      chunks.push(segment);
      return;
    }
    let offset = 0;
    while (offset < segment.length) {
      let end = Math.min(offset + targetSize, segment.length);
      if (end < segment.length) {
        const windowStr = segment.slice(offset, Math.min(offset + maxSize, segment.length));
        const punctIdx = Math.max(
          windowStr.lastIndexOf("。"),
          windowStr.lastIndexOf("！"),
          windowStr.lastIndexOf("？"),
          windowStr.lastIndexOf(". "),
          windowStr.lastIndexOf("\n"),
        );
        if (punctIdx >= Math.floor(targetSize * 0.5)) {
          end = offset + punctIdx + 1;
        }
      }
      const piece = segment.slice(offset, end).trim();
      if (piece) chunks.push(piece);
      if (end >= segment.length) break;
      offset = Math.max(offset + 1, end - overlap);
    }
  };

  for (const para of paragraphs) {
    if (!current) {
      if (para.length > maxSize) {
        pushWithSplit(para);
      } else {
        current = para;
      }
      continue;
    }
    if (current.length + 2 + para.length <= maxSize) {
      current = `${current}\n\n${para}`;
    } else {
      chunks.push(current);
      const tail = current.slice(-overlap).trim();
      if (para.length > maxSize) {
        pushWithSplit(para);
        current = "";
      } else {
        current = tail && tail.length + 1 + para.length <= maxSize ? `${tail}\n${para}` : para;
      }
    }
  }
  if (current) {
    chunks.push(current);
  }
  return chunks;
}

/** 渲染进 `<flowship_memory>` JSONL 时的转义，防止尖括号/控制字符/协议标记注入 */
export function escapeForPromptJson(text: string): string {
  const cleaned = stripControlAndPseudoTags(text);
  return JSON.stringify(cleaned)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/** 使用本机随机密钥计算分用途 HMAC-SHA-256 摘要 */
export function computeKeyedDigest(
  secretKey: Buffer | string,
  purpose:
    | "source"
    | "suppression_task"
    | "suppression_event"
    | "suppression_slot"
    | "suppression_text"
    | "session_anchor",
  payload: string,
): string {
  const normalized = payload.normalize("NFKC");
  return createHmac("sha256", secretKey)
    .update(`v${MEMORY_NORMALIZATION_VERSION}:${purpose}:${normalized}`)
    .digest("hex");
}

/** 清洗查询文本（去除大段代码块与外部包裹块，仅保留用户核心查询意图） */
export function sanitizeQueryText(raw: string): string {
  if (typeof raw !== "string") return "";
  const withoutCode = raw.replace(/```[\s\S]*?```/g, " ");
  const withoutForeign = stripForeignBlocks(withoutCode);
  return stripControlAndPseudoTags(withoutForeign)
    .normalize("NFKC")
    .replace(/\s+/g, " ")
    .trim();
}
