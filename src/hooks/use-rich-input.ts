"use client";

/**
 * useRichInput：RichInput 的状态层（v1.1.x 抽、四处输入共用）
 *
 * chat 输入岛 / task「跟 AI 说」条 / 推进弹窗 / ask 答题卡原本各自写一遍同一套：
 * 草稿 state + sessionStorage 草稿 + useSlashSkills + useImageAttach + usePathAttach +
 * focusRef + 「提交时把 text / images / attachments / skillRefs 拼出来」+「成功后全清」。
 * 本 hook 把这堆收成一处，调用方只剩自己的业务分支。
 *
 * 用法：
 *   const rich = useRichInput({ taskId, draft: { scope: "reply", id: task.id } });
 *   <RichInput {...rich.bind} onSubmit={...} placeholder={...} />
 *   提交：const { text, images, attachments, skillRefs } = rich.payload();
 *   成功后：rich.reset();
 *   切任务不重挂时：rich.restore()（读回正文草稿 + 附件快照）。
 *
 * 持久化规则：有 draft = 常驻输入位，正文进 sessionStorage、图/路径进内存快照，
 * 切页/切任务回来全在；无 draft = 弹窗类，关掉就没、不留任何东西。
 *
 * `@` 引用 / ↑ 历史不在本 hook——它们读 ComposerSessionProvider（调用方注入 task 上下文）。
 */

import { useCallback, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import { useSlashSkills, type SlashSkillsApi } from "@/components/slash-skills";
import type { ComposerFocusHandle } from "@/components/rich-input";
import {
  useImageAttach,
  snapshotImagesToPending,
  type UseImageAttachReturn,
} from "@/hooks/use-image-attach";
import { usePathAttach, type UsePathAttachReturn } from "@/hooks/use-path-attach";
import { usePickAttach, type UsePickAttachReturn } from "@/hooks/use-pick-attach";
import { MAX_PICKS } from "@/lib/pick-blocks";
import { MAX_SKILL_REFS } from "@/lib/protocol-signals";
import {
  buildRichInputPayload,
  type RichInputPayload,
} from "@/lib/rich-input-payload";
import {
  clearAttachmentSnapshot,
  loadAttachmentSnapshot,
  loadDraft,
  loadDraftPicks,
  saveDraft,
  type DraftScope,
} from "@/lib/view-memory";

export type { RichInputPayload };

export interface UseRichInputOptions {
  /**
   * 所属任务：`@` 粘贴长文本转附件要用它落盘。
   * 不传 = 不启用「粘贴超长文本转附件」。
   */
  taskId?: string;
  /**
   * 草稿持久化（sessionStorage、切页不丢）。不传 = 不持久化——
   * 弹窗 / 答题卡这类「关掉就该没了」的输入不该留草稿。
   */
  draft?: { scope: DraftScope; id: string };
  /** 附件 handler 短路（agent 在跑 / 提交中） */
  disabled?: boolean;
  maxImages?: number;
  /**
   * 是否提供路径附件能力（原生 picker + 粘贴长文本转附件）。
   * 后端不接 attachments 的通道（如 ask-reply）传 false。默认 true。
   */
  enablePaths?: boolean;
  /**
   * 是否提供「页面元素」卡片（内置浏览器点选元素的结果：输入框上方一张 chip、不摊进正文，见 lib/pick-blocks）。
   * 只有常驻的对话输入条要（它按 taskId 接浏览器面板的投递）；弹窗 / 答题卡不接。默认 false。
   */
  enablePicks?: boolean;
  /**
   * 是否消费跨页 slash handoff。同一页第二个输入框（推进弹窗 / 答题卡）必须 false——
   * 否则会跟常驻输入条抢同一份 pending、skill 落进用户没看的那个框。
   */
  consumePendingSlash?: boolean;
}

export interface UseRichInputReturn {
  value: string;
  /** 写正文；跟 setState 一样支持 updater（引用追问那种「前置一段」的写法） */
  setValue: (next: string | ((prev: string) => string)) => void;
  /** 有没有可提交的内容（正文 / 图 / 路径任一非空） */
  hasContent: boolean;
  focusRef: React.RefObject<ComposerFocusHandle | null>;
  focus: () => void;
  slash: SlashSkillsApi;
  attach: UseImageAttachReturn;
  pathAttach: UsePathAttachReturn;
  /** 「页面元素」卡片（enablePicks=false 时恒为空、不持久化） */
  pickAttach: UsePickAttachReturn;
  /** 提交时取四件套 */
  payload: () => RichInputPayload;
  /** 提交成功 / 切上下文时清空（草稿、图、路径、slash 菜单态） */
  reset: () => void;
  /**
   * 从持久化恢复（正文草稿 + 附件快照）：切任务不重挂时由调用方 effect 调，
   * 代替「reset 再 setDraft」的两段式（后者会先把空串写回存储、有抹掉目标草稿的窗口）。
   * 无 draft 选项时是空操作。
   */
  restore: () => void;
  /** 直接摊给 <RichInput> / <ConversationComposer> 的输入侧 props */
  bind: {
    value: string;
    onChange: (v: string) => void;
    focusRef: React.RefObject<ComposerFocusHandle | null>;
    slash: SlashSkillsApi;
    attach: UseImageAttachReturn;
    paths?: string[];
    onRemovePath?: (p: string) => void;
    onPickPaths?: (mode: "file" | "folder") => void;
    picking?: false | "file" | "folder";
    onPasteLongText?: (content: string) => Promise<boolean>;
    /** 页面元素卡片原文（仅 enablePicks） */
    picks?: string[];
    onRemovePick?: (block: string) => void;
  };
}

export const useRichInput = (
  options: UseRichInputOptions = {},
): UseRichInputReturn => {
  const {
    taskId,
    draft,
    disabled,
    maxImages,
    enablePaths = true,
    enablePicks = false,
    consumePendingSlash = true,
  } = options;
  const draftScope = draft?.scope;
  const draftId = draft?.id;
  // 附件快照 key：跟正文草稿同 key（scope + task），无 draft = 弹窗类、不持久化
  const persist = useMemo(
    () =>
      draftScope && draftId ? { scope: draftScope, id: draftId } : null,
    [draftScope, draftId],
  );

  // 正文草稿（有 draft 选项时从 sessionStorage 复原）
  const [value, setValueState] = useState(() =>
    draftScope && draftId ? loadDraft(draftScope, draftId) : "",
  );
  // 图附件（粘贴 / 拖拽 / 按钮）；有 persist 时切页/切任务不丢
  const attach = useImageAttach({ disabled, maxImages, persist });
  // 文件 / 目录路径附件（原生 picker + 粘贴长文本落盘）；同上
  const pathAttach = usePathAttach({ persist });
  // 页面元素卡片（浏览器点选的结果）；没开 enablePicks 就不持久化、恒为空
  const pickAttach = usePickAttach({ persist: enablePicks ? persist : null });
  // 编辑器聚焦句柄（自动聚焦 / slash 补全后回落光标）
  const focusRef = useRef<ComposerFocusHandle | null>(null);
  // value 的同步镜像：updater 形式要读「最新值」、又不能把 saveDraft 副作用塞进 setState updater
  //（StrictMode 双调 updater 必须纯、同 use-path-attach 的 pathsRef 套路）
  const valueRef = useRef(value);
  valueRef.current = value;

  // 写值 + 顺带存草稿（单一入口、调用方不用每处都记得 saveDraft）
  const setValue = useCallback(
    (next: string | ((prev: string) => string)) => {
      const resolved =
        typeof next === "function" ? next(valueRef.current) : next;
      valueRef.current = resolved;
      setValueState(resolved);
      if (draftScope && draftId) saveDraft(draftScope, draftId, resolved);
    },
    [draftScope, draftId],
  );

  const focus = useCallback(() => focusRef.current?.focus(), []);

  // `/` 唤起 skill：选中后补全成内联 `/name ` token（Lexical 直插；fallback 走 applyDraft）
  const slash = useSlashSkills({
    draft: value,
    consumePending: consumePendingSlash,
    applyDraft: (next, cursor) => {
      if (cursor != null) focusRef.current?.prepareCursor(cursor);
      setValue(next);
      requestAnimationFrame(() => focusRef.current?.focus());
    },
  });

  const hasContent =
    value.trim().length > 0 ||
    attach.images.length > 0 ||
    (enablePaths && pathAttach.paths.length > 0) ||
    (enablePicks && pickAttach.picks.length > 0);

  const payload = useCallback((): RichInputPayload => {
    // 组装规则（空值语义 / trim / skill 截断 / 页面元素卡片拼在正文前）在 lib 里单测；这里只负责取当前值 + 提示
    const { payload: built, skillOverflow } = buildRichInputPayload({
      value,
      images: attach.toUploadPayload() ?? [],
      paths: enablePaths ? pathAttach.paths : [],
      picks: enablePicks ? pickAttach.picks : [],
      skillRefs: slash.references,
    });
    if (skillOverflow) {
      toast.warning(
        `最多引用 ${MAX_SKILL_REFS} 个 skill、本次只带前 ${MAX_SKILL_REFS} 个`,
      );
    }
    return built;
    // attach / slash / pathAttach 每次 render 都是新对象、整个进 deps 等于不 memo；
    // 这里只跟「真正影响结果的值」（正文 / 图 / 路径 / 页面元素卡片 / skill 引用）重建，
    // 闭包读到的仍是同一次 render 的 hook 对象、值一致
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    value,
    enablePaths,
    enablePicks,
    pathAttach.paths,
    pickAttach.picks,
    attach.images,
    slash.references,
  ]);

  const attachReset = attach.reset;
  const pathReset = pathAttach.reset;
  const pickReset = pickAttach.reset;
  const slashReset = slash.reset;
  const attachReplace = attach.replaceAll;
  const pathReplace = pathAttach.replaceAll;
  const pickReplace = pickAttach.replaceAll;
  const reset = useCallback(() => {
    setValue("");
    attachReset();
    pathReset();
    pickReset();
    slashReset();
    // 发送成功才清快照：切任务/切页走 restore()、快照要留着回来用
    if (persist) clearAttachmentSnapshot(persist.scope, persist.id);
  }, [setValue, attachReset, pathReset, pickReset, slashReset, persist]);

  // 从持久化恢复全文（正文 + 图 + 路径）：切任务不重挂、mount 初值读不到新任务时调。
  // 跟 reset 的区别：不清快照、只读出来装回去；正文直接设 state（值本来就来自存储、
  // 不走 setValue，避免多余的写回）。引用稳定、可进调用方 effect 依赖。
  // 0 写恢复：快照已提前读出来，reset/replace 全传 skipPersist、只动 UI state——
  // 不碰 Map、不污染 LRU、不建空条目（空即删是第二道防线）。读必须在清之前，
  // reset 默认会写穿空快照（先读后清的顺序不能反）。
  const restore = useCallback(() => {
    if (!draftScope || !draftId) return;
    const text = loadDraft(draftScope, draftId);
    const snap = loadAttachmentSnapshot(draftScope, draftId);
    // 页面元素卡片同样先读后清（enablePicks 才有；读出来的列表也守上限）
    const picks = enablePicks ? loadDraftPicks(draftScope, draftId).slice(0, MAX_PICKS) : [];
    attachReset({ skipPersist: true });
    pathReset({ skipPersist: true });
    pickReset({ skipPersist: true });
    slashReset();
    valueRef.current = text;
    setValueState(text);
    if (snap) {
      if (snap.images.length > 0) {
        attachReplace(snapshotImagesToPending(snap.images), {
          skipPersist: true,
        });
      }
      if (snap.paths.length > 0) pathReplace([...snap.paths], { skipPersist: true });
    }
    if (picks.length > 0) pickReplace(picks, { skipPersist: true });
  }, [
    draftScope,
    draftId,
    enablePicks,
    attachReset,
    pathReset,
    pickReset,
    slashReset,
    attachReplace,
    pathReplace,
    pickReplace,
  ]);

  const pickPaths = pathAttach.pickPaths;
  const addPastedText = pathAttach.addPastedText;
  const onPickPaths = useCallback(
    (mode: "file" | "folder") => void pickPaths(mode),
    [pickPaths],
  );
  const onPasteLongText = useCallback(
    (content: string) => addPastedText(taskId ?? "", content),
    [addPastedText, taskId],
  );

  const bind = useMemo<UseRichInputReturn["bind"]>(
    () => ({
      value,
      onChange: setValue,
      focusRef,
      slash,
      attach,
      ...(enablePaths
        ? {
            paths: pathAttach.paths,
            onRemovePath: pathAttach.removePath,
            onPickPaths,
            picking: pathAttach.picking,
            // 没 taskId 就没地方落盘、超长文本仍走编辑器默认插入
            ...(taskId ? { onPasteLongText } : {}),
          }
        : {}),
      ...(enablePicks
        ? { picks: pickAttach.picks, onRemovePick: pickAttach.removePick }
        : {}),
    }),
    [
      value,
      setValue,
      slash,
      attach,
      enablePaths,
      enablePicks,
      pathAttach.paths,
      pathAttach.removePath,
      pathAttach.picking,
      pickAttach.picks,
      pickAttach.removePick,
      onPickPaths,
      onPasteLongText,
      taskId,
    ],
  );

  return {
    value,
    setValue,
    hasContent,
    focusRef,
    focus,
    slash,
    attach,
    pathAttach,
    pickAttach,
    payload,
    reset,
    restore,
    bind,
  };
};
