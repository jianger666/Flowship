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

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import { useSlashSkills, type SlashSkillsApi } from "@/components/slash-skills";
import type { ComposerFocusHandle } from "@/components/rich-input";
import {
  useImageAttach,
  snapshotImagesToPending,
  type UseImageAttachReturn,
} from "@/hooks/use-image-attach";
import {
  MAX_PATHS,
  usePathAttach,
  type UsePathAttachReturn,
} from "@/hooks/use-path-attach";
import { usePickAttach, type UsePickAttachReturn } from "@/hooks/use-pick-attach";
import { MAX_PICKS } from "@/lib/pick-blocks";
import { getDroppedFilePath } from "@/lib/native-picker";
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

/** 提交时刻冻结的附件批次句柄：隔离等待异步附件期间新贴入的下一批图片与长文本（#6） */
export interface RichInputSubmitBatch {
  imageBatchId: number;
  pathBatchId: number;
}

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
  /** 是否有仍在异步读取/上传中的附件（图片 FileReader 或长文本转附件） */
  pendingAttachments: boolean;
  /** 同步冻结当前附件提交批次，后续新粘贴的图片/长文本自动归入下一批次（#6） */
  beginSubmitBatch: () => RichInputSubmitBatch;
  /** 同步检查是否存在在途附件任务（可按 batch 只看本次提交批次） */
  hasPendingAttachments: (batch?: RichInputSubmitBatch) => boolean;
  /** 等待调用时刻已在途的异步附件就绪（可按 batch 只等本次提交批次）；若存在图片或长文本附件失败返回 false */
  waitForPendingAttachments: (batch?: RichInputSubmitBatch) => Promise<boolean>;
  /** 发送前校验待发送批次的去重图片/路径数是否超出单次上限，防止跨批次重试时静默截断并丢弃未发附件（#6） */
  validateAttachmentLimits: (
    batch?: RichInputSubmitBatch,
  ) => { ok: true } | { ok: false; message: string };
  /** 提交时取四件套（支持传入提交时刻冻结的文本/页面元素/skill/附件批次快照，避免等附件期间新输入被并入） */
  payload: (overrides?: {
    value?: string;
    picks?: string[];
    skillRefs?: Array<{ name: string; absPath: string }>;
    batch?: RichInputSubmitBatch;
  }) => RichInputPayload;
  /** 提交成功 / 切上下文时清空（传 batch 或 consumed 集合时仅清已发送项，保留下一批或未发出的超限附件） */
  reset: (opts?: {
    batch?: RichInputSubmitBatch;
    consumedImageData?: ReadonlySet<string>;
    consumedPaths?: ReadonlySet<string>;
  }) => void;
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
  // 文件 / 目录路径附件（原生 picker + 拖拽文件 + 粘贴长文本落盘）；有 persist 时切页/切任务不丢
  const pathAttach = usePathAttach({ persist });
  // 拖拽上传竞态守卫：组件卸载或切换任务后，丢弃仍在途的网页端上传结果，避免旧任务附件串入新任务
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const activeTaskIdRef = useRef(taskId);
  activeTaskIdRef.current = taskId;

  // 拖拽非图片文件：桌面端直接取真实本地路径挂入 pathAttach；纯网页端回退上传到任务 uploads 目录
  const handleDropNonImageFiles = useCallback(
    (files: File[]) => {
      if (!enablePaths || disabled || files.length === 0) return;
      const fallbackUpload: File[] = [];
      for (const file of files) {
        const absPath = getDroppedFilePath(file);
        if (absPath) {
          pathAttach.addAbsPath(absPath);
        } else {
          fallbackUpload.push(file);
        }
      }
      if (fallbackUpload.length === 0) return;
      if (!taskId) {
        toast.info(
          `已跳过 ${fallbackUpload.length} 个非图片文件（无法读取本地路径，请使用「附文件」按钮）`,
        );
        return;
      }

      const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
      const currentCount =
        typeof pathAttach.getLatestPaths === "function"
          ? pathAttach.getLatestPaths().length
          : pathAttach.paths.length;
      const remainingSlots = Math.max(0, MAX_PATHS - currentCount);
      if (remainingSlots === 0) {
        toast.warning(`最多附加 ${MAX_PATHS} 个文件/目录`);
        return;
      }

      const eligible: File[] = [];
      const oversizedNames: string[] = [];
      let overflowCount = 0;
      for (const file of fallbackUpload) {
        if (file.size > MAX_UPLOAD_BYTES) {
          oversizedNames.push(file.name || "文件");
          continue;
        }
        if (eligible.length >= remainingSlots) {
          overflowCount += 1;
          continue;
        }
        eligible.push(file);
      }
      if (oversizedNames.length > 0) {
        toast.warning(
          `单文件上限 20 MB，已跳过：${oversizedNames.slice(0, 3).join("、")}${oversizedNames.length > 3 ? ` 等 ${oversizedNames.length} 个` : ""}`,
        );
      }
      if (overflowCount > 0) {
        toast.warning(`最多附加 ${MAX_PATHS} 个文件/目录，已跳过超出上限的 ${overflowCount} 个文件`);
      }
      if (eligible.length === 0) return;

      const targetTaskId = taskId;
      void (async () => {
        for (const file of eligible) {
          if (!mountedRef.current || activeTaskIdRef.current !== targetTaskId) return;
          try {
            const form = new FormData();
            form.append("file", file, file.name || "attachment");
            const res = await fetch(
              `/api/tasks/${encodeURIComponent(targetTaskId)}/upload-file`,
              { method: "POST", body: form },
            );
            const data = (await res.json().catch(() => ({}))) as {
              absPath?: string;
              error?: string;
            };
            if (!mountedRef.current || activeTaskIdRef.current !== targetTaskId) return;
            if (!res.ok || !data.absPath) {
              throw new Error(data.error || `HTTP ${res.status}`);
            }
            pathAttach.addAbsPath(data.absPath);
          } catch (err) {
            if (!mountedRef.current || activeTaskIdRef.current !== targetTaskId) return;
            const label = file.name || "文件";
            toast.error(
              `附加「${label}」失败：${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      })();
    },
    [disabled, enablePaths, pathAttach, taskId],
  );
  // 图附件（粘贴 / 拖拽 / 按钮）；有 persist 时切页/切任务不丢
  const attach = useImageAttach({
    disabled,
    maxImages,
    persist,
    onDropNonImageFiles: enablePaths ? handleDropNonImageFiles : undefined,
  });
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

  const pendingAttachments =
    attach.pendingCount > 0 || (enablePaths && pathAttach.pendingCount > 0);

  const beginSubmitBatch = useCallback((): RichInputSubmitBatch => {
    const imageBatchId =
      typeof attach.beginSubmitBatch === "function"
        ? attach.beginSubmitBatch()
        : 0;
    const pathBatchId =
      enablePaths && typeof pathAttach.beginSubmitBatch === "function"
        ? pathAttach.beginSubmitBatch()
        : 0;
    return { imageBatchId, pathBatchId };
  }, [attach, enablePaths, pathAttach]);

  const hasPendingAttachments = useCallback(
    (batch?: RichInputSubmitBatch): boolean => {
      const imgPending =
        typeof attach.hasPending === "function"
          ? attach.hasPending(batch?.imageBatchId)
          : attach.pendingCount > 0;
      const pathPending =
        enablePaths &&
        (typeof pathAttach.hasPending === "function"
          ? pathAttach.hasPending(batch?.pathBatchId)
          : pathAttach.pendingCount > 0);
      return imgPending || pathPending;
    },
    [attach, enablePaths, pathAttach],
  );

  const hasContent =
    value.trim().length > 0 ||
    attach.images.length > 0 ||
    (enablePaths && pathAttach.paths.length > 0) ||
    (enablePicks && pickAttach.picks.length > 0) ||
    pendingAttachments;

  const waitForPendingAttachments = useCallback(
    async (batch?: RichInputSubmitBatch): Promise<boolean> => {
      const [imagesOk, pathsOk] = await Promise.all([
        typeof attach.waitForPending === "function"
          ? attach.waitForPending(batch?.imageBatchId)
          : Promise.resolve(true),
        enablePaths && typeof pathAttach.waitForPending === "function"
          ? pathAttach.waitForPending(batch?.pathBatchId)
          : Promise.resolve(true),
      ]);
      return imagesOk && pathsOk;
    },
    [attach, enablePaths, pathAttach],
  );

  const validateAttachmentLimits = useCallback(
    (
      batch?: RichInputSubmitBatch,
    ): { ok: true } | { ok: false; message: string } => {
      const imgCount =
        typeof attach.getUniqueCount === "function"
          ? attach.getUniqueCount(batch?.imageBatchId)
          : new Set(attach.images.map((img) => img.data)).size;
      if (imgCount > attach.maxImages) {
        return {
          ok: false,
          message: `当前草稿共有 ${imgCount} 张图片，超出单次上限 ${attach.maxImages} 张，请先移除 ${imgCount - attach.maxImages} 张后再发送`,
        };
      }
      if (enablePaths) {
        const pathCount =
          typeof pathAttach.getUniqueCount === "function"
            ? pathAttach.getUniqueCount(batch?.pathBatchId)
            : pathAttach.paths.length;
        if (pathCount > MAX_PATHS) {
          return {
            ok: false,
            message: `当前草稿共有 ${pathCount} 个文件/目录附件，超出单次上限 ${MAX_PATHS} 个，请先移除 ${pathCount - MAX_PATHS} 个后再发送`,
          };
        }
      }
      if (enablePicks && pickAttach.picks.length > MAX_PICKS) {
        return {
          ok: false,
          message: `当前草稿共有 ${pickAttach.picks.length} 个页面元素卡片，超出单次上限 ${MAX_PICKS} 个，请先移除 ${pickAttach.picks.length - MAX_PICKS} 个后再发送`,
        };
      }
      return { ok: true };
    },
    [attach, enablePaths, enablePicks, pathAttach, pickAttach.picks.length],
  );

  const payload = useCallback(
    (overrides?: {
      value?: string;
      picks?: string[];
      skillRefs?: Array<{ name: string; absPath: string }>;
      batch?: RichInputSubmitBatch;
    }): RichInputPayload => {
      // 组装规则（空值语义 / trim / skill 截断 / 页面元素卡片拼在正文前）在 lib 里单测；这里只负责取当前值 + 提示
      const { payload: built, skillOverflow } = buildRichInputPayload({
        value: overrides?.value ?? valueRef.current,
        images: attach.toUploadPayload(overrides?.batch?.imageBatchId) ?? [],
        paths: enablePaths
          ? typeof pathAttach.getLatestPaths === "function"
            ? pathAttach.getLatestPaths(overrides?.batch?.pathBatchId)
            : pathAttach.paths
          : [],
        ...(overrides?.picks !== undefined
          ? { picks: enablePicks ? overrides.picks : [] }
          : { picks: enablePicks ? pickAttach.picks : [] }),
        skillRefs: overrides?.skillRefs ?? slash.references,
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
  const reset = useCallback(
    (opts?: {
      batch?: RichInputSubmitBatch;
      consumedImageData?: ReadonlySet<string>;
      consumedPaths?: ReadonlySet<string>;
    }) => {
      setValue("");
      if (opts?.batch || opts?.consumedImageData || opts?.consumedPaths) {
        attachReset({
          ...(opts.batch ? { maxBatchId: opts.batch.imageBatchId } : {}),
          ...(opts.consumedImageData
            ? { consumedData: opts.consumedImageData }
            : {}),
        });
        pathReset({
          ...(opts.batch ? { maxBatchId: opts.batch.pathBatchId } : {}),
          ...(opts.consumedPaths ? { consumedPaths: opts.consumedPaths } : {}),
        });
      } else {
        attachReset();
        pathReset();
      }
      pickReset();
      slashReset();
      // 全量 reset 才清整份快照；按 batch 或已发集合清理时 attachReset/pathReset 已保留并写穿未发附件（#6）
      if (
        persist &&
        !opts?.batch &&
        !opts?.consumedImageData &&
        !opts?.consumedPaths
      ) {
        clearAttachmentSnapshot(persist.scope, persist.id);
      }
    },
    [setValue, attachReset, pathReset, pickReset, slashReset, persist],
  );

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
    // 页面元素卡片同样先读后清（enablePicks 才有；保留全部已恢复卡片，超限由提交前校验提示，#6）
    const picks = enablePicks ? loadDraftPicks(draftScope, draftId) : [];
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
    pendingAttachments,
    beginSubmitBatch,
    hasPendingAttachments,
    waitForPendingAttachments,
    validateAttachmentLimits,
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
