"use client";

/**
 * 「把某条 user_reply 原样再发一遍」的载荷复建（单一来源）
 *
 * 重发 / 重新生成 / 错误卡重试都是同一件事：拿一条历史 user_reply，把它当新消息发到末尾
 * （架构是 append-only 持久会话、做不了 fork 截断）。原文之外还得把当时贴的图和选的路径
 * 附件一起带回来，否则 agent 看到的上下文跟用户以为自己重发的不是同一条。
 *
 * 图片存在 uploads 静态目录、发送接口要 base64——这里负责回读并转码；取不到的图跳过、
 * 由调用方决定是否提示（重发一半图比整条发不出去强）。
 *
 * 重发 / 重新生成 / 原地编辑 / 错误卡重试 / task 与 chat 两种会话形态，现在都经这里复建载荷
 * （调用方是 hooks/use-reply-actions；事件流里原先那份内联实现已迁移删除）。
 */

import { fetchSkills, resolveSkillReferences } from "@/components/slash-skills";
import { pathBasename } from "@/lib/path-utils";
import type { ImagePayload } from "@/lib/task-store";
import type { TaskEvent } from "@/lib/types";

import {
  extractUserReplyAttachments,
  extractUserReplyImages,
} from "./utils";

/** uploads 静态文件 → base64 ImagePayload；取不到（404 / 网络失败）返 null */
const fetchUploadAsPayload = async (
  taskId: string,
  absPath: string,
  mimeType: string,
  filename?: string,
): Promise<ImagePayload | null> => {
  try {
    const name = pathBasename(absPath);
    const res = await fetch(
      `/api/tasks/${encodeURIComponent(taskId)}/uploads/${encodeURIComponent(name)}`,
    );
    if (!res.ok) return null;
    const buf = await res.arrayBuffer();
    const bytes = new Uint8Array(buf);
    let binary = "";
    for (let i = 0; i < bytes.length; i++) {
      binary += String.fromCharCode(bytes[i]!);
    }
    return { data: btoa(binary), mimeType, filename };
  } catch {
    return null;
  }
};

export interface ResendPayload {
  text: string;
  images?: ImagePayload[];
  attachments?: string[];
  skillRefs?: Array<{ name: string; absPath: string }>;
  /** 有图没能回读（调用方可据此提示「部分附图未能重发」） */
  imagesPartial: boolean;
}

/**
 * 把一条 user_reply 当时贴的图回读成上传载荷（取不到的跳过、partial=true）。
 * 重发 / 重试 / 「编辑」打开编辑框时都用它；没贴过图返回空数组、partial=false。
 */
export const loadUserReplyImages = async (
  taskId: string,
  ev: Pick<TaskEvent, "meta">,
): Promise<{ images: ImagePayload[]; partial: boolean }> => {
  const imgs = extractUserReplyImages(ev.meta);
  if (imgs.length === 0) return { images: [], partial: false };
  const payloads = await Promise.all(
    imgs.map((img) =>
      fetchUploadAsPayload(taskId, img.absPath, img.mimeType, img.filename),
    ),
  );
  const ok = payloads.filter((p): p is ImagePayload => p != null);
  return { images: ok, partial: ok.length < imgs.length };
};

export interface BuildResendPayloadOptions {
  /**
   * 调用方指定要带的图（「编辑」时用户在编辑框里增删后的最终这一组，可以是空数组 = 一张都不带）。
   * 不传 = 照原消息的图回读（原样重发语义）。
   */
  images?: ImagePayload[];
}

/**
 * 从一条 user_reply 事件复建重发载荷。
 * skill 引用按原文重新解析（skill 列表可能已变、以当下真实存在的为准）。
 */
export const buildResendPayload = async (
  taskId: string,
  /** 只用 text（可以是编辑后的文本）和 meta（带回原图 / 原附件）；没有来源事件的纯文本重发传 `{ text }` */
  ev: Pick<TaskEvent, "text" | "meta">,
  opts?: BuildResendPayloadOptions,
): Promise<ResendPayload> => {
  const text = ev.text;

  const skills = await fetchSkills();
  const refs = resolveSkillReferences(text, skills);
  const skillRefs =
    refs.length > 0
      ? refs.map((s) => ({ name: s.name, absPath: s.absPath }))
      : undefined;

  let images: ImagePayload[] | undefined;
  let imagesPartial = false;
  if (opts?.images !== undefined) {
    // 调用方已经把图定好了（编辑框里看到什么就带什么）：不再回读原消息的图，也就没有「部分未带上」
    if (opts.images.length > 0) images = opts.images;
  } else {
    const loaded = await loadUserReplyImages(taskId, ev);
    if (loaded.images.length > 0) images = loaded.images;
    imagesPartial = loaded.partial;
  }

  const atts = extractUserReplyAttachments(ev.meta);
  const attachments =
    atts.length > 0 ? atts.map((a) => a.absPath) : undefined;

  return { text, images, attachments, skillRefs, imagesPartial };
};

/** 倒着找最后一条用户消息（重发 / 重试的原文来源） */
export const findLastUserReply = (
  events: readonly TaskEvent[],
): TaskEvent | undefined => {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]!.kind === "user_reply") return events[i]!;
  }
  return undefined;
};
