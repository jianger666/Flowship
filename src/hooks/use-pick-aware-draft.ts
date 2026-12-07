"use client";

/**
 * 公共 hook：编辑「已经发出去的消息」时，把页面元素块从文字里拆开。
 *
 * 一条带页面元素的消息，发出去的原文是 `块 + 空行 + 用户那句话`（见 lib/pick-blocks）。
 * 编辑框（气泡原地编辑 / 排队消息编辑）如果把这整段原文装进输入框，用户那句话又被十几行样板淹没——
 * 和输入框、消息气泡一样，这里把块当「卡片」管：输入框里只放用户自己的话，块在上方画成可移除的卡片，
 * 保存 / 发送时再 {@link joinPickBlocks} 拼回去：新格式的消息（块在前、空一行、再是用户的话）拼回来与原文逐字节一致；
 * 旧格式（以前块摊在输入框里发的：块在正文中间 / 末尾、多余空行）**没动过**就原样返回原文（`touched` 为假），
 * 动过（改字 / 删卡片）才规整成「块在前」——否则点开编辑再点保存会被当成「改了」真发一次编辑（评审 r53 P3-1）。
 *
 * 数据流：调用方仍持有一份**原文**（`wire`：可以是 useRowViewState 里的草稿、也可以是普通 state），
 * 本 hook 在它之上多管一份「块 + 文字」的本地拆分：
 *  - 不能每次渲染都从 wire 现拆：splitPickBlocks 会 trim 正文，边打字边 trim 会吃掉刚敲的空格 / 换行（光标会跳）；
 *    用户把块的原文粘进文字里也不该被当成卡片再认一遍（会发两份）；
 *  - 所以只在「外部改了 wire」时重拆：自己写出去的 wire 记为已同步，对不上的才是外部改的
 *    （取消回滚 / 换编辑目标 / 异步取到完整正文），此时在渲染期按新 wire 重拆
 *    （React 推荐的「由 props 推导 state」写法，不闪一帧旧值）；
 *  - 重挂（虚拟列表卸载再挂回）时 wire 已是持久化的原文，初始化那一次拆开就回到原样——两处例外：文字首尾的空白会被 trim 掉
 *    （splitPickBlocks 的行为）；用户自己粘进文字里的完整块（上面说「不当卡片」）这时会被认成卡片、排到最前（评审 r53 P3-3）。
 *    `touched` 也回到「没改过」（评审 r55 小项）：新格式 / 已规整过的 wire 拆开再拼回逐字节一致、不受影响；唯一的差别是带块、且文字末尾带空白时，
 *    重挂后保存会带着这些空白（没改过 = `finalText` 原样返回已同步的那版，不 trim）——无害，接受。
 * 删掉一张卡片后，点 ✕ 的按钮随卡片一起卸载、焦点会掉到 body（Esc 会冒泡关掉外层面板、要再点一下才能接着打字）：
 * 调用方把 {@link PickAwareDraft.textareaRef} 挂在 textarea 上，hook 在删卡片后把焦点还给它（评审 r53 P3-4）。
 *
 * 没有块（绝大多数消息）时是纯透传：文字 === wire，写出去的 wire === 文字，行为与直接用 wire 当 textarea 的值完全一致。
 */

import { useRef, useState, type RefObject } from "react";

import { joinPickBlocks, splitPickBlocks } from "@/lib/pick-blocks";

export interface PickAwareDraft {
  /** textarea 的值：用户自己的话（不含页面元素块）；输入过程中原样保留，不 trim */
  words: string;
  onWordsChange: (next: string) => void;
  /** 挂着的页面元素原文（按出现顺序）；画成输入框上方的卡片 */
  blocks: string[];
  /** 按原文移除一张卡片（点选时就去重了；旧数据里真有同一份原文出现两次的，一次只移除一张——画了两张卡，✕ 就只少一张） */
  removeBlock: (block: string) => void;
  /** 挂在 textarea 上：删卡片后焦点还给它（不挂也行，只是没有这一步） */
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  /**
   * 保存 / 发送用的最终文本：块在前、文字（trim 后）在后，之间空一行——与输入框发送同一拼法。
   * 带块的消息**没动过**时原样返回原文（旧格式也逐字节不变，调用方的「没改就退出」才成立）。
   */
  finalText: string;
  /** 有没有可发的内容：文字非空，或还挂着卡片（只发卡片也合法） */
  hasContent: boolean;
}

interface Split {
  /** 已同步到的那一版 wire：自己写出去的、外部给的都记在这 */
  synced: string;
  words: string;
  blocks: string[];
  /** 自这一版 wire 同步进来之后，用户有没有改过（改字 / 删卡片）；外部给的新 wire 一律从「没改过」开始 */
  touched: boolean;
}

const splitWire = (wire: string): Split => {
  const parts = splitPickBlocks(wire);
  return { synced: wire, words: parts.text, blocks: parts.blocks, touched: false };
};

export const usePickAwareDraft = (
  wire: string,
  setWire: (next: string) => void,
): PickAwareDraft => {
  const [state, setState] = useState<Split>(() => splitWire(wire));
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  let cur = state;
  if (state.synced !== wire) {
    cur = splitWire(wire);
    setState(cur);
  }

  const commit = (blocks: string[], words: string): void => {
    const next = joinPickBlocks(blocks, words);
    setState({ synced: next, words, blocks, touched: true });
    setWire(next);
  };

  const trimmed = cur.words.trim();
  return {
    words: cur.words,
    onWordsChange: (next) => commit(cur.blocks, next),
    blocks: cur.blocks,
    removeBlock: (block) => {
      const at = cur.blocks.indexOf(block);
      if (at < 0) return;
      commit(
        cur.blocks.filter((_, i) => i !== at),
        cur.words,
      );
      textareaRef.current?.focus();
    },
    textareaRef,
    finalText: !cur.touched && cur.blocks.length > 0 ? cur.synced : joinPickBlocks(cur.blocks, trimmed),
    hasContent: cur.blocks.length > 0 || trimmed.length > 0,
  };
};
