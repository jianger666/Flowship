/**
 * 附件段（`[ATTACHED_IMAGES]` / `[ATTACHED_PATHS]`）的唯一拼装入口。
 *
 * 为什么要单独一个模块：本产品的图片 / 文件是**靠绝对路径 + `read` 工具**交给模型的
 * （SDK 的 `read` 会把图片转 vision），所以「忘了拼这两段」= 模型完全看不到用户贴的图。
 * 而拼装点分散在好几条通道上，其中「保活直送」（`wait(until_message=true)` 拿到的那条正文）
 * 一度是裸文本：chat 直送、队列取件、task 直送三条路径都没带附件段（评审 P2）。
 *
 * 现在统一走这里：`composeChatPrompt`（chat 普通发送 / 立即发送）、保活直送、队列取件共用。
 * task 侧 `buildAgentMessage` 有自己的 `[USER_MESSAGE]` 封装与措辞，不强行合并——
 * 它需要附件段时也可以直接调本函数。
 */
import { SIGNALS } from "@/lib/protocol-signals";

export interface AttachmentBlockInput {
  /** 图片绝对路径（`read` 会转 vision） */
  imagePaths?: readonly string[];
  /** 文件 / 目录绝对路径 */
  attachmentPaths?: readonly string[];
}

/**
 * 拼出附件段（每条前面带一个空行，直接接在正文后面即可）。
 * 两样都没有 → 空串（调用方不用判断）。
 */
export const formatAttachmentsBlock = (m: AttachmentBlockInput): string => {
  const lines: string[] = [];
  if (m.imagePaths && m.imagePaths.length > 0) {
    lines.push(
      "",
      `${SIGNALS.ATTACHED_IMAGES} 用户附了以下图片、请用 \`read\` 工具逐一读取（会转成 vision、你能直接看到图像内容）：`,
      ...m.imagePaths.map((p, i) => `  ${i + 1}. ${p}`),
    );
  }
  if (m.attachmentPaths && m.attachmentPaths.length > 0) {
    lines.push(
      "",
      `${SIGNALS.ATTACHED_PATHS} 用户附了以下文件 / 目录路径、按需用 \`read\` / \`grep\` / \`glob\` 读取：`,
      ...m.attachmentPaths.map((p, i) => `  ${i + 1}. ${p}`),
    );
  }
  return lines.join("\n");
};
