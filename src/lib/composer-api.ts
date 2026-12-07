/**
 * 输入框的「命令式入口」（草稿住在对话输入条里，别处——事件流的行内动作、发送通道——要往里塞东西时走它）。
 *
 * 为什么要有这一层：草稿 state 住在 ConversationDock（输入条）内部——这样敲字只重渲输入条、不拖着整条事件流重渲
 * （原来 chat 的输入岛住在 EventStream 里，每个字都重渲整个事件流）。而「引用追问 / 放回输入框 / 编辑重发失败放回」
 * 这些动作的发起方在事件流的行里、通道里，拿不到输入条的 setState。输入条挂载时把本入口交给容器（apiRef），
 * 容器再把它接进行内动作（hooks/use-reply-actions）。chat / task 同一份实现，不再各写一遍。
 *
 * 纯工厂、不依赖 React：host 是「取此刻最新的输入态」的 getter（调用时才读，不会读到发送那一刻的陈旧闭包）。
 *
 * 页面元素卡片（内置浏览器点选的结果，见 lib/pick-blocks）：放回输入框的文本里若带着页面元素块，
 * 块要认回来变成输入框上方的卡片、而不是原样摊进正文——所以 `restore` / `restoreEdit` 先 splitPickBlocks 再放。
 */

import { prependRestoredToDraft, quoteIntoDraft } from "./chat-stream-display";
import { appendToDraft } from "./composer-insert-bridge";
import { uploadPayloadsToPending, type PendingUploadImage } from "./optimistic-submit";
import { MAX_PICKS, splitPickBlocks, type PickAddResult } from "./pick-blocks";
import { mergeRestoredList } from "./talk-draft-merge";
import type { ImagePayload } from "./task-store";

export interface ComposerApi {
  /** 聚焦输入框 */
  focus: () => void;
  /** 引用追问：把选中的 AI 回复片段写成 blockquote 前置进草稿、聚焦 */
  quote: (text: string) => void;
  /**
   * 放回输入框（「未送达」卡）：前置到现有草稿前、聚焦——不覆盖用户正在写的东西。
   * 文本里的页面元素块认回成输入框上方的卡片（与已有的合并、去重、守上限）。
   */
  restore: (text: string) => void;
  /** 追加片段（代码改动面板「引用到对话」）：接在草稿后面、隔一个空行、聚焦 */
  append: (text: string) => void;
  /**
   * 加一张页面元素卡片（内置浏览器点选的结果）：不进草稿正文；加成功时聚焦输入框（用户接着描述）。
   * 返回结果：已加 / 同一份原文已在 / 已满。
   */
  addPick: (block: string) => PickAddResult;
  /**
   * 编辑重发失败后把原文与图放回：文本前置（页面元素块认回成卡片），图与输入框已有的合并
   * （恢复项在前、按内容去重、守上限）、聚焦
   */
  restoreEdit: (text: string, images: ImagePayload[]) => void;
  /** 草稿还是这段原文才清空（跨挂载认领的在飞发送落定后：用户已经敲了新东西就别清） */
  clearIfDraftEquals: (text: string) => void;
}

/** 输入条把此刻的输入态交出来的形状（getter：调用时才读最新值） */
export interface ComposerApiHost {
  setValue: (updater: (prev: string) => string) => void;
  focus: () => void;
  reset: () => void;
  getValue: () => string;
  getImages: () => readonly PendingUploadImage[];
  replaceImages: (images: PendingUploadImage[]) => void;
  maxImages: number;
  /** 此刻挂着的页面元素卡片原文 */
  getPicks: () => readonly string[];
  /** 整单替换页面元素卡片（调用方负责去重 / 守上限的话传进来的就是规整的；hook 侧 replaceAll 还会再兜一次） */
  replacePicks: (blocks: string[]) => void;
  /** 加一张页面元素卡片 */
  addPick: (block: string) => PickAddResult;
}

/**
 * 把一段要放回输入框的文本放回去：页面元素块拆成卡片（与已有的合并、恢复项在前、去重、守上限），
 * 剩下的正文前置到草稿前（不覆盖用户正在写的）。
 */
const restoreText = (h: ComposerApiHost, text: string): void => {
  const { text: rest, blocks } = splitPickBlocks(text);
  if (blocks.length > 0) {
    h.replacePicks(mergeRestoredList(blocks, h.getPicks(), (b) => b, MAX_PICKS));
    // 整条只有页面元素卡片（没有正文）：不动草稿——prependRestoredToDraft 对空串会在草稿前白插两个换行
    if (rest.length === 0) return;
  }
  h.setValue((prev) => prependRestoredToDraft(prev, rest));
};

export const createComposerApi = (host: () => ComposerApiHost): ComposerApi => ({
  focus: () => host().focus(),
  quote: (text) => {
    const h = host();
    h.setValue((prev) => quoteIntoDraft(prev, text));
    h.focus();
  },
  restore: (text) => {
    const h = host();
    restoreText(h, text);
    h.focus();
  },
  append: (text) => {
    const h = host();
    h.setValue((prev) => appendToDraft(prev, text));
    h.focus();
  },
  addPick: (block) => {
    const h = host();
    const result = h.addPick(block);
    if (result === "added") h.focus();
    return result;
  },
  restoreEdit: (text, images) => {
    const h = host();
    restoreText(h, text);
    if (images.length > 0) {
      h.replaceImages(
        mergeRestoredList(
          uploadPayloadsToPending(images),
          h.getImages(),
          (i) => i.data,
          h.maxImages,
        ),
      );
    }
    h.focus();
  },
  clearIfDraftEquals: (text) => {
    const h = host();
    if (h.getValue() === text) h.reset();
  },
});
