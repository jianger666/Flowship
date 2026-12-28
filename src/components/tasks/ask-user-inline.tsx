"use client";

/**
 * AskUserInlineCard（V0.13.x：ask_user 从模态弹窗改事件流内联答题卡、用户拍板）
 *
 * 背景：模态弹窗是旧 wait_for_user 阻塞协议的遗产——挡住整屏、答题时看不到事件流上下文、
 * 会话失效时还会永久卡死。V0.11 后 ask 非阻塞（agent 提问后结束回合、答案作为新消息送回
 * 同一会话）、业界（Cursor / Claude Code）提问也都是消息流内联卡片。
 *
 * 形态：渲染在事件流的 ask_user_request 行位置（event-stream.tsx 分流：仅「当前待答」的
 * ask 渲染本卡、已答 / 已作废走 AskUserRequestRow 回放）。答题逻辑整体搬自原 AskUserDialog：
 * - 一次问完所有问题、全答完才能提交；每题选项 ABCD / 自定义文本 / 各自贴图
 * - 「稍后再补充」：confirm 后 deferred 提交、agent 按 default 推进
 * - 提交快捷键跟设置页偏好（mod-enter 任意焦点 / enter 仅 textarea 内）
 * - 失效态（runStatus=error / idle）：显示提示 + 禁交互（不挡屏、无需 dismiss）；题干折叠只读保留
 *   （提示叫用户「AI 会读历史继续」，不能让人看不到问了什么）
 *
 * 提交成功后用接口返回的 task 收卡（完成信号由提交者发出）；SSE 仍会推
 * ask_user_reply，findPendingAskEvent 变 null 是双保险。
 */

import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { AlertTriangle, Ban, Copy, Loader2, Sparkles } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { ChoiceButton } from "@/components/ui/choice-button";
import { ComposerSessionProvider } from "@/components/composer-session";
import { RichInput } from "@/components/rich-input";
import { cn } from "@/lib/utils";
import { AskQuestionsReadonly } from "@/components/tasks/event-stream/ask-questions-readonly";
import { MarkdownText } from "@/components/tasks/event-stream/rows";
import { askDraftId, clearAskDrafts, resolveInitialAskChoice } from "@/lib/ask-draft";
import { extractAskQuestions } from "@/lib/ask-pending";
import { loadAskChoice, saveAskChoice } from "@/lib/view-memory";
import {
  ASK_SUBMIT_IDLE,
  classifyAskSubmitError,
  reduceAskSubmit,
} from "@/lib/ask-submit-state";
import { useDialog } from "@/hooks/use-dialog";
import { useRichInput } from "@/hooks/use-rich-input";
import { useSubmitShortcut } from "@/hooks/use-settings";
import { MAX_SKILL_REFS } from "@/lib/protocol-signals";
import { insertIntoComposer } from "@/lib/composer-insert-bridge";
import { resumeHintFor } from "@/lib/stop-copy";
import { shouldSubmitOnKeyDown } from "@/lib/submit-shortcut";
import { submitAskReply } from "@/lib/task-store";
import type { ImagePayload } from "@/lib/task-store";
import type {
  AskUserAnswer,
  AskUserQuestion,
  Task,
  TaskEvent,
} from "@/lib/types";

// 答题框固定高度（px、约 3 行）：卡片内嵌在事件流里、不该随内容长高把上下文顶走
const ASK_INPUT_HEIGHT = 84;

// 单条问题的回答态（子组件上报、父汇总）
// - optionId：选了哪个 option（undefined = 还没选 / 走自定义）
// - text：自定义模式下的自由文本
// - images：本题各自绑的图。仅自定义回答模式才带、选固定选项上报空数组
// - skillRefs：本题 `/` 引用到的 skill（父组件合并去重后随 ask-reply 一起送服务端）
interface AnswerDraft {
  optionId?: string;
  text: string;
  images: ImagePayload[];
  skillRefs: Array<{ name: string; absPath: string }>;
}

// 属于「别的 ask / 还没上报」时读到的空草稿表（稳定引用，免得每次 render 新建对象）
const EMPTY_DRAFTS: Record<string, AnswerDraft> = {};

// 字母前缀：A-Z、超过 26 个回退数字（选项数量不设上限、schema 已放开）
const LETTER_PREFIX = Array.from({ length: 26 }, (_, i) =>
  String.fromCharCode(65 + i),
);

// 判断一道题是否已答：选了 option / 填了文字 / 贴了图、任一即算
const isDraftAnswered = (d?: AnswerDraft): boolean =>
  !!d && (!!d.optionId || d.text.trim().length > 0 || d.images.length > 0);

// 各题 skill 引用合并去重（按 name、保出现序）——一次 ask-reply 只发一条消息、指引拼一份。
// 上限走 MAX_SKILL_REFS 单一源（服务端 parseAndValidateSkills 同源、别再定第二个常量）
const mergeSkillRefs = (
  drafts: Array<AnswerDraft | undefined>,
): Array<{ name: string; absPath: string }> => {
  const seen = new Set<string>();
  const out: Array<{ name: string; absPath: string }> = [];
  for (const d of drafts) {
    for (const s of d?.skillRefs ?? []) {
      if (seen.has(s.name)) continue;
      seen.add(s.name);
      out.push(s);
      if (out.length >= MAX_SKILL_REFS) return out;
    }
  }
  return out;
};

// ----------------- 单题子组件 -----------------

interface AskQuestionItemProps {
  question: AskUserQuestion;
  // 所属任务：`@` 引文件 / 粘贴落盘要用（本题输入内核透传）
  taskId: string;
  // 所属提问：与 taskId + question.id 一起决定本题草稿位（卸载 / 重挂后靠它找回输入）
  askId: string;
  /** 相对路径 inline code 解析基准（task cwd） */
  baseDir?: string;
  // 题号（从 1 开始展示）
  index: number;
  // 提交锁：提交中禁所有交互
  submitting: boolean;
  // 上报本题回答态（含图 / skill 引用）给父组件
  onChange: (qid: string, draft: AnswerDraft) => void;
  // 在答题框里按提交快捷键 = 提交整张卡（一题一发没有意义）
  onSubmitAll: () => void;
}

/**
 * 一道题的完整渲染 + 本题输入态。
 * 拆子组件的原因：useRichInput 是 hook、不能在 questions.map 里循环调用——
 * 每题一个子组件实例 = 各自合法 call 一次 hook、各绑各的正文 / 图 / skill 引用。
 */
const AskQuestionItem = ({
  question,
  taskId,
  askId,
  baseDir,
  index,
  submitting,
  onChange,
  onSubmitAll,
}: AskQuestionItemProps) => {
  const hasOptions = !!question.options && question.options.length > 0;
  // 本题草稿位：按 task + ask + 题目隔离。答题卡是事件流（虚拟列表）里的一项，上滚离开视口会被
  // 卸载——输入态必须落到草稿 store（而不是只放组件 state），滚回来重挂时才能原样还原
  const draftId = askDraftId(taskId, askId, question.id);

  // 本题输入态：跟输入条 / 推进弹窗同一套内核（`/` skill、`@` 引文件、贴图）。
  // 不给路径附件——ask-reply 通道不收 attachments（`@` 引用本身以原文进答案、agent 照样能读）。
  // 传 draft = 复用现有草稿机制：正文进 sessionStorage、图进附件快照；挂载时自动还原。
  // 提交成功 / ask 作废后由 lib/ask-draft 的 clearAskDrafts / pruneAskDrafts 清理。
  const rich = useRichInput({
    taskId,
    draft: { scope: "ask", id: draftId },
    disabled: submitting,
    enablePaths: false,
    consumePendingSlash: false,
  });
  const { value: text, setValue: setText, attach, slash } = rich;
  const images = attach.images;

  // 选择态初值：还原卸载前的选项 / 自定义模式（含一致性校验，见 resolveInitialAskChoice）。
  // 必须放在 useRichInput 之后——要看恢复出来的正文 / 图来决定是否处于自定义模式
  const [initialChoice] = useState(() =>
    resolveInitialAskChoice(question, loadAskChoice(draftId), {
      hasText: text.trim().length > 0,
      hasImages: images.length > 0,
    }),
  );
  // 本题选了哪个 option（undefined = 没选 / 走自定义文本）
  const [optionId, setOptionId] = useState<string | undefined>(
    initialChoice.optionId,
  );
  // 自定义输入模式：没 options 的纯文本题天然常显输入框、有 options 的点「自定义回答」才切
  const [otherMode, setOtherMode] = useState(initialChoice.otherMode);

  // 仅「自定义回答」模式能带图：选固定选项（A/B/C）不带（用户拍板）。
  const inCustomMode = otherMode || !hasOptions;

  // 上报本题回答态给父组件（images / references 引用稳定、无死循环——同原弹窗实现）
  const skillReferences = slash.references;
  useEffect(() => {
    const imgPayload: ImagePayload[] = inCustomMode
      ? images.map((p) => ({
          data: p.data,
          mimeType: p.mimeType,
          filename: p.file.name,
        }))
      : [];
    onChange(question.id, {
      optionId,
      text,
      images: imgPayload,
      // 选了固定选项时正文被清空、skill 引用自然也不该带走
      skillRefs: inCustomMode
        ? skillReferences.map((s) => ({ name: s.name, absPath: s.absPath }))
        : [],
    });
  }, [
    optionId,
    text,
    images,
    skillReferences,
    inCustomMode,
    onChange,
    question.id,
  ]);

  // 点选项：写 optionId、清文本、退出自定义模式（图保留、与答案模式无关）
  const handlePickOption = (optId: string) => {
    setOptionId(optId);
    setText("");
    if (hasOptions) setOtherMode(false);
    // 选择态直写草稿 store（卸载重挂后还原用）
    saveAskChoice(draftId, { optionId: optId, otherMode: !hasOptions });
  };

  // 切到自定义模式：清 optionId、文本框出现（图保留）
  const handleEnterOther = () => {
    setOtherMode(true);
    setOptionId(undefined);
    saveAskChoice(draftId, { optionId: undefined, otherMode: true });
  };

  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex items-start gap-2.5">
        <span className="mt-0.5 shrink-0 rounded-sm bg-muted/80 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
          Q{index}
        </span>
        {/* min-w-0：flex item 防长 inline code 撑破容器；问题走默认档、选项 12px 压一档 */}
        <div className="min-w-0 flex-1 text-sm leading-relaxed text-foreground">
          <MarkdownText text={question.question} baseDir={baseDir} />
        </div>
      </div>

      {/* 选项区：切到自定义模式后也保留、随时能跳回点选项 */}
      {hasOptions && (
        <div className="flex flex-col gap-1.5 pl-8">
          {question.options!.map((opt, optIdx) => {
            const letter = LETTER_PREFIX[optIdx] ?? String(optIdx + 1);
            const selected = optionId === opt.id;
            return (
              <ChoiceButton
                key={opt.id}
                shape="card"
                selected={selected}
                disabled={submitting}
                onClick={() => handlePickOption(opt.id)}
                className="flex items-start gap-2.5 px-2.5 py-1.5 text-xs"
              >
                <span
                  className={cn(
                    "shrink-0 rounded-sm px-1.5 py-0.5 font-mono text-[11px] leading-none",
                    selected
                      ? "bg-primary text-primary-foreground"
                      : "bg-muted text-muted-foreground",
                  )}
                >
                  {letter}
                </span>
                {/* min-w-0：按钮是 flex、这个 span 是 flex 子项，默认 min-width:auto——
                    选项里一整串不可断的字段名 / 路径 / URL 会把它撑得比按钮还宽，
                    再多的 wrap-break-word 也没法让它收缩换行（题干同款写法见上） */}
                <span className="min-w-0 wrap-break-word pt-px">{opt.label}</span>
              </ChoiceButton>
            );
          })}
          {question.allowText && (
            <ChoiceButton
              shape="tab"
              selected={otherMode}
              disabled={submitting}
              onClick={handleEnterOther}
              className="self-start text-xs"
            >
              {otherMode ? "已选：自定义回答（下方输入）" : "自定义回答"}
            </ChoiceButton>
          )}
        </div>
      )}

      {/* 自定义回答区：跟输入条同款富输入（`/` skill、`@` 引文件、贴图 / 拖拽）——
          只有自定义回答能带图（用户拍板）；固定高度 3 行、不把事件流顶走 */}
      {inCustomMode && (
        <div className="pl-8">
          <RichInput
            {...rich.bind}
            onSubmit={onSubmitAll}
            placeholder="输入你的回答…"
            ariaLabel={`回答提问：第 ${index} 题的自定义回答`}
            disabled={submitting}
            boxHeight={ASK_INPUT_HEIGHT}
            className="bg-background"
          />
        </div>
      )}
    </div>
  );
};

// ----------------- 内联答题卡（主组件） -----------------

interface AskUserInlineCardProps {
  task: Task;
  // 当前待答的 ask_user_request 事件（event-stream 分流保证是 findPendingAskEvent 命中的那条）
  ev: TaskEvent;
  // 提交成功把接口返回的 task 合进页面——完成信号由提交者发出，不单等 SSE
  onTaskUpdate?: (next: Task) => void;
}

export const AskUserInlineCard = ({
  task,
  ev,
  onTaskUpdate,
}: AskUserInlineCardProps) => {
  const { confirm } = useDialog();
  const submitShortcut = useSubmitShortcut();

  const askId = typeof ev.meta?.askId === "string" ? ev.meta.askId : null;
  const questions = useMemo(() => extractAskQuestions(ev.meta), [ev.meta]);
  // 答题框的 `@` 引文件上下文；inputHistory 留空——答题不该翻「说过的话」
  const composerSession = useMemo(
    () => ({ taskId: task.id, repoPaths: task.repoPaths, inputHistory: [] }),
    [task.id, task.repoPaths],
  );

  // 每题草稿答案（含图）、子组件上报、按 question.id 索引，**归属某个 askId**。
  // 子组件挂载时会立刻上报一次（含从草稿 store 还原出来的内容）；若像以前那样在 askId effect 里
  // setDrafts({}) 清空，会把这批还原上报冲掉（effect 顺序是子先父后）——
  // 表现为输入框里明明有字、却显示「已答 0 / N」且提交按钮灰着。所以不清空，而是按 askId 归属：
  // 属于别的 ask 的旧上报读出来就是空。
  const [draftState, setDraftState] = useState<{
    askId: string | null;
    byQuestion: Record<string, AnswerDraft>;
  }>({ askId: null, byQuestion: {} });
  const drafts = draftState.askId === askId ? draftState.byQuestion : EMPTY_DRAFTS;
  // 提交态：submitting = 请求在飞（防双击 / 网络重发）；
  // inFlight = 投递中：首次提交的链还在送答案、本卡只读等终态。
  // 30s 只切只读、不 abort——abort 会让用户以为失败，服务端却可能还在结束上一轮。
  // 两个量收进同一个 reducer 一起迁（lib/ask-submit-state）：失败时漏清 inFlight 就是 D7-01。
  const [{ submitting, inFlight }, dispatchSubmit] = useReducer(
    reduceAskSubmit,
    ASK_SUBMIT_IDLE,
  );
  // agent 已断（runStatus=error）：这组 ask 送不达、禁交互 + 引导用输入条唤醒
  const isDisconnected = task.runStatus === "error";
  // 24h 硬超时后 run 归 idle，SSE 还没把过期标记推到时先把表单收掉，别 Amber 假等
  const isExpiredIdle = task.runStatus === "idle";
  const isStale = isDisconnected || isExpiredIdle;
  // #06d：提交失败后保留已选草稿并提供「复制到输入框」兜底
  const [submitFailed, setSubmitFailed] = useState(false);

  // 投递中的 90s 兜底解锁 timer：单独存 ref，失败 / 成功 / 重新进入投递 / 换 ask 时都要清——
  // 否则上一次尝试遗留的 timer 会在下一次提交的途中误把 inFlight 放掉（D7-01）
  const inFlightUnlockTimerRef = useRef<number | null>(null);
  const clearInFlightUnlockTimer = useCallback(() => {
    if (inFlightUnlockTimerRef.current !== null) {
      window.clearTimeout(inFlightUnlockTimerRef.current);
      inFlightUnlockTimerRef.current = null;
    }
  }, []);

  // askId 切换时清提交态；子组件靠 key remount 各自重置（输入草稿按 askId 隔离、不在这里清）
  useEffect(() => {
    dispatchSubmit({ type: "reset" });
    setSubmitFailed(false);
    clearInFlightUnlockTimer();
  }, [askId, clearInFlightUnlockTimer]);

  const handleDraftChange = useCallback(
    (qid: string, draft: AnswerDraft) => {
      setDraftState((prev) =>
        prev.askId === askId
          ? { askId, byQuestion: { ...prev.byQuestion, [qid]: draft } }
          : { askId, byQuestion: { [qid]: draft } },
      );
    },
    [askId],
  );

  const answeredCount = useMemo(
    () => questions.filter((q) => isDraftAnswered(drafts[q.id])).length,
    [questions, drafts],
  );
  const allAnswered = questions.length > 0 && answeredCount === questions.length;

  // 网断时 fetch 可能挂很久不 reject，按钮会永久「提交中…」——超时改切投递中只读，不掐请求
  const SUBMIT_IN_FLIGHT_HINT_MS = 30_000;
  // 提交成功/超时的 setTimeout：卸载时清掉，避免卸载后 dispatch（审查）
  const submitTimersRef = useRef<number[]>([]);
  const trackTimer = (id: number) => {
    submitTimersRef.current.push(id);
    return id;
  };
  const clearTrackedTimer = (id: number) => {
    window.clearTimeout(id);
    submitTimersRef.current = submitTimersRef.current.filter((t) => t !== id);
  };
  useEffect(
    () => () => {
      for (const t of submitTimersRef.current) window.clearTimeout(t);
      submitTimersRef.current = [];
      clearInFlightUnlockTimer();
    },
    [clearInFlightUnlockTimer],
  );

  // 投递中只读：首次提交还在飞（或撞上另一条链的 409）。90s 兑底解锁防事件丢失卡死
  const IN_FLIGHT_UNLOCK_MS = 90_000;
  const markInFlight = (type: "slow" | "conflict") => {
    dispatchSubmit({ type });
    toast.info("你的回答已在投递中，请勿重复提交，完成后会自动收起");
    // 重新进入投递：先清上一次遗留的兜底 timer，再起新的（只留一个）
    clearInFlightUnlockTimer();
    inFlightUnlockTimerRef.current = window.setTimeout(() => {
      inFlightUnlockTimerRef.current = null;
      dispatchSubmit({ type: "fallback_unlock" });
    }, IN_FLIGHT_UNLOCK_MS);
  };

  const applyAskSuccess = (result: {
    persistWarning?: string;
    task?: Task;
  }) => {
    if (result.persistWarning) {
      toast.error(`消息已送达但记录保存失败：${result.persistWarning}`);
    }
    // 提交成功（含「稍后再补充」）：这张卡的草稿（正文 / 图 / 选择态）用完即清，
    // 否则同 askId 的卡之后再挂载会把已提交的内容又还原出来
    if (askId) clearAskDrafts(task.id, askId);
    // 提交者带回的 task 含 ask_user_reply → findPendingAskEvent 立刻变 null、切回放
    if (result.task) onTaskUpdate?.(result.task);
    clearInFlightUnlockTimer();
    dispatchSubmit({ type: "succeeded" });
  };

  /**
   * 提交失败的统一出口（handleSubmit / handleDefer 共用）：
   * - 409 ask_in_flight：另一条链在送同一份答案 → 转投递中只读等终态，不报错；
   * - 其余失败：答案没送达 → 回到可提交（submitting / inFlight 一起清，含「>30s 转投递中」之后才失败的情形）、
   *   清 90s 兜底 timer、toast 明说可重新提交（D7-01）；
   * - 服务端终态拒绝（404 / 409 已回答 / 已跳过 / 已过期，kind=rejected）：toast 只写服务端原文、
   *   不再叫用户「可重新提交」（Q6-18，文案见 classifyAskSubmitError）。
   */
  const handleAskSubmitError = (err: unknown) => {
    const plan = classifyAskSubmitError(err);
    if (plan.kind === "in_flight") {
      markInFlight("conflict");
      return;
    }
    clearInFlightUnlockTimer();
    dispatchSubmit({ type: "failed" });
    setSubmitFailed(true);
    toast.error(plan.message);
  };

  const handleSubmit = async () => {
    if (!askId || submitting || inFlight) return;
    if (!allAnswered) {
      toast.error("请把所有问题都答完再提交");
      return;
    }
    const answers: AskUserAnswer[] = questions.map((q) => {
      const d = drafts[q.id];
      if (d?.optionId) {
        const opt = q.options?.find((o) => o.id === d.optionId);
        return { questionId: q.id, answer: opt?.label ?? "", optionId: d.optionId };
      }
      // 自定义文本、或图-only（answer 留空、后端 replyText 兜底成「见本题附图」）
      return { questionId: q.id, answer: d?.text.trim() ?? "" };
    });
    const imagesByQuestion: Record<string, ImagePayload[]> = {};
    for (const q of questions) {
      const imgs = drafts[q.id]?.images;
      if (imgs && imgs.length > 0) imagesByQuestion[q.id] = imgs;
    }
    // 各题 `/` 引用的 skill 合并去重（一次 ask-reply 只发一条消息、指引拼一份就够）
    const skillRefs = mergeSkillRefs(questions.map((q) => drafts[q.id]));
    dispatchSubmit({ type: "start" });
    // 超过 30s 只切「投递中」，不 abort——服务端可能还在结束提问后没停的那一轮
    const hintTimer = trackTimer(
      window.setTimeout(() => markInFlight("slow"), SUBMIT_IN_FLIGHT_HINT_MS),
    );
    try {
      const askResult = await submitAskReply(task, askId, answers, {
        imagesByQuestion,
        skills: skillRefs.length > 0 ? skillRefs : undefined,
      });
      clearTrackedTimer(hintTimer);
      applyAskSuccess(askResult);
    } catch (err) {
      clearTrackedTimer(hintTimer);
      handleAskSubmitError(err);
    }
  };

  // #06d：把当前已填/已选的回答整理为纯文本，断线/提交失败时可一键带回输入框
  const formatDraftsText = useCallback((): string => {
    const lines: string[] = [];
    questions.forEach((q, idx) => {
      const d = drafts[q.id];
      let ans = "";
      if (d?.optionId) {
        ans = q.options?.find((o) => o.id === d.optionId)?.label ?? d.optionId;
      } else if (d?.text.trim()) {
        ans = d.text.trim();
      } else if (askId) {
        const saved = loadAskChoice(askDraftId(task.id, askId, q.id));
        if (saved?.optionId) {
          ans = q.options?.find((o) => o.id === saved.optionId)?.label ?? saved.optionId;
        }
      }
      if (ans) lines.push(`Q${idx + 1}: ${q.question}\n答：${ans}`);
    });
    return lines.join("\n\n");
  }, [questions, drafts, askId, task.id]);

  const handleRescueDrafts = useCallback(async () => {
    const text = formatDraftsText();
    if (!text) {
      toast.info("目前还没有已填写的回答");
      return;
    }
    if (insertIntoComposer(task.id, text)) {
      toast.success("已把已选回答填入输入框");
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      toast.success("已复制已选回答到剪贴板");
    } catch {
      toast.error("复制失败");
    }
  }, [formatDraftsText, task.id]);

  // 「稍后再补充」：confirm → deferred 提交，诚实说明跳过不会发送任何答案（#06d / R20）
  const handleDefer = async () => {
    if (!askId || submitting || inFlight) return;
    const answeredCount = questions.filter((q) => {
      const d = drafts[q.id];
      return Boolean(
        d && (d.optionId || d.text.trim() || d.images.length > 0),
      );
    }).length;
    const questionList = questions
      .map((q, idx) => {
        const shortQ = q.question.length > 42 ? `${q.question.slice(0, 42)}…` : q.question;
        return `Q${idx + 1}：${shortQ}`;
      })
      .join("\n");
    const answeredWarn =
      answeredCount > 0
        ? `注意：你已填写的 ${answeredCount} 题也不会发送。`
        : "";
    const ok = await confirm({
      title: "全部跳过，让 AI 自行判断？",
      description: `本次跳过不会向 AI 提交任何预设答案（${questions.length} 题均由 AI 自行判断并继续；涉及外发、提交或删除等操作仍会单独确认）。${answeredWarn}\n\n${questionList}`,
      confirmLabel: "确认跳过并继续",
      cancelLabel: "回去答题",
    });
    if (!ok) return;
    dispatchSubmit({ type: "start" });
    const hintTimer = trackTimer(
      window.setTimeout(() => markInFlight("slow"), SUBMIT_IN_FLIGHT_HINT_MS),
    );
    try {
      const deferResult = await submitAskReply(task, askId, [], {
        deferred: true,
      });
      clearTrackedTimer(hintTimer);
      applyAskSuccess(deferResult);
    } catch (err) {
      clearTrackedTimer(hintTimer);
      handleAskSubmitError(err);
    }
  };

  if (!askId || questions.length === 0) return null;

  return (
    <div
      // 品牌琥珀强调（2026-07-20 用户实测：中性灰不够醒目、看不出「等你答题」）——
      // 与「AI 在等你回答」浮标、侧栏琥珀点同属「等你行动」信号族、一眼锁定。
      // 过期 / 断开时收掉琥珀，别继续喊「等你行动」。
      className={cn(
        "flex flex-col gap-3 rounded-lg border p-3.5",
        isStale
          ? "border-border/60 bg-muted/30"
          : "border-brand/40 bg-brand/[0.06]",
      )}
      onKeyDown={(e) => {
        // 容器级提交快捷键，只管「焦点不在答题框里」的情况（选项按钮 / 卡片本身）：
        // - 焦点在答题框内 → RichInput 内部已按偏好判定并回调 onSubmit，这里必须让开、否则双提交
        // - enter 模式：卡片上裸 Enter 不提交（焦点在选项按钮时会误提交整表）
        const inEditor = !!(e.target as HTMLElement).closest(
          '[contenteditable="true"]',
        );
        if (inEditor || submitShortcut === "enter") return;
        if (shouldSubmitOnKeyDown(e, submitShortcut)) {
          e.preventDefault();
          void handleSubmit();
        }
      }}
    >
      <div className="flex items-center gap-2">
        <Sparkles
          className={cn(
            "size-3.5 shrink-0",
            isStale ? "text-muted-foreground" : "text-brand",
          )}
        />
        <span
          className={cn(
            "text-xs font-medium",
            isStale ? "text-muted-foreground" : "text-foreground",
          )}
        >
          {isExpiredIdle
            ? `AI 提过 ${questions.length} 个问题 · 已过期`
            : isDisconnected
              ? `AI 提过 ${questions.length} 个问题`
              : `AI 想跟你确认 ${questions.length} 个问题`}
        </span>
      </div>

      {inFlight && (
        // 投递中横幅：首次提交的链还在送答案（可能含假死检测 + 会话恢复、耗时数十秒）。
        // 只读等终态：SSE 推 ask_user_reply / supersede 后卡片自动收起或转回放
        <div className="flex items-center gap-2 rounded-md border border-border/60 bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          <Loader2 className="size-3.5 shrink-0 animate-spin" />
          回答投递中，请勿重复提交——完成后本卡会自动收起。
        </div>
      )}

      {isStale ? (
        // 失效态：不挡屏、无需 dismiss——提示后用户直接用底部输入条继续即可。
        // 提示叫用户「AI 会读历史（含这组问题）继续」，所以题干必须还看得到（V6-01）：
        // 折叠只读，点开才占地方——已经不再等答、别抢戏
        <>
          <div className="flex flex-wrap items-start justify-between gap-2 rounded-md border border-border/60 bg-muted/40 px-3 py-2 text-xs leading-relaxed text-muted-foreground">
            <div className="flex min-w-0 flex-1 items-start gap-2">
              {isDisconnected ? (
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-destructive" />
              ) : (
                <Ban className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
              )}
              <span>
                {isDisconnected
                  ? `Agent 已断开、这组问题暂时送不达。${resumeHintFor(task.mode)}，AI 会接着读历史（含这组问题）继续。`
                  : "这组提问已过期。在下方继续即可。"}
              </span>
            </div>
            {formatDraftsText() && (
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => void handleRescueDrafts()}
                className="shrink-0 gap-1"
              >
                <Copy className="size-3" />
                带回已选回答
              </Button>
            )}
          </div>
          <AskQuestionsReadonly
            meta={ev.meta}
            fallbackText={ev.text}
            baseDir={task.workCwd}
          />
        </>
      ) : (
        <>
          {/* 答题框的 `@` 引文件要 task 上下文；答题不套 ↑ 历史（历史是「说过的话」、跟本题无关） */}
          <ComposerSessionProvider value={composerSession}>
            <div className="flex flex-col">
              {questions.map((q, qIdx) => (
                <div
                  key={`${askId}:${q.id}`}
                  className={cn(
                    qIdx > 0 && "mt-3 border-t border-border/50 pt-3",
                  )}
                >
                  <AskQuestionItem
                    question={q}
                    taskId={task.id}
                    askId={askId}
                    baseDir={task.workCwd}
                    index={qIdx + 1}
                    submitting={submitting || inFlight}
                    onChange={handleDraftChange}
                    onSubmitAll={() => void handleSubmit()}
                  />
                </div>
              ))}
            </div>
          </ComposerSessionProvider>

          {/* 窄栏（侧栏 / 小窗口）下「已答 N / M + 两枚按钮」单行放不下：容器不换行时右侧按钮组
              min-width:auto 收不动、会被挤出卡片右缘。flex-wrap 让它折到第二行，ml-auto 保证折行后仍靠右 */}
          <div className="flex flex-wrap items-center justify-between gap-2 gap-y-1.5 border-t border-border/50 pt-2.5 text-xs text-muted-foreground">
            <span className="shrink-0 tabular-nums">
              已答 {answeredCount} / {questions.length}
            </span>
            <div className="ml-auto flex flex-wrap items-center gap-1.5">
              {submitFailed && answeredCount > 0 && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => void handleRescueDrafts()}
                  className="h-7 gap-1 text-xs"
                >
                  <Copy className="size-3" />
                  复制到输入框
                </Button>
              )}
              <Button
                size="sm"
                variant="ghost"
                disabled={submitting || inFlight}
                onClick={() => void handleDefer()}
                className="h-7 text-xs text-muted-foreground"
              >
                稍后再补充
              </Button>
              <Button
                size="sm"
                disabled={submitting || inFlight || !allAnswered}
                onClick={() => void handleSubmit()}
                className="h-7 text-xs"
              >
                {submitting ? "提交中…" : inFlight ? "投递中…" : "提交全部回答"}
              </Button>
            </div>
          </div>
        </>
      )}
    </div>
  );
};
