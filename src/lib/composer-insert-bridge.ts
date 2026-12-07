/**
 * 「把一段文字塞进某个任务的输入框」的跨组件桥（模块级、无 React）。
 *
 * 为什么需要：「引用到对话」的发起方在代码改动面板（Sheet）里，而草稿住在
 * ConversationDock（chat / task 共用的输入区）内部——面板拿不到它的 setState。
 * 输入区挂载时（hooks/use-conversation-composer）按 taskId 注册一个接收函数，面板调 insertIntoComposer 投递即可。
 */

import type { PickAddResult } from "./pick-blocks";

type Handler = (text: string) => void;

const handlers = new Map<string, Handler>();

/**
 * 注册某个任务输入框的接收函数；返回注销函数。
 * 同一任务重复注册以后注册的为准（组件重挂载 / 热更新）；注销只清自己那一份，不误伤后来者。
 */
export const registerComposerInsert = (taskId: string, handler: Handler): (() => void) => {
  handlers.set(taskId, handler);
  return () => {
    if (handlers.get(taskId) === handler) handlers.delete(taskId);
  };
};

/** 投递；返回是否有输入框接收（false = 当前没有可用的输入框，调用方给用户提示） */
export const insertIntoComposer = (taskId: string, text: string): boolean => {
  const handler = handlers.get(taskId);
  if (!handler) return false;
  handler(text);
  return true;
};

// ---------- 页面元素卡片（内置浏览器点选的结果） ----------
//
// 点选结果是一整块文本（见 lib/pick-blocks），不能像「引用到对话」的片段那样接进草稿正文——会把用户想说的话淹掉。
// 它走独立的一条投递：输入区按 taskId 注册接收函数，投进去变成输入框上方的一张卡片。
// 接收函数同步返回结果（加成功 / 重复 / 已满），调用方据此给用户提示。

type PickHandler = (block: string) => PickAddResult;

const pickHandlers = new Map<string, PickHandler>();

/** 注册某个任务输入框的页面元素接收函数；语义同 {@link registerComposerInsert}（重复注册以后者为准、注销只清自己那份） */
export const registerComposerPick = (taskId: string, handler: PickHandler): (() => void) => {
  pickHandlers.set(taskId, handler);
  return () => {
    if (pickHandlers.get(taskId) === handler) pickHandlers.delete(taskId);
  };
};

/**
 * 把一块页面元素原文投成输入框里的卡片。
 * 返回 `null` = 当前没有可用的输入框（调用方给用户提示 / 退回剪贴板）；否则是加卡片的结果。
 */
export const addPickToComposer = (taskId: string, block: string): PickAddResult | null => {
  const handler = pickHandlers.get(taskId);
  if (!handler) return null;
  return handler(block);
};

/**
 * 把片段接在草稿后面：草稿空 = 就是片段本身；否则隔一个空行。
 * 末尾留一个空行，光标落在引用之后、用户可以直接接着写问题。
 */
export const appendToDraft = (draft: string, snippet: string): string => {
  const s = snippet.replace(/\s+$/, "");
  if (!s) return draft;
  const base = draft.replace(/\s+$/, "");
  return base ? `${base}\n\n${s}\n\n` : `${s}\n\n`;
};
