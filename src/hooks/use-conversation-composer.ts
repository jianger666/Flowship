"use client";

/**
 * useConversationComposer：对话输入条（ConversationDock）的控制层——chat / task 同一份。
 *
 * 之前这套逻辑有两份：chat 的输入岛在 EventStream 里（submitVia + sendingLatch + 失败合并恢复 + 自动聚焦），
 * task 的「跟 AI 说」条在 TaskTalkComposer 里（handleSubmit + submitLatchRef + 失败合并恢复 + 发送后补焦 + Cmd/Ctrl+J）。
 * 两份各改各的，漂过：chat 没有 Cmd/Ctrl+J、没有「发送后补焦」，task 的停止键不覆盖提交窗口。
 * 现在收成这一个 hook：
 *   快照 → 秒清 → 同步闩防双发 → 通道发送 → 失败与「发送期间新敲的」合并放回 → 发送后补焦
 * 都在这里，两种会话形态只经 {@link ConversationChannel} 注入「怎么把话交给服务端」。
 *
 * 草稿 state 住在这里（= 住在 ConversationDock 内部）：敲字只重渲输入条，不拖着整条事件流重渲。
 * 事件流里的行内动作（引用 / 放回输入框 / 编辑失败放回）经 apiRef 暴露的 {@link ComposerApi} 触达输入框。
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type RefObject,
} from "react";
import { toast } from "sonner";

import type { ConversationComposerProps } from "@/components/conversation-composer";
import { useOptionalDialog } from "@/hooks/use-dialog";
import { MAX_PATHS } from "@/hooks/use-path-attach";
import { useRichInput, type UseRichInputReturn } from "@/hooks/use-rich-input";
import { useSubmitShortcut } from "@/hooks/use-settings";
import { useShellPlatform } from "@/hooks/use-shell-platform";
import { hasAskCardDraft } from "@/lib/ask-draft";
import { findPendingAskEvent } from "@/lib/ask-pending";
import { pendingAskIdOf } from "@/lib/ask-reveal";
import { createSubmitLatch, startLatchedSubmit } from "@/lib/composer-actions";
import { createComposerApi, type ComposerApi } from "@/lib/composer-api";
import { registerComposerInsert, registerComposerPick } from "@/lib/composer-insert-bridge";
import {
  shouldAutoFocusComposer,
  shouldRefocusComposerAfterSend,
} from "@/lib/composer-refocus";
import type { ConversationKind } from "@/lib/conversation-capabilities";
import type { ConversationChannel } from "@/lib/conversation-channel";
import {
  COMPOSER_COPY,
  COMPOSER_DRAFT_SCOPE,
  composerPlaceholder,
  deriveComposerView,
  isConversationHalted,
  type ComposerView,
} from "@/lib/conversation-composer";
import { isImeComposing } from "@/lib/ime";
import { getModShortcutLabel, isInsideSheet, isModCombo } from "@/lib/keyboard-shortcuts";
import { runOptimisticSubmit } from "@/lib/optimistic-submit";
import {
  registerActiveDraftHost,
  restoreComposerDraftForTarget,
  restoreDraftMerged,
} from "@/lib/talk-draft-merge";
import type { Task } from "@/lib/types";

export interface UseConversationComposerOptions {
  kind: ConversationKind;
  task: Task;
  channel: ConversationChannel;
  /** 属主主 run 在跑（live.mainRunActive） */
  isRunning: boolean;
  /** 此刻还在后台跑的子代理个数（task 没有生产者，恒 0） */
  backgroundSubagentCount: number;
  /**
   * 「答完保持连接」正挂着等用户说话（调用方用 isKeepAliveWaitPending(events) 算）。
   * 这时 run 还活着、但没在干活：发送键 / placeholder 按「可直接续聊」画，不当成运行中。
   */
  keepAliveIdle?: boolean;
  /** 进入「可输入」时自动聚焦（chat 是主交互所以开；task 的输入条是次要入口，不抢焦点） */
  autoFocus: boolean;
  /** 输入条根节点：发送后补焦判「焦点还在输入条内」要用 */
  rootRef: RefObject<HTMLElement | null>;
  /** 容器接住 ComposerApi 的槽（行内动作用）；挂载时填、卸载时清 */
  apiRef?: MutableRefObject<ComposerApi | null>;
  /**
   * 输入条此刻画出来了吗（缺省 true）。false = 只读终态（task 已合入 / 已放弃）：hook 仍挂着以保住草稿，
   * 但没有可交互的输入框，就**不接外部投递**（「引用到对话」要得到「找不到输入框」的真实回答，不能假成功、
   * 把字落进看不见的草稿）、也不抢 Cmd/Ctrl+J。
   */
  visible?: boolean;
}

export interface UseConversationComposerReturn {
  /** 直接摊给 <ConversationComposer> 的 props（不含 leading / topRow / queue / className，这些是各会话形态的插槽） */
  composerProps: Pick<
    ConversationComposerProps,
    | "editorKey"
    | "value"
    | "onChange"
    | "focusRef"
    | "slash"
    | "attach"
    | "paths"
    | "onRemovePath"
    | "onPickPaths"
    | "picking"
    | "picks"
    | "onRemovePick"
    | "onPasteLongText"
    | "onSubmit"
    | "placeholder"
    | "ariaLabel"
    | "submitting"
    | "running"
    | "stopOnly"
    | "stopLabel"
    | "onStop"
    | "stopping"
    | "allowQueueWhileRunning"
  >;
  /** 输入条这一刻的运行态外观（容器 / 插槽需要时读） */
  view: ComposerView;
  /** 有待答提问（回车 = 隐式跳过那张卡） */
  awaitingAsk: boolean;
  /** 底层 rich input（插槽需要读正文 / 聚焦时用；一般不用） */
  rich: UseRichInputReturn;
  api: ComposerApi;
}

export const useConversationComposer = (
  options: UseConversationComposerOptions,
): UseConversationComposerReturn => {
  const {
    kind,
    task,
    channel,
    isRunning,
    backgroundSubagentCount,
    keepAliveIdle = false,
    autoFocus,
    rootRef,
    apiRef,
    visible = true,
  } = options;
  const taskId = task.id;
  const draftScope = COMPOSER_DRAFT_SCOPE[kind];
  const dialog = useOptionalDialog();
  const dialogRef = useRef(dialog);
  dialogRef.current = dialog;

  // 输入态整套（草稿 + skill + 图 + 路径附件 + 页面元素卡片 + 聚焦句柄）走公共 hook；
  // 不传 disabled：发送飞行中编辑器 / 附件动作都保持可用（V5-01），只有发送键被 submitting 锁。
  // enablePicks：内置浏览器点选的元素在这里是输入框上方的卡片、不摊进正文（见 lib/pick-blocks）
  const rich = useRichInput({
    taskId,
    draft: { scope: draftScope, id: taskId },
    enablePicks: true,
  });
  // 一律走 ref 读「此刻」的值：失败恢复发生在 POST 返回之后，闭包里的是发送那一刻（已秒清）的陈旧值——
  // 合并要读最新的（R5-01：飞行中又贴的图 / 拖的文件不能被快照覆盖）
  const richRef = useRef(rich);
  richRef.current = rich;
  const channelRef = useRef(channel);
  channelRef.current = channel;
  const taskIdRef = useRef(taskId);
  taskIdRef.current = taskId;
  const draftScopeRef = useRef(draftScope);
  draftScopeRef.current = draftScope;
  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);
  const pathsRef = useRef(rich.pathAttach.paths);
  pathsRef.current = rich.pathAttach.paths;
  const imagesRef = useRef(rich.attach.images);
  imagesRef.current = rich.attach.images;
  const picksRef = useRef(rich.pickAttach.picks);
  picksRef.current = rich.pickAttach.picks;

  // 命令式入口：只创建一次，内部读 ref 拿最新输入态
  const [api] = useState<ComposerApi>(() =>
    createComposerApi(() => ({
      setValue: (updater) => richRef.current.setValue(updater),
      focus: () => richRef.current.focus(),
      reset: () => richRef.current.reset(),
      getValue: () => richRef.current.value,
      getImages: () => imagesRef.current,
      replaceImages: (imgs) => richRef.current.attach.replaceAll(imgs),
      maxImages: richRef.current.attach.maxImages,
      getPicks: () => picksRef.current,
      replacePicks: (blocks) => richRef.current.pickAttach.replaceAll(blocks),
      addPick: (block) => richRef.current.pickAttach.addPick(block),
    })),
  );
  useEffect(() => {
    if (!apiRef) return;
    apiRef.current = api;
    return () => {
      if (apiRef.current === api) apiRef.current = null;
    };
  }, [apiRef, api]);

  // 注册当前活跃的输入条实例，供跨卸载/重挂后的失败恢复路由到最新实例而非旧实例陈旧 ref（#6）
  useEffect(() => {
    return registerActiveDraftHost(draftScope, taskId, (p) => {
      restoreDraftMerged(p, {
        setValue: (updater) => richRef.current.setValue(updater),
        currentPaths: () => pathsRef.current,
        currentImages: () => imagesRef.current,
        replacePaths: (paths) => richRef.current.pathAttach.replaceAll(paths),
        replaceImages: (imgs) => richRef.current.attach.replaceAll(imgs),
        maxPaths: MAX_PATHS,
        maxImages: richRef.current.attach.maxImages,
        // 页面元素卡片发送时被拼进了 snap.text：恢复时认回成卡片（与飞行中新点的合并）
        currentPicks: () => picksRef.current,
        replacePicks: (blocks) => richRef.current.pickAttach.replaceAll(blocks),
      });
    });
  }, [draftScope, taskId]);

  // 「引用到对话」（代码改动面板）等跨组件投递：按 taskId 注册接收函数。
  // 输入条没画出来（只读终态）就不注册——投递方靠返回 false 给用户「找不到输入框」的提示
  useEffect(() => {
    if (!visible) return;
    return registerComposerInsert(taskId, (text) => api.append(text));
  }, [taskId, api, visible]);

  // 内置浏览器「点选元素」的投递：结果变成输入框上方的一张卡片、不进草稿正文（见 lib/pick-blocks）。
  // 同样只在输入条画出来时注册——只读终态要让投递方得到「找不到输入框」的真实回答
  useEffect(() => {
    if (!visible) return;
    return registerComposerPick(taskId, (block) => api.addPick(block));
  }, [taskId, api, visible]);

  // 切任务不重挂时把新任务的草稿 / 附件快照装回来
  const restoreDraft = rich.restore;
  useEffect(() => {
    restoreDraft();
  }, [taskId, restoreDraft]);

  // Cmd/Ctrl+J：任意位置聚焦输入条（chat / task 同一个键）；没有输入条（只读终态）就不拦这个键
  const focusInput = rich.focus;
  useEffect(() => {
    if (!visible) return;
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.defaultPrevented || isImeComposing(e)) return;
      if (!isModCombo(e, "j")) return;
      e.preventDefault();
      focusInput();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [focusInput, visible]);

  // 自动聚焦：进入「可输入」（挂载、或提交落地后）时把焦点放进输入框
  // —— 但焦点在抽屉里（正看子代理详情）或页面有非空选区（正选着上一条回复要复制）时不抢
  const canType = !channel.submitting;
  useEffect(() => {
    if (!autoFocus || !canType || !visible) return;
    const timer = setTimeout(() => {
      if (
        !shouldAutoFocusComposer({
          activeInsideSheet: isInsideSheet(document.activeElement),
          selection: window.getSelection(),
        })
      ) {
        return;
      }
      richRef.current.focus();
    }, 0);
    return () => clearTimeout(timer);
  }, [autoFocus, canType, visible]);

  // 发送后补焦：点发送键提交时焦点在按钮上，按钮 disabled 的瞬间浏览器会把焦点掉到 body——补回来
  const refocusAfterSend = useCallback(
    (sendTaskId: string): void => {
      if (!isMountedRef.current) return;
      const active = document.activeElement;
      const activeIsEditor =
        active instanceof HTMLElement && active.isContentEditable;
      if (
        shouldRefocusComposerAfterSend({
          sameTask: taskIdRef.current === sendTaskId,
          active,
          body: document.body,
          root: rootRef.current,
          activeIsEditor,
        })
      ) {
        richRef.current.focus();
      }
    },
    [rootRef],
  );

  // 同步提交闩：`submitting` 是 React state、晚一帧才更新，同一帧连按两次 Enter 只有它能拦
  const [submitLatch] = useState(createSubmitLatch);

  const handleSubmit = useCallback((): void => {
    const r = richRef.current;
    const hasContentNow =
      r.hasContent ||
      (typeof r.hasPendingAttachments === "function" &&
        r.hasPendingAttachments());
    if (!hasContentNow || submitLatch.held) return;
    // 通道的同步守门（配置不满足等）：拒绝就原样留着输入、不清不发
    const ch = channelRef.current;
    if (ch.precheck && !ch.precheck()) return;
    startLatchedSubmit({
      latch: submitLatch,
      hasSend: true,
      hasContent: hasContentNow,
      run: async () => {
        const sendTaskId = taskIdRef.current;
        const sendDraftScope = draftScopeRef.current;
        // 06e：答题卡有未提交草稿时，直接发送会跳过整组待答提问，先弹确认避免误丢已选答案
        const activePendingAskId = awaitingAnswerRef.current ? pendingAskIdRef.current : null;
        if (
          activePendingAskId &&
          hasAskCardDraft(sendTaskId, activePendingAskId) &&
          dialogRef.current
        ) {
          const ok = await dialogRef.current.confirm({
            title: "还有未提交的答题草稿，确认直接发送？",
            description:
              "直接发送消息会跳过当前整组待答提问，你在答题卡里已选或已填的内容不会被提交。",
            confirmLabel: "跳过提问并发送",
            cancelLabel: "回去答题",
          });
          if (
            !ok ||
            !isMountedRef.current ||
            taskIdRef.current !== sendTaskId ||
            draftScopeRef.current !== sendDraftScope
          ) {
            return;
          }
        }
        // 同步冻结「按下回车那一刻」的正文 / 页面元素 / skill 引用：
        // 若附件仍在异步读取，等待期间用户继续输入的新文字不应被并进本次发送，而应留在输入框里
        const textAtSubmit = richRef.current.value;
        const picksAtSubmit = [...(richRef.current.pickAttach?.picks ?? picksRef.current)];
        const skillRefsAtSubmit = [...(richRef.current.slash?.references ?? [])];
        const hasWaitFn =
          typeof richRef.current.waitForPendingAttachments === "function";
        const hadPending =
          hasWaitFn &&
          (typeof richRef.current.hasPendingAttachments === "function"
            ? richRef.current.hasPendingAttachments()
            : Boolean(richRef.current.pendingAttachments));
        // 若粘贴的图片 / 超长文本仍在读取或转附件中，同步冻结当前附件批次，
        // 避免等待期间再次粘贴的新图片/长文本被误发进本次消息或在 reset 时丢失（#6）；
        // 若当前批次有在途附件读取/转换失败，则中止本次发送并保留草稿
        const submitBatch =
          hadPending && typeof richRef.current.beginSubmitBatch === "function"
            ? richRef.current.beginSubmitBatch()
            : undefined;
        const attachmentsReady = hadPending
          ? await richRef.current.waitForPendingAttachments(submitBatch)
          : true;
        if (
          !attachmentsReady ||
          !isMountedRef.current ||
          taskIdRef.current !== sendTaskId ||
          draftScopeRef.current !== sendDraftScope
        ) {
          return;
        }
        // 跨批次失败重试后草稿可能并存超过单次上限的图片/路径：发送前拦截并保留草稿，避免静默截断丢弃（#6）
        const limitCheck =
          typeof richRef.current.validateAttachmentLimits === "function"
            ? richRef.current.validateAttachmentLimits(submitBatch)
            : { ok: true as const };
        if (!limitCheck.ok) {
          toast.error(limitCheck.message);
          return;
        }
        const snap = hadPending
          ? richRef.current.payload({
              value: textAtSubmit,
              picks: picksAtSubmit,
              skillRefs: skillRefsAtSubmit,
              batch: submitBatch,
            })
          : richRef.current.payload();
        if (
          !snap.text &&
          !snap.images?.length &&
          !snap.attachments?.length
        ) {
          return;
        }
        const outcome = await runOptimisticSubmit<boolean>({
          payload: snap,
          reset: () => {
            const curVal = richRef.current.value;
            const tailText =
              hadPending && curVal !== textAtSubmit
                ? curVal.startsWith(textAtSubmit)
                  ? curVal.slice(textAtSubmit.length)
                  : curVal
                : "";
            const sentPickSet = new Set(picksAtSubmit);
            const curPicks = richRef.current.pickAttach?.picks ?? picksRef.current;
            const extraPicks = hadPending
              ? curPicks.filter((b) => !sentPickSet.has(b))
              : [];
            const consumedImageData = snap.images?.length
              ? new Set(snap.images.map((i) => i.data))
              : undefined;
            const consumedPaths = snap.attachments?.length
              ? new Set(snap.attachments)
              : undefined;
            const resetOpts =
              submitBatch || consumedImageData || consumedPaths
                ? {
                    ...(submitBatch ? { batch: submitBatch } : {}),
                    ...(consumedImageData ? { consumedImageData } : {}),
                    ...(consumedPaths ? { consumedPaths } : {}),
                  }
                : undefined;
            richRef.current.reset(resetOpts);
            if (tailText) richRef.current.setValue(tailText);
            if (extraPicks.length > 0) {
              richRef.current.pickAttach.replaceAll(extraPicks);
            }
          },
          // 失败恢复路由到当前挂载的同 (scope, taskId) 实例，若已卸载则直接与持久化草稿合并，
          // 绝不用旧实例的陈旧 ref 覆盖新草稿（R5-01 / #6）
          restore: (p) =>
            restoreComposerDraftForTarget(sendDraftScope, sendTaskId, p),
          send: () => channelRef.current.send(snap),
          isFailure: (accepted) => accepted === false,
        });
        if (!outcome.ok && outcome.error !== undefined) {
          toast.error(
            outcome.error instanceof Error
              ? outcome.error.message
              : String(outcome.error ?? "发送失败"),
          );
        }
        refocusAfterSend(sendTaskId);
      },
    });
  }, [submitLatch, refocusAfterSend]);

  // 待答提问：有 = 输入条仍可发、回车隐式跳过那张卡；提问没人接了（run 出错 / action 停摆）就别再指路答题卡
  const pendingAsk = useMemo(() => findPendingAskEvent(task.events), [task.events]);
  const awaitingAsk = !!pendingAsk;
  const awaitingAnswer = awaitingAsk && !isConversationHalted(task);
  const pendingAskIdRef = useRef<string | null>(null);
  pendingAskIdRef.current = pendingAsk ? (pendingAskIdOf(task.events) ?? null) : null;
  const awaitingAnswerRef = useRef(false);
  awaitingAnswerRef.current = awaitingAnswer;

  const view = deriveComposerView({
    isRunning,
    submitting: channel.submitting,
    awaitingAsk,
    backgroundSubagentCount,
    keepAliveIdle,
  });

  const submitShortcut = useSubmitShortcut();
  const shellPlatform = useShellPlatform();
  const placeholder = composerPlaceholder({
    kind,
    awaitingAnswer,
    runActive: isRunning && !awaitingAsk,
    submitShortcut,
    focusKeyLabel: getModShortcutLabel(shellPlatform, "J"),
    keepAliveIdle: keepAliveIdle && !awaitingAsk,
  });

  const stop = channel.stop;
  const onStop = useCallback(() => void stop(), [stop]);

  return {
    composerProps: {
      ...rich.bind,
      editorKey: taskId,
      onSubmit: handleSubmit,
      placeholder,
      ariaLabel: COMPOSER_COPY[kind].ariaLabel,
      submitting: channel.submitting,
      running: view.running,
      stopOnly: view.stopOnly,
      stopLabel: view.stopLabel,
      onStop,
      stopping: channel.stopping,
      allowQueueWhileRunning: view.allowQueueWhileRunning,
    },
    view,
    awaitingAsk,
    rich,
    api,
  };
};
