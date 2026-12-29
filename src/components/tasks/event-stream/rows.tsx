"use client";

/**
 * 事件流子组件：Row 系列 + Markdown 渲染
 *
 * 从 event-stream.tsx 抽出（V0.5.11）：
 *   - MarkdownText：assistant_message 用 markdown 渲染
 *   - EventRow：单条事件渲染（含图标 / phase 标签 / 时间 / 折叠 / 附图 / 附路径）；
 *     流式中的 AI 回复也由它渲染（`streaming` prop，见 lib/stream-handoff：定稿事件原地接管同一个节点）
 *   - AskUserRequestRow：ask_user 事件历史回放卡（V0.3.2 起交互移到 modal、这里只放历史）
 */

import { memo, useEffect, useMemo, useRef, useState } from "react";

import {
  AlarmClock,
  Ban,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  File as FileIcon,
  Folder,
  ListPlus,
  Loader2,
  Minimize2,
  MessageSquareText,
  PencilLine,
  Plug,
  Quote,
  RotateCcw,
  Share2,
  Sparkles,
} from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Tooltip } from "@/components/ui/tooltip";
import { Textarea } from "@/components/ui/textarea";
import {
  MARKDOWN_PANEL_REPLY_TEXT,
  MARKDOWN_REPLY_TEXT,
  MarkdownText,
} from "@/components/markdown-text";
import { MediaMessageScope } from "@/components/media/media-message-scope";
import { SearchHighlightText } from "@/components/ui/search-highlight-text";
import { PickChipList } from "@/components/pick-chip";
import {
  isCompactionInfo,
  isCompactionRunning,
} from "@/lib/compaction-display";
import { useOwnerHasSearchHit } from "@/components/ui/pane-search-highlight-context";
import {
  ImageThumb,
  type PreviewImage,
} from "@/components/ui/image-preview";
import {
  MessageActionBar,
  MESSAGE_ACTION_HOST,
  type MessageActionInput,
} from "@/components/ui/message-action-bar";
import {
  SelectionFloatButton,
  useSelectionFloat,
} from "@/components/ui/selection-float";
import { usePickAwareDraft } from "@/hooks/use-pick-aware-draft";
import { useRowViewState } from "@/hooks/use-row-view-state";
import { useShareToGroup } from "@/hooks/use-share-to-group";
import {
  ROW_VIEW_FIELD,
  eventRowViewKey,
  userEditViewKeys,
} from "@/lib/row-view-keys";
import {
  extractAskQuestions,
  isAskExpired,
  isAskSkipped,
  isAskSuperseded,
} from "@/lib/ask-pending";
import {
  askReplyDisplaySummary,
  askReplyDisplayBlocks,
  askReplyDisplayText,
} from "@/lib/ask-reply-display";
import type { PendingBubbleMode } from "@/lib/chat-pending-display";
import { extractDroppedAttachments } from "@/lib/dropped-queue-notice";
import {
  extractDroppedTexts,
  isMarkdownUserReply,
  isScheduleUserReply,
  shouldCollapseUserMessage,
  userReplyBody,
} from "@/lib/chat-stream-display";
import { splitPickBlocks } from "@/lib/pick-blocks";
import {
  autoEventCollapsed,
  isLiveThinkingMeta,
  toggleEventCollapsed,
} from "@/lib/chat-turns";
import { formatDurationPrecise } from "@/lib/duration-display";
import { getIdeAnchorProps } from "@/lib/ide-open";
import { isImeComposing } from "@/lib/ime";
import { conversationKindOf } from "@/lib/conversation-capabilities";
import { hasRequirementGroupEntry } from "@/lib/lightweight-task";
import { pathBasename } from "@/lib/path-utils";
import { useJumpIde } from "@/hooks/use-settings";
import type { StreamLayout } from "@/lib/stream-layout";
import { actionTagLabel } from "@/lib/task-display";
import type { ImagePayload } from "@/lib/task-store";
import { isInTurnToolErrorEvent } from "@/lib/tool-display";
import { clearUserEditImages } from "@/lib/user-edit-images";
import {
  JUMP_IDE_LABEL,
  type Task,
  type TaskEvent,
} from "@/lib/types";

import { AskQuestionsReadonly } from "./ask-questions-readonly";
import { Collapse } from "./collapse";
import { DroppedQueueCard } from "./dropped-queue-card";
import { ErrorCard } from "./error-card";
import { LiveThinkingTail } from "./live-thinking-tail";
import { MemoryReferencesDialog } from "./memory-references-dialog";
import {
  CollapseChevron,
  PROCESS_BODY_RAIL,
  PROCESS_ROW_BUTTON,
} from "./stream-style";
import { UserEditForm } from "./user-edit-form";
import {
  ActionTag,
  DEFAULT_EXPANDED_KINDS,
  EVENT_LABEL,
  extractUserReplyAttachments,
  extractUserReplyImages,
  formatTs,
  renderEventIcon,
  summarize,
} from "./utils";

// Markdown 渲染统一走 @/components/markdown-text（v1.0 迁 Streamdown）——
// 这里 re-export 保持既有 import 路径不变（ask-user-inline / workitem-detail 等仍从本文件拿）
export { MarkdownText } from "@/components/markdown-text";

/** 「引用」选区上限：整篇引进输入框会把草稿撑爆 */
const QUOTE_MAX_LENGTH = 1000;

interface ProcessEventRowProps {
  ev: TaskEvent;
  /** 展开后的正文；缺省 = ev.text（答题回执传人话层文本，见 lib/ask-reply-display） */
  bodyText?: string;
  collapsed: boolean;
  summary: string;
  actionTag?: string;
  isToolCall: boolean;
  isThinking: boolean;
  onToggle: () => void;
}

/**
 * 过程事件行：thinking / tool_call / 普通 info 等低权重事件统一用同一套细行样式（两种会话、两种版式同款）。
 * 事件挂在某个 action 名下就传 actionTag 保留归属（数据驱动：chat 没有 action、事件不带 actionId → 天然不传）。
 */
const ProcessEventRow = ({
  ev,
  bodyText,
  collapsed,
  summary,
  actionTag,
  isToolCall,
  isThinking,
  onToggle,
}: ProcessEventRowProps) => {
  // 进行中的思考（chat-turns 的 attachLiveThinking 合成、带 meta.live）：和落盘后的思考行是
  // 同一个组件、同一个外观，只多一个转圈。落盘事件没有这个标记，转圈随之消失。
  const isLive = isLiveThinkingMeta(ev);
  // 思考耗时：SDK 给的 thinking_duration_ms，mergeAdjacentThinking 已把连续几段累加好。
  // 工具块 / 工作过程组都显示耗时，唯独思考一直没显示（Claude Code / Cursor 都有「Thought for 12s」）
  // 进行中不显示：耗时要等这段思考结束才有；并进已落盘思考行时 meta 里带的还是上一段的耗时，
  // 显示出来会误导
  const thinkingDuration =
    isThinking && !isLive ? formatDurationPrecise(ev.meta?.durationMs) : null;
  return (
  <div className="group/proc">
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={!collapsed}
      className={PROCESS_ROW_BUTTON}
    >
      <CollapseChevron open={!collapsed} />
      <span className="shrink-0 [&_svg]:size-3">
        {renderEventIcon(ev.kind)}
      </span>
      <span className="shrink-0">{EVENT_LABEL[ev.kind]}</span>
      {isLive && (
        <Loader2 className="size-3 shrink-0 animate-spin text-info" />
      )}
      {thinkingDuration && (
        <span className="shrink-0 tabular-nums text-[11px]">
          · {thinkingDuration}
        </span>
      )}
      {actionTag && <ActionTag label={actionTag} />}
      {collapsed && summary && (
        <span className="min-w-0 flex-1 truncate">{summary}</span>
      )}
      <span className="ml-auto shrink-0 text-[11px] tabular-nums opacity-0 transition-opacity group-hover/proc:opacity-100 group-focus-within/proc:opacity-100">
        {formatTs(ev.ts)}
      </span>
    </button>
    {/* 思考落盘 / 工具完成触发自动收起时走高度动画（Collapse 收起期间继续画「展开时」那棵子树——
        进行中的思考是 ~5 行实时窗口、落盘后 body 会换成全文，不冻结的话高度会先暴涨再收） */}
    <Collapse open={!collapsed}>
      <div className={cn("ml-5 mt-1", PROCESS_BODY_RAIL)}>
        {isLive ? (
          // 进行中的思考：固定高度、内容贴底滚动的实时文本区（落盘后换回下面的全文）。
          // 不在折叠行里摘一行：那一行每来一个字就整体左滑一格，没法跟读
          <LiveThinkingTail text={ev.text} />
        ) : (
          <div
            className={cn(
              "wrap-break-word text-xs leading-relaxed text-muted-foreground",
              isToolCall && "break-all font-mono text-[11px]",
              isThinking && "italic",
              // 行动指引类提示常是「一句结论 + 逐条明细」，不保留换行会糊成一团
              ev.meta?.notice === true && "whitespace-pre-wrap",
            )}
          >
            <SearchHighlightText
              ownerId={ev.id}
              field="body"
              text={bodyText ?? ev.text}
            />
          </div>
        )}
      </div>
    </Collapse>
  </div>
  );
};

// V0.13.x「重连中」过程行（自动重连、event-stream 分流层直挂）：
// spinner + warning 文案、同 thinking / 工具调用一档的细行、不可折叠。
// 是否还在转圈看后续事件：出现 reconnected / error / 更新的 reconnecting 后静态显示
export const ReconnectingRow = memo(
  ({ ev, events }: { ev: TaskEvent; events: TaskEvent[] }) => {
    const idx = events.findIndex((e) => e.id === ev.id);
    const settled =
      idx < 0 ||
      events
        .slice(idx + 1)
        .some(
          (e) =>
            e.kind === "error" ||
            (e.kind === "info" &&
              (e.meta?.kind === "reconnected" ||
                e.meta?.kind === "reconnecting")),
        );
    return (
      // 翻篇后整行转中性灰（而不是给 warning 色文字再叠 opacity-60——那会掉到 3:1 以下）
      <div
        className={cn(
          "flex items-center gap-2 px-1.5 py-1 text-xs",
          settled ? "text-muted-foreground" : "text-warning",
        )}
      >
        {settled ? (
          <Plug className="size-3.5 shrink-0" />
        ) : (
          <Loader2 className="size-3.5 shrink-0 animate-spin" />
        )}
        <span>
          <SearchHighlightText ownerId={ev.id} field="body" text={ev.text} />
        </span>
        <span className="text-[11px] tabular-nums text-muted-foreground">
          {formatTs(ev.ts)}
        </span>
      </div>
    );
  },
);
ReconnectingRow.displayName = "ReconnectingRow";

// 压缩过程行（pi compaction_* / Cursor SDK summary-*）：跟重连同档。
// 未结束转圈；后续 done/aborted / error，或 run 已经结束，改为静态。
export const CompactionRow = memo(
  ({
    ev,
    events,
    isRunning,
  }: {
    ev: TaskEvent;
    events: TaskEvent[];
    isRunning: boolean;
  }) => {
    const idx = events.findIndex((e) => e.id === ev.id);
    const settled =
      !isCompactionRunning(ev) ||
      !isRunning ||
      idx < 0 ||
      events
        .slice(idx + 1)
        .some(
          (e) =>
            e.kind === "error" ||
            (isCompactionInfo(e) && e.meta?.status !== "running"),
        );
    return (
      <div
        className={cn(
          "flex items-center gap-2 px-1.5 py-1 text-xs",
          settled ? "text-muted-foreground" : "text-info",
        )}
      >
        {settled ? (
          <Minimize2 className="size-3.5 shrink-0" />
        ) : (
          <Loader2 className="size-3.5 shrink-0 animate-spin" />
        )}
        <span>
          <SearchHighlightText ownerId={ev.id} field="body" text={ev.text} />
        </span>
        <span className="text-[11px] tabular-nums text-muted-foreground">
          {formatTs(ev.ts)}
        </span>
      </div>
    );
  },
);
CompactionRow.displayName = "CompactionRow";

/** 附件体积的人话写法（chip 的 Tooltip 里用）；没有 bytes 返回空串 */
const formatAttachmentBytes = (bytes: number | null | undefined): string => {
  if (bytes == null) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
};

/** 用户消息气泡：w-fit 短句收窄；max-w + min-w-0 + 内层 w-full wrap-anywhere 防长 URL 撑破。
 * 事件流 v2：实心 `bg-secondary` 面、不画边框——旧的 `bg-muted/40` 对页面底色只有 1.03:1
 * （深色 1.08:1），气泡全靠一道 1px 浅边框撑出来、扫一眼几乎看不出哪些是「我说的」；
 * secondary 面对页面底是 1.12:1（浅）/ 1.27:1（深），不依赖边框就能一眼分出两个说话人。 */
const USER_REPLY_BUBBLE =
  "ml-auto w-fit max-w-[85%] min-w-0 rounded-2xl bg-secondary px-4 py-2.5";
const USER_REPLY_TEXT =
  "w-full min-w-0 wrap-anywhere whitespace-pre-wrap text-sm leading-relaxed";
/**
 * 机器人（飞书群）回复的 markdown 正文盒：与 USER_REPLY_TEXT 同宽同字号，但**不能带 whitespace-pre-wrap**
 * （markdown 渲染出的块之间本来就有换行，pre-wrap 会让每段再多出一截空行）。
 * 段落内的单个换行按换行显示（`[&_p]:whitespace-pre-line`）：机器人是按「一行一句」写的，markdown 默认把软换行折成空格会糊成一团；
 * 只加在 p 上——li / blockquote 里 remark 会插进块与块之间的 "\n" 文本节点，加了会多出空行。
 */
const USER_REPLY_MD_TEXT =
  "w-full min-w-0 wrap-anywhere text-sm [&_p]:whitespace-pre-line";
/** 折叠：markdown 里的块不吃 line-clamp，改成限高（8 行 × leading-6 = 12rem）+ 底部渐隐 */
const USER_REPLY_MD_COLLAPSED =
  "max-h-48 overflow-hidden [mask-image:linear-gradient(to_bottom,black_75%,transparent)]";

/** 本地占位气泡——用户消息、跟正式气泡同样右对齐。三种样子（见 lib/chat-pending-display）：
 * - mode="inflight"：刚按下回车、正在把消息交给 SDK → **正式气泡外观**（和落盘后的真气泡
 *   同款几何 / 底色 / 边框，占位 → 真气泡无视觉跳变），不写「发送中…」；
 *   等待由列表末尾的进度行（准备环境… / 正在恢复对话… / 正在发送…）说明
 * - mode="queued"：上一轮还在跑、这条排在后面 → 虚线空心框 + 时钟 + 「排队中…」
 *   （用「空心 vs 实心」表达还没落定，不再整个气泡压 opacity-70——文字叠 70% 透明会掉到 AA 以下）
 * - mode 缺省：发送状态未知（uncertain）→ 旧样式「发送中…」，如实说在等
 * C：hover 出编辑 / 删除，直达队列操作，不用经过 banner 面板（inflight 不给：它不在队列里） */
export const PendingLocalReplyRow = memo(
  ({
    text,
    uncertain,
    mode,
    ownerId,
    itemId,
    onEdit,
    onDelete,
  }: {
    text: string;
    uncertain?: boolean;
    mode?: PendingBubbleMode;
    ownerId: string;
    /** 对应服务端 queue itemId（有它才可编辑 / 删除） */
    itemId?: string;
    onEdit?: (itemId: string, newText: string) => Promise<boolean | void>;
    onDelete?: (itemId: string) => void;
  }) => {
    const [editing, setEditing] = useState(false);
    // 草稿是**原文**（块 + 文字）：编辑框里块拆成卡片、textarea 只放用户的话，保存时拼回原文（见 usePickAwareDraft）
    const [draft, setDraft] = useState(text);
    const [saving, setSaving] = useState(false);
    const pick = usePickAwareDraft(draft, setDraft);
    // 展示用：页面元素块（内置浏览器点选的结果，十几行样板）拆成卡片、正文只剩用户的话——
    // 与落盘后的真气泡同一套画法（PickChipList），占位 → 真气泡不跳变；编辑 / 保存仍走原文（text）
    const shown = useMemo(() => splitPickBlocks(text), [text]);
    const editable = !!itemId && !!onEdit && !uncertain;
    const deletable = !!itemId && !!onDelete && !uncertain;
    // 同步外部文本更新（队列面板改了、气泡跟着变）
    useEffect(() => {
      if (!editing) setDraft(text);
    }, [text, editing]);
    const save = () => {
      const next = pick.finalText;
      if (!next || !itemId || !onEdit) return;
      if (next === text) {
        setEditing(false);
        return;
      }
      setSaving(true);
      void Promise.resolve(onEdit(itemId, next))
        .then((ok) => {
          if (ok === false) return;
          setEditing(false);
        })
        .finally(() => setSaving(false));
    };
    // 只发了卡片、没写字：不留一个空文字块（会多出一截空白）
    const showWords = shown.text.length > 0 || shown.blocks.length === 0;
    if (mode === "inflight") {
      return (
        <div className={USER_REPLY_BUBBLE}>
          <PickChipList
            blocks={shown.blocks}
            side="bottom"
            chipClassName="bg-background"
            className={shown.text ? "mb-2" : undefined}
          />
          {showWords && (
            <div className={USER_REPLY_TEXT}>
              <SearchHighlightText ownerId={ownerId} field="extra0" text={shown.text} />
            </div>
          )}
        </div>
      );
    }
    return (
      <div className="group ml-auto flex w-fit max-w-[85%] min-w-0 items-start gap-2 rounded-2xl border border-dashed border-border px-4 py-2.5">
        <Clock className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
        <div className={cn(USER_REPLY_TEXT, "flex-1 text-muted-foreground")}>
          <span className="mb-0.5 flex items-center gap-2 text-[11px] tracking-wide">
            <span>{mode === "queued" ? "排队中…" : "发送中…"}</span>
            {!uncertain && (editable || deletable) && (
              // opacity 显隐而不是 hidden：hidden 的按钮 Tab 聚焦不到，键盘用户永远调不出；
              // 同时占位固定、hover 时气泡高度不再抖一下
              <span className="ml-auto inline-flex items-center gap-0.5 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
                {editable && (
                  <Tooltip content="编辑这条排队消息">
                    <button
                      type="button"
                      aria-label="编辑排队消息"
                      onClick={() => {
                        setDraft(text);
                        setEditing(true);
                      }}
                      className="flex size-5 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
                    >
                      <PencilLine className="size-3" />
                    </button>
                  </Tooltip>
                )}
                {deletable && (
                  <Tooltip content="从队列删除">
                    <button
                      type="button"
                      aria-label="删除排队消息"
                      onClick={() => onDelete?.(itemId!)}
                      className="flex size-5 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-destructive"
                    >
                      <Ban className="size-3" />
                    </button>
                  </Tooltip>
                )}
              </span>
            )}
          </span>
          {editing ? (
            <span className="block">
              <PickChipList
                blocks={pick.blocks}
                onRemove={saving ? undefined : pick.removeBlock}
                side="bottom"
                chipClassName="bg-background"
                className="mb-1.5"
              />
              <Textarea
                ref={pick.textareaRef}
                value={pick.words}
                onChange={(e) => pick.onWordsChange(e.target.value)}
                rows={2}
                autoFocus
                disabled={saving}
                onKeyDown={(e) => {
                  // 输入法选词期间的 Enter / Esc 归输入法：Enter 是「选定候选词」不是保存，
                  // Esc 是「取消组合」不是放弃编辑（误判会把没打完的消息直接存走 / 丢掉）
                  if (isImeComposing(e)) return;
                  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault();
                    save();
                  }
                  if (e.key === "Escape") {
                    setEditing(false);
                    setDraft(text);
                  }
                }}
                className="w-full resize-none text-xs"
              />
              <span className="mt-1 flex justify-end gap-1">
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={saving}
                  onClick={() => {
                    setEditing(false);
                    setDraft(text);
                  }}
                >
                  取消
                </Button>
                <Button size="xs" disabled={saving || !pick.hasContent} onClick={save}>
                  {saving ? "保存中…" : "保存"}
                </Button>
              </span>
            </span>
          ) : (
            <>
              <PickChipList
                blocks={shown.blocks}
                side="bottom"
                chipClassName="bg-background"
                className={shown.text ? "mb-1.5" : undefined}
              />
              {showWords && (
                <SearchHighlightText ownerId={ownerId} field="extra0" text={shown.text} />
              )}
            </>
          )}
        </div>
      </div>
    );
  },
);
PendingLocalReplyRow.displayName = "PendingLocalReplyRow";

const EventRowImpl = ({
  ev,
  taskId,
  task,
  layout,
  onResend,
  onEditInPlace,
  onRegenerate,
  onRewind,
  rewindingEventId,
  onQuote,
  runActive = false,
  streaming = false,
}: {
  ev: TaskEvent;
  taskId: string;
  task: Task;
  /**
   * 版式（以呈现为主：字号档 / 回复元信息头与折叠 / `ask_user_reply` 的画法——**不是纯视觉**，行为面见 docs/conversation-core.md §3「版式也管的几件事」）。
   * 必填：调用方得说清楚自己要哪种外观，没有「默认长得像谁」。
   * 功能（能不能分享 / 回退 / 带 action 归属标）一概不看它——那些看 task / 容器传下来的回调，
   * 以免「chat 版式」「task 版式」在别处被当成会话形态用，又长出一份只有 chat 有的功能。
   */
  layout: StreamLayout;
  // v1.0：「最后一条用户消息」的重发 / 原地编辑（手动停止 / 断网后想改一下重说）——chat / task 同一份动作
  //（经 hooks/use-reply-actions；容器没给 / 不能发消息时不传）。
  // hover 出两个 icon：↻ 原样重发、✎ 原地编辑后发；都是「发一条新消息到末尾」（架构是
  // 持久会话 append-only、做不了 ChatGPT 那种 fork 截断）；只有最后一条用户消息才传（父组件把关）。
  // 〔更新〕带回退能力的形态（登记表 `rewind`，目前只有 chat）另有 onEditInPlace（下）：
  // 编辑任意一条、替换这条及之后的对话；本 prop 只剩「原样重发」与没接 onEditInPlace 时的旧编辑语义
  // 第二参 sourceEv：重发时带回原 meta.images / attachments（批 B）
  // 返回 false = 发送失败（编辑态保持）；true / void = 成功可关编辑
  // 第三参 images：只有编辑框发送才传（用户在编辑框里增删后的最终这一组、可为空数组）；
  // 「原样重发」不传 = 照 sourceEv 的原图回读
  onResend?: (
    text: string,
    sourceEv?: TaskEvent,
    images?: ImagePayload[],
  ) => boolean | void | Promise<boolean | void>;
  /**
   * 任意一条用户消息的「原地编辑」（Codex / Cursor IDE 式；只有带回退能力的形态才有——登记表 `rewind`，目前只有 chat）：
   * 编辑后这条消息及之后的对话被
   * 替换、从这里重新跑（父组件负责 确认 → 停当前回复 → 回退 → 发送）。
   * 传了它：编辑入口对每条用户消息都出现、编辑态的「发送」走它；没传：退回 onResend 的旧语义
   * （只有最后一条、编辑后作为新消息追加到末尾、原消息保留）。
   * 第三参 images = 编辑框里最终要带的图（含用户新贴的、不含用户删掉的）。
   * 返回 false = 没成功（编辑态保持）；true / void = 成功。
   */
  onEditInPlace?: (
    text: string,
    sourceEv?: TaskEvent,
    images?: ImagePayload[],
  ) => boolean | void | Promise<boolean | void>;
  // 「最后一条 AI 回复」的重新生成（chat / task 同一份）：等价于把最后一条用户消息原样再发一遍
  // （append-only、历史保留、不做 fork）；父组件只给最后一条 assistant 传、内部复用 handleResend
  onRegenerate?: () => void | Promise<void>;
  /** checkpoint 回退（登记表 `rewind`，目前只有 chat）：仅 checkpointed user_reply + 非 running 时传 */
  onRewind?: (eventId: string) => void;
  /**
   * 正在回退的用户消息 id（回退 / 编辑回退进行中；null / 不传 = 没有回退在飞）。
   * 命中本行 → 「回退到这里」转圈；有任何回退在飞 → 所有行的该按钮禁用（V7-05：回退要几秒、再点只会换来
   * 服务端「已有回退在进行中」）。
   */
  rewindingEventId?: string | null;
  /**
   * 「引用追问」（chat / task 同一份）：选中 AI 回复一段文字后点浮动「引用」——把选区文本回传给父、
   * 由输入区前置成 markdown blockquote 写进 draft（零服务端改动）。
   * 容器能发消息时父才传；本组件只在 assistant 分支启用选中检测。
   */
  onQuote?: (text: string) => void;
  /** agent 正在跑：隐藏回退按钮 */
  runActive?: boolean;
  /**
   * 这条 AI 回复还在流式吐字（event-stream 用合成的 assistant_message 事件 + 本标记渲染流式项）。
   *
   * 流式项和定稿事件**走同一个组件、同一套外壳**，定稿事件通过 Virtuoso key 接管流式项
   * （lib/stream-handoff）——定稿那一刻只是 `streaming` true → false、`ev` 换成真事件，
   * EventRow / MarkdownText 不卸载 / 不重挂、头部高度不变；正文里 Streamdown 恒用 streaming 模式
   * （不切 static，否则内部整棵 Block 重挂，见 lib/streamdown-options 的 resolveStreamdownMode）。
   * 老做法是流式项用一个独立的占位组件、定稿时整段重挂载，表现就是「吐完字抖一下」。
   * 只在 assistant_message 分支生效；流式期间：不挂 hover 动作条（复制半截没意义）、
   * 不挂选区引用、panel 版式的回复头不可折叠（强制展开）。
   */
  streaming?: boolean;
}) => {
  const action = ev.actionId
    ? task.actions.find((a) => a.id === ev.actionId)
    : undefined;
  const markdownBaseDir = action?.cwd ?? task.workCwd;

  // 答题回执给人看的文本（第二轮 review V12-01）：ev.text 是写给 agent 的协议文本
  // （开头字面 `[ASK_USER_REPLY]`、「稍后再补充」是一整段对 AI 的指令），展示层只读结构化的 meta.answers。
  // 只有回执事件才去找配对的提问（题目用来拼「Qn: 问题」）；其它事件 O(1) 返回 null
  const askReplyView = useMemo(() => {
    if (ev.kind !== "ask_user_reply") return null;
    const askId = typeof ev.meta?.askId === "string" ? ev.meta.askId : "";
    const req = askId
      ? task.events.find(
          (e) => e.kind === "ask_user_request" && e.meta?.askId === askId,
        )
      : undefined;
    const questions = req ? extractAskQuestions(req.meta) : undefined;
    return {
      text: askReplyDisplayText(ev, questions),
      summary: askReplyDisplaySummary(ev, questions),
    };
  }, [ev, task.events]);
  // 过程行 / panel 版式卡片正文：回执用人话层，其余原样 ev.text
  const bodyText = askReplyView?.text ?? ev.text;

  // 原地编辑态（仅用户消息 + 容器给了 onResend 时有意义；chat / task 同一份）：
  // editing=进入编辑、editDraft=编辑草稿（进入时用原文初始化）。
  // 进 useRowViewState（R4-05）：Virtuoso 的 increaseViewportBy.top = 0，编辑行一滚出上沿就卸载，
  // 原来的 useState 会把用户已敲的字连同编辑态一起丢掉（且无提示）。只有用户消息有编辑入口，
  // 其它事件行传 null key = 不读不写存档（不让每个事件行都往 LRU 里塞两条）。
  const editKeys =
    ev.kind === "user_reply" ? userEditViewKeys(taskId, ev.id) : null;
  const [editing, setEditing] = useRowViewState<boolean>(
    editKeys?.editing ?? null,
    false,
  );
  const [editDraft, setEditDraft] = useRowViewState<string>(
    editKeys?.draft ?? null,
    "",
  );
  // 只有「点编辑按钮进入」才自动聚焦；卸载后重挂恢复编辑态不能抢焦点（会把正在滚动的人拽回编辑框）
  const autoFocusEditRef = useRef(false);
  const closeEdit = () => {
    autoFocusEditRef.current = false;
    setEditing(false);
    setEditDraft("");
    // 编辑框里的图（快照 + 「用户全删了」标记）一并清掉：下次再点编辑从原消息的图重新开始
    clearUserEditImages(taskId, ev.id);
  };
  // 超长用户消息折叠展开态（Codex「显示更多」同款）：组件内 state、默认折叠
  const [userExpanded, setUserExpanded] = useState(false);
  // 编辑 / 重发飞行锁（防连点；失败时保持 editing）
  const [editSubmitting, setEditSubmitting] = useState(false);
  const resendLockRef = useRef(false);
  // 选中 AI 正文 → 浮「引用」；与产物面板的「选中 → 分享到群」共用公共件
  // containerRef 挂在 AI 回复容器上（已 relative），按钮相对它定位
  const {
    containerRef: assistantContainerRef,
    selection: quoteSelection,
    onMouseUp: onAssistantMouseUp,
    clear: clearQuoteSelection,
  } = useSelectionFloat({ enabled: !!onQuote, maxLength: QUOTE_MAX_LENGTH });
  // 分享到需求群：飞行中 spinner 防双击
  // guideDialog = bot 不在群时的手动添加引导（平时是 null、只在两个能分享的分支里渲染）
  const { runShare, guideDialog } = useShareToGroup();
  // 本轮参考了记忆时，消息操作栏按需提供「查看依据」
  const memoryTurnId =
    typeof ev.meta?.memoryTurnId === "string" && ev.meta.memoryTurnId.length > 0
      ? ev.meta.memoryTurnId
      : null;
  const [memoryRefsOpen, setMemoryRefsOpen] = useState(false);
  // 「分享到需求群」要不要出：看这个会话有没有需求群入口（task 恒有、chat 只有绑了飞书链接才有），
  // 判定收口在 lib/lightweight-task 的 hasRequirementGroupEntry——不看版式。
  const canShareToGroup = hasRequirementGroupEntry(task);
  // action 归属标：只有挂在某个 action 名下的事件才有（chat 没有 action 体系、事件不带 actionId → 天然为空）
  const actionTag = action ? actionTagLabel(action) : undefined;
  const [sharingMessage, setSharingMessage] = useState(false);

  const handleShareAssistant = async () => {
    if (sharingMessage || !ev.text.trim()) return;
    setSharingMessage(true);
    try {
      await runShare(taskId, { kind: "message", content: ev.text });
    } finally {
      setSharingMessage(false);
    }
  };

  // 编辑入口：优先原地编辑（任意一条用户消息）；没有就退回「编辑后追加」（只有最后一条）
  const editHandler = onEditInPlace ?? onResend;

  // 入口消失（新消息到来 / 不可发送）时退出编辑态、防 stale 草稿残留。
  // 只在真处于编辑态时才写：setter 会落存档，没在编辑的行（绝大多数）挂载时不该白写一条
  useEffect(() => {
    if (!editHandler && editing) {
      autoFocusEditRef.current = false;
      setEditing(false);
      setEditDraft("");
      clearUserEditImages(taskId, ev.id);
    }
  }, [editHandler, editing, setEditing, setEditDraft, taskId, ev.id]);

  const runHandler = async (
    handler: typeof onResend,
    text: string,
    sourceEv?: TaskEvent,
    images?: ImagePayload[],
  ): Promise<boolean> => {
    if (!handler || resendLockRef.current) return false;
    resendLockRef.current = true;
    try {
      const result = await handler(text, sourceEv, images);
      return result !== false;
    } finally {
      resendLockRef.current = false;
    }
  };
  const runResend = (text: string, sourceEv?: TaskEvent) =>
    runHandler(onResend, text, sourceEv);
  const runEdit = (text: string, sourceEv: TaskEvent, images: ImagePayload[]) =>
    runHandler(editHandler, text, sourceEv, images);

  // 附件 chip 的跳转 IDE（设置页可切 Cursor / IDEA）
  const jumpIde = useJumpIde();
  const isUser = ev.kind === "user_reply";
  // ask_user_reply（弹窗答题）也可能带每题贴的图、meta.images 形状跟 user_reply 一致、
  // 共用同一套缩略图渲染（V0.8.3）。attachments 仍只 user_reply 有、不放宽。
  const hasImageMeta = isUser || ev.kind === "ask_user_reply";
  const isAssistant = ev.kind === "assistant_message";
  const isThinking = ev.kind === "thinking";
  const isToolCall = ev.kind === "tool_call";
  const isAwaitingAck = ev.meta?.awaitingAck === true;
  // 需要用户看见并照做的系统提示（如 wk 门禁「跳过了、去设置页配文档仓」）：
  // 普通 info 会被压成一行 truncate 灰字、行动指引全被吃掉，这类走默认展开的可见形态
  const isNotice = ev.meta?.notice === true;
  // checkpointed：可回退到这条用户消息（回退能力由容器经 onRewind 提供：没传 = 这种会话没有回退）
  const canRewind =
    isUser &&
    ev.meta?.checkpointed === true &&
    !!onRewind &&
    !runActive;
  // panel 版式降权只看默认折叠规则：过程类降噪，HITL / 失败 / 核心对话保持可见。
  const isDefaultVisible =
    DEFAULT_EXPANDED_KINDS.has(ev.kind) || isAwaitingAck || isNotice;
  // markdown 渲染只给 AI 回复（见上面 isAssistant 分支）：user_reply 是用户原文、走纯文本
  // （用户输入里的 `*` / `#` / 反引号不该被渲染掉）；thinking / tool_call / info / error 也是纯文本
  // （结构化输出 / 错误消息，markdown 反而碍事）

  const handleCopyAssistant = async () => {
    try {
      await navigator.clipboard.writeText(ev.text);
      toast.success("已复制");
    } catch {
      toast.error("复制失败");
    }
  };

  // user_reply 才解 meta.images / meta.attachments、其他 kind 一律空
  // 避免每行都跑一遍 extract
  const images = useMemo(
    () => (hasImageMeta ? extractUserReplyImages(ev.meta) : []),
    [hasImageMeta, ev.meta],
  );
  const attachments = useMemo(
    () => (isUser ? extractUserReplyAttachments(ev.meta) : []),
    [isUser, ev.meta],
  );

  // 同组附图（lightbox 内左右切换整组）：缩略图 / 大图同源（uploads 静态文件）、title 带文件名 + 大小
  const imageGroup = useMemo<PreviewImage[]>(
    () =>
      images.map((img) => {
        const url = `/api/tasks/${taskId}/uploads/${pathBasename(img.absPath)}`;
        const sizeKb = img.bytes > 0 ? (img.bytes / 1024).toFixed(1) : "?";
        return {
          src: url,
          alt: img.filename ?? "附图",
          title: `${img.filename ?? pathBasename(img.absPath)} · ${sizeKb} KB`,
        };
      }),
    [images, taskId],
  );

  // 折叠状态：所有事件都可折叠、默认值由 DEFAULT_EXPANDED_KINDS 决定
  // - assistant_message / user_reply：默认展开（用户主要看的就是这俩）
  // - info 里带 meta.awaitingAck 的「Action 产出完成、等待 ack」里程碑事件也默认展开（用户要 ack）
  // - 其他：默认折叠（避免 thinking / tool_call 刷屏）
  // 组件内 state、用户手动切换后保持（不会被新事件刷掉）
  //
  // 状态 = 用户手动选择（manualCollapsed）优先；没动过就用「自动态」：
  //  - 进行中的思考（attachLiveThinking 合成、meta.live）自动展开成实时文本区——
  //    它存在的意义就是让人看到它正在想什么，折叠成一行摘要会逐字左滑、没法跟读；
  //  - 其余用「首次渲染时锁定」的默认值（initialCollapsed，与原来 useState(defaultCollapsed) 同义：
  //    之后 isDefaultVisible 怎么变都不重算，免得把用户的阅读状态刷掉）。
  // 落盘那一刻同 id 的思考行是同一个节点：live 标记没了 → 自动态回到默认折叠；
  // 用户手动点开 / 收起过的保持他的选择（manualCollapsed 不随 live 变化）。
  const defaultCollapsed = !isDefaultVisible;
  const [initialCollapsed] = useState(defaultCollapsed);
  // 手动选择进存档（V2-05）：行被虚拟列表卸载再滚回来不回到默认折叠
  const [manualCollapsed, setManualCollapsed] = useRowViewState<boolean | null>(
    eventRowViewKey(taskId, ev.id, ROW_VIEW_FIELD.eventManualCollapsed),
    null,
  );
  const isLiveRow = isLiveThinkingMeta(ev);
  const autoCollapsed = autoEventCollapsed(isLiveRow, initialCollapsed);
  const collapsed = manualCollapsed ?? autoCollapsed;
  const hasSearchHit = useOwnerHasSearchHit(ev.id);

  useEffect(() => {
    if (hasSearchHit) setManualCollapsed(false);
    // useRowViewState 的 setter 引用恒稳定，列进依赖不会多触发
  }, [hasSearchHit, setManualCollapsed]);

  useEffect(() => {
    if (hasSearchHit) setUserExpanded(true);
  }, [hasSearchHit]);

  const handleToggle = () =>
    setManualCollapsed((m) => toggleEventCollapsed(m, autoCollapsed));

  // 折叠态文本：摘要、不让超长
  // 展开态：原样 ev.text
  // 进行中的思考没有摘要：它默认展开成实时文本区；用户手动收起时，状态行已经在说「思考中 · 12s」，
  // 折叠行里再摘一句就是上下重复（2026-10-12 用户截图），而且那一句每个新字都在变
  const summary = isLiveRow
    ? ""
    : summarize(askReplyView?.summary ?? ev.text);
  const processRow = (
    <ProcessEventRow
      ev={ev}
      bodyText={bodyText}
      collapsed={collapsed}
      summary={summary}
      actionTag={actionTag}
      isToolCall={isToolCall}
      isThinking={isThinking}
      onToggle={handleToggle}
    />
  );

  // 错误：centered / panel 两种版式共用同一张 destructive 卡（原始诊断 meta.detail、复制、当轮重试都在卡里）。
  // 只给「整轮崩溃」（断网 / key / run 挂死）。回合内工具失败带 meta.callId，不画红卡、不给重试——
  // mergeToolDisplayEvents 已丢掉；这里再挡一层，避免漏网。
  // error 已不进「工作过程」组（见 lib/chat-turns.ts 的 MEMBER_KINDS）——run 一结束整组
  // 自动收起、用户正在读的错误会啪一下消失，这是它必须独立平铺的原因。
  if (ev.kind === "error") {
    if (isInTurnToolErrorEvent(ev)) return null;
    return (
      <ErrorCard
        ev={ev}
        events={task.events}
        runActive={runActive}
        eventsTruncated={task.eventsTruncated}
        // 会话形态 + 工作目录：上下文超长时 chat 给「开新对话」（带上当前目录）、task 只建议换模型
        mode={conversationKindOf(task)}
        repoPaths={task.repoPaths}
        // action 归属标（跟其它行一致、知道是哪个 action 挂的）
        actionTag={actionTag}
      />
    );
  }

  // 排队消息被丢（run 出错 / 会话关闭清队）：服务端把完整文本放在 meta.droppedTexts（V3-05）。
  // 以前这条 info 只会被压成一行 11px 灰色细线、用户得自己回想发过什么；有文本就画成「未送达」卡
  //（完整展示 + 复制 + 放回输入框）。在 centered / panel 分叉之前分流、两种版式共用。
  const droppedTexts = ev.kind === "info" ? extractDroppedTexts(ev.meta) : [];
  // 纯图片 / 文件的排队条没有文字、只有附件占位（Q6-04）：同样画卡，别退回一行灰字
  const droppedAttachments = ev.kind === "info" ? extractDroppedAttachments(ev.meta) : [];
  if (droppedTexts.length > 0 || droppedAttachments.length > 0) {
    return (
      <DroppedQueueCard
        ev={ev}
        texts={droppedTexts}
        attachments={droppedAttachments}
        actionTag={actionTag}
      />
    );
  }
  if (ev.meta?.subkind === "computer_capture" && typeof ev.meta?.url === "string") {
    return (
      <div className="my-1.5 flex items-start gap-2.5 rounded-lg border border-border/60 bg-muted/30 px-3 py-2 text-xs">
        <ImageThumb
          src={ev.meta.url}
          alt={ev.text || "桌面截图"}
          title={ev.text || "桌面截图"}
          className="size-24 shrink-0"
        />
        <div className="min-w-0 flex-1 space-y-1 pt-0.5">
          <div className="font-medium text-foreground">{ev.text || "桌面截图"}</div>
          <div className="text-[11px] text-muted-foreground">{formatTs(ev.ts)}</div>
        </div>
      </div>
    );
  }

  // AI 回复的 hover 动作条：centered / panel 两种版式共用同一份定义（视觉契约在 MessageActionBar）。
  // onRegenerate 只给最后一条 AI 回复（chat / task 同一份，见 event-stream 的 onRegenerate 接线）；
  // 「分享到需求群」只在有飞书需求群入口时才出（数据驱动，不看版式）。
  const handlePromoteToTask = (rawText: string) => {
    const clean = rawText.trim();
    if (!clean) return;
    const firstLine = clean.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim() ?? clean;
    const title = firstLine.replace(/^[#*>-]+\s*/, "").slice(0, 40);
    const q = new URLSearchParams({
      name: title,
      draft: clean.slice(0, 600),
    });
    if (typeof window !== "undefined") {
      window.location.assign(`/workitems/new?${q.toString()}`);
    }
  };

  const assistantActions: MessageActionInput[] = [
    {
      key: "copy",
      icon: <Copy className="size-3" />,
      label: "复制原文",
      onClick: () => void handleCopyAssistant(),
    },
    ev.text.trim().length > 0 && {
      key: "promote-task",
      icon: <ListPlus className="size-3" />,
      label: "整理为任务",
      onClick: () => handlePromoteToTask(ev.text),
    },
    canShareToGroup && {
      key: "share",
      icon: <Share2 className="size-3" />,
      label: "分享到需求群",
      onClick: () => void handleShareAssistant(),
      disabled: !ev.text.trim(),
      busy: sharingMessage,
    },
    Boolean(memoryTurnId) && {
      key: "memory-refs",
      icon: <BookOpen className="size-3" />,
      label: "查看依据",
      onClick: () => setMemoryRefsOpen(true),
    },
    onRegenerate && {
      key: "regenerate",
      icon: <RotateCcw className="size-3" />,
      label: "重新生成回答",
      // 防连点走父组件 handleResend 的 resendLockRef（与用户消息「重发」同锁）
      onClick: () => void onRegenerate(),
    },
  ];

  // ---------- chat 形态（V0.7.11）----------
  // 设计参照 Cursor agent window：
  //   - AI 回复：无容器平铺、prose 直接落在页面底色上（对话主体、最大可读性）
  //   - 用户消息：右对齐实心气泡、附件随块内显示
  //   - thinking / tool_call / info：单行细条目（小图标 + 摘要 + 时间）、点击展开、
  //     视觉权重压到最低——过程可查但不抢戏
  //
  // 事件流 v2：AI 回复 / 用户消息这两种「对话类」事件 centered（chat）与 panel（task 右栏）共用下面这一段
  // （用户拍板「task 和 chat 保持一致」）。panel 只在它们上面多一行元信息（action 归属标 + 时间）：
  // task 事件流是按 action 分段的日志，没有 chat 那种回合分隔胶囊，归属与时间得挂在消息自己身上。
  // 此前 task 里这两种消息是带边框 / 图标 / chevron 的整张卡，同一条消息在两个面里长得完全两样。
  // 注意：进到这个块的 panel 事件一定是 assistant / user（下面两个分支都 return），
  // 块尾那些 centered 专属分支（ask 答题缩略图 / info 细线）对 panel 不可达，也不能让它可达——
  // panel 的 info / ask_user_reply 仍走 processRow / 下方的回执卡。
  if (layout === "centered" || isAssistant || isUser) {
    // panel 版式：AI 回复上多一行元信息头（action 归属标 + 时间 + 折叠），别的事件走下面的卡片行
    const isPanel = layout === "panel";
    // AI 回复：平铺 prose、hover 出「复制」；最后一条还可「重新生成」（与复制并排）
    // 字号略大于过程行、长文可读性优先
    if (isAssistant) {
      // panel 的折叠头：task 里 AI 回复可手动收起（默认展开）——长计划 / 长汇报收成一行摘要，
      // 纵览事件流时不用一路滚过去。chat 没有这个头：对话正文永远展开
      // 流式中强制展开：流式头不可折叠，用户之前手动收起过的同 id 行不会存在（流式项 id 是新的）
      const showBody = !isPanel || !collapsed || streaming;
      // MediaMessageScope：这条回复里的音视频自动成一个对比组，定稿后在正文后挂媒体条（卡片）。
      // 包装层恒存在，流式 → 定稿时 MarkdownText 不会被重挂
      const assistantBody = (
        <MediaMessageScope text={ev.text} baseDir={markdownBaseDir} streaming={streaming}>
          <MarkdownText
            size={isPanel ? "default" : "reply"}
            text={ev.text}
            streaming={streaming}
            baseDir={markdownBaseDir}
          />
        </MediaMessageScope>
      );
      return (
        <div
          ref={assistantContainerRef}
          className={cn(
            MESSAGE_ACTION_HOST,
            // centered 宽列 15px / 28px；panel 右栏窄 14px / 24px（流式占位同档，收尾不跳）
            isPanel ? MARKDOWN_PANEL_REPLY_TEXT : MARKDOWN_REPLY_TEXT,
          )}
          onMouseUp={streaming ? undefined : onAssistantMouseUp}
        >
          {isPanel &&
            (streaming ? (
              // 流式头：跟下面定稿头同一套盒子（h-7 / 圆角 / 内边距 / 下沿距），只是不可点、转圈代替箭头。
              // 两个头高度必须一致——定稿时它们是同一个节点原地切换，高度差 = 吐完字整段往下顶一截
              <div className="mb-0.5 flex h-7 w-full min-w-0 items-center gap-1.5 rounded-md px-1.5 text-left text-xs text-muted-foreground">
                <Loader2 className="size-3 shrink-0 animate-spin text-info" />
                <span>AI 回复中…</span>
              </div>
            ) : (
              <button
                type="button"
                onClick={handleToggle}
                aria-expanded={!collapsed}
                className={cn(PROCESS_ROW_BUTTON, "mb-0.5 h-7 py-0")}
              >
                <CollapseChevron open={!collapsed} />
                {action && (
                  <ActionTag label={actionTagLabel(action)} />
                )}
                <span className="shrink-0 text-[11px] tabular-nums">
                  {formatTs(ev.ts)}
                </span>
                {collapsed && summary && (
                  <span className="min-w-0 flex-1 truncate">{summary}</span>
                )}
              </button>
            ))}
          {/* 流式中不挂 hover 动作条（复制半截没意义）和选区引用；定稿后原地出现（动作条是 absolute、不占高度） */}
          {showBody && !streaming && (
            <>
              <MessageActionBar actions={assistantActions} />
              {/* 选区浮动「引用」：定位 / 样式 / 防选区塌陷都在公共件里 */}
              {quoteSelection && onQuote && (
                <SelectionFloatButton
                  state={quoteSelection}
                  label="引用"
                  icon={<Quote className="size-3" />}
                  onTrigger={(text) => {
                    onQuote(text);
                    clearQuoteSelection(true);
                  }}
                />
              )}
            </>
          )}
          {/* 正文：流式 / 定稿是同一个 MarkdownText 实例、只切 streaming。注意这只保证 MarkdownText 不重挂；
              Streamdown 内部 mode 一换（streaming → static）整棵 Block 照样卸载重挂，所以 MarkdownText 对流式过的
              实例恒用 mode="streaming"、靠 isAnimating / parseIncompleteMarkdown 表达定稿（lib/streamdown-options）。
              panel 版式的手动折叠走高度动画；centered 正文永远展开、不套 Collapse（少两层 DOM） */}
          {isPanel ? (
            <Collapse open={showBody}>{assistantBody}</Collapse>
          ) : (
            assistantBody
          )}
          {guideDialog}
          {memoryTurnId && memoryRefsOpen && (
            <MemoryReferencesDialog
              turnId={memoryTurnId}
              open={memoryRefsOpen}
              onOpenChange={setMemoryRefsOpen}
            />
          )}
        </div>
      );
    }
    // 用户消息：右对齐实心气泡 + 附件；最后一条 hover 右上角出「重发 / 编辑」两 icon（v1.0）
    if (isUser) {
      // 原地编辑态：气泡整体换成 textarea + 取消 / 发送（对齐 ChatGPT / Claude 的编辑交互；
      // 语义是「编辑后作为新消息发到末尾」、原消息保留、不是 fork；
      // 〔更新〕父组件传了 onEditInPlace 时改为「替换这条及之后的对话」，见 editHandler）
      if (editing && editHandler) {
        // 编辑框（正文 + 图片的增删）在 user-edit-form：图片读 / 存 / 发的细节都在那边，
        // 这里只管飞行锁与「发成功才关编辑态」
        const submitEdit = (text: string, images: ImagePayload[]) => {
          if (editSubmitting) return;
          setEditSubmitting(true);
          void (async () => {
            try {
              const ok = await runEdit(text, ev, images);
              if (ok) closeEdit();
            } finally {
              setEditSubmitting(false);
            }
          })();
        };
        return (
          <UserEditForm
            key={ev.id}
            taskId={taskId}
            ev={ev}
            draft={editDraft}
            onDraftChange={setEditDraft}
            autoFocus={autoFocusEditRef.current}
            submitting={editSubmitting}
            imagesClearedKey={editKeys?.imagesCleared ?? null}
            onCancel={closeEdit}
            onSubmit={submitEdit}
          />
        );
      }
      // 折叠判定纯逻辑在 lib/chat-stream-display（可单测）；行数阈值与 line-clamp-8 对应
      // 飞书群里属主自己的消息（source=feishu_group）：喂给 agent 的内部前缀
      // （`[群消息·来自 X]` / 全角托办回执头）不是写给人看的，展示去噪正文 + 发言人名。
      // 只改展示：重发 / 编辑仍用原 ev.text（前缀是给 agent 的上下文，原样重发语义才对）。
      const isGroupMsg = ev.meta?.source === "feishu_group";
      // 并入同会话的群成员（非宿主）的话：不是属主说的——不给「原样重发 / 编辑」（重发 = 以属主身份把别人的话再说一遍）
      const isNonOwnerGroupMsg = isGroupMsg && ev.meta?.groupNonOwnerTurn === true;
      const groupSender =
        isGroupMsg && typeof ev.meta?.groupSender === "string"
          ? ev.meta.groupSender.trim()
          : "";
      // 定时触发（AI 之前用 schedule 工具给自己设的、到点系统发回来的那条）：不是用户说的话。
      // ev.text 是给 AI 看的整段样板（[SCHEDULE_FIRED …] + 处理要点），展示只放「定时触发 · 标题」徽标 +
      // AI 当时留给自己的话（meta.scheduleMessage）；不给重发 / 编辑（重发出去就成了用户冒充系统）
      const isScheduleMsg = isScheduleUserReply(ev);
      const scheduleTitle =
        isScheduleMsg && typeof ev.meta?.scheduleTitle === "string"
          ? ev.meta.scheduleTitle.trim()
          : "";
      const scheduleSeq =
        isScheduleMsg &&
        ev.meta?.scheduleKind === "every" &&
        typeof ev.meta?.scheduleSeq === "number"
          ? ev.meta.scheduleSeq
          : null;
      // 展示文本与粘顶轮次头同一份判定（userReplyBody 与 userReplyDisplayText 同源）。
      // 页面元素块（内置浏览器点选的结果，十几行「摘自网页」样板）抽出来画成卡片，正文只剩用户自己写的话，折叠判定也只算正文
      const { text: displayText, blocks: pickBlocks } = userReplyBody(ev);
      const userCollapsible = shouldCollapseUserMessage(displayText);
      // 飞书群里机器人发来的按 markdown 渲染（真人 / 自己输入的 / 定时触发的仍是纯文本）
      const userMarkdown = isMarkdownUserReply(ev);
      const bubble = (
        // 右对齐收窄块（Codex 风、A1）：ml-auto + max-w 85%；min-w-0 + wrap-anywhere 防长 URL 撑破
        <div className={cn(MESSAGE_ACTION_HOST, USER_REPLY_BUBBLE)}>
          <MessageActionBar
            actions={[
              canRewind && {
                key: "rewind",
                icon: <RotateCcw className="size-3" />,
                label: "回退到这里",
                text: "回退到这里",
                onClick: () => onRewind?.(ev.id),
                // 回退进行中：本行转圈、其余行禁用（V7-05）
                busy: rewindingEventId === ev.id,
                disabled: !!rewindingEventId,
              },
              onResend &&
                !isScheduleMsg &&
                !isNonOwnerGroupMsg && {
                key: "resend",
                icon: <RotateCcw className="size-3" />,
                label: "原样重发这条消息",
                onClick: () => void runResend(ev.text, ev),
              },
              editHandler &&
                !isScheduleMsg &&
                !isNonOwnerGroupMsg && {
                key: "edit",
                icon: <PencilLine className="size-3" />,
                label: onEditInPlace
                  ? "编辑（之后的对话会被替换）"
                  : "编辑后重发（原消息保留）",
                onClick: () => {
                  autoFocusEditRef.current = true;
                  setEditDraft(ev.text);
                  setEditing(true);
                },
              },
              !isScheduleMsg &&
                displayText.trim().length > 0 && {
                key: "promote-task",
                icon: <ListPlus className="size-3" />,
                label: "整理为任务",
                onClick: () => handlePromoteToTask(displayText),
              },
            ]}
          />
          {/* 飞书桥接来的消息带来源标（方案决策 #1 回显细节：一眼区分「在外面发的」）
              带 info 蓝底衬（2026-07-20 用户反馈灰字太弱） */}
          {ev.meta?.source === "feishu" && (
            <div className="mb-1.5">
              <span className="inline-flex items-center gap-1 rounded-sm bg-info/15 px-1.5 py-0.5 text-[11px] font-medium text-info">
                <MessageSquareText className="size-3" />
                来自飞书
              </span>
            </div>
          )}
          {isScheduleMsg && (
            <div className="mb-1.5 flex min-w-0 items-center gap-1">
              <span className="inline-flex max-w-full min-w-0 items-center gap-1 rounded-sm bg-info/15 px-1.5 py-0.5 text-[11px] font-medium text-info">
                <AlarmClock className="size-3 shrink-0" />
                <span className="truncate">
                  {scheduleTitle ? `定时触发 · ${scheduleTitle}` : "定时触发"}
                  {scheduleSeq !== null ? ` · 第 ${scheduleSeq} 次` : ""}
                </span>
              </span>
            </div>
          )}
          {isGroupMsg && (
            <div className="mb-1.5 flex items-center gap-1">
              <span className="inline-flex items-center gap-1 rounded-sm bg-info/15 px-1.5 py-0.5 text-[11px] font-medium text-info">
                <MessageSquareText className="size-3" />
                {groupSender ? `飞书群 · ${groupSender}` : "来自飞书群"}
              </span>
              {/* 非宿主标只认服务端明写的 groupNonOwnerTurn（并入同会话的群成员） */}
              {isNonOwnerGroupMsg && (
                <Badge variant="outline" size="xs">
                  非宿主
                </Badge>
              )}
              {/* 机器人标只认服务端明写的 groupSenderIsBot；没写就不显示（不猜） */}
              {ev.meta?.groupSenderIsBot === true && (
                <Badge variant="secondary" size="xs">
                  机器人
                </Badge>
              )}
            </div>
          )}
          {/* 页面元素卡片排在正文上方（发给 AI 的文本里块也在用户那句话之前）；点开是随这条消息发出的原文；
              只读（不给 onRemove）。等待中的本地气泡用同一个 PickChipList，占位 → 真气泡不跳变 */}
          <PickChipList
            blocks={pickBlocks}
            side="bottom"
            chipClassName="bg-background"
            className={displayText ? "mb-2" : undefined}
          />
          {/* 只发了卡片、没写字：不留一个空文字块（会多出一截空白） */}
          {(displayText || pickBlocks.length === 0) && (
            <div
              className={cn(
                userMarkdown ? USER_REPLY_MD_TEXT : USER_REPLY_TEXT,
                userCollapsible &&
                  !userExpanded &&
                  (userMarkdown ? USER_REPLY_MD_COLLAPSED : "line-clamp-8"),
              )}
            >
              {userMarkdown ? (
                // 用户输入不进事件流搜索索引（见 lib/event-stream-search），所以这里不传 searchOwnerId。
                // blockImages：别家机器人的内容不可信，不加载其中的图片（远程图 = 追踪像素，能得知你的打开时刻和 IP）
                <MarkdownText text={displayText} baseDir={markdownBaseDir} blockImages />
              ) : (
                <SearchHighlightText ownerId={ev.id} field="body" text={displayText} />
              )}
            </div>
          )}
          {userCollapsible && (
            <button
              type="button"
              onClick={() => setUserExpanded((v) => !v)}
              aria-expanded={userExpanded}
              className="mt-1 flex cursor-pointer items-center gap-0.5 text-xs text-muted-foreground hover:text-foreground"
            >
              {userExpanded ? "收起" : "显示更多"}
              <ChevronDown
                className={cn(
                  "size-3 transition-transform",
                  userExpanded && "rotate-180",
                )}
              />
            </button>
          )}
          {images.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-2">
              {imageGroup.map((g, i) => (
                <ImageThumb
                  key={images[i].absPath}
                  src={g.src}
                  alt={g.alt}
                  title={g.title}
                  group={imageGroup}
                  index={i}
                />
              ))}
            </div>
          )}
          {attachments.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {attachments.map((att) => {
                const sizeStr = formatAttachmentBytes(att.bytes);
                return (
                  <Tooltip
                    key={att.absPath}
                    content={`${att.absPath}${sizeStr ? ` · ${sizeStr}` : ""}\n点击在 ${JUMP_IDE_LABEL[jumpIde]} 中打开`}
                  >
                    <a
                      {...(getIdeAnchorProps(att.absPath, undefined, jumpIde) ?? { href: "" })}
                      className="flex min-w-0 max-w-full items-center gap-1 rounded border border-border bg-background px-1.5 py-0.5 text-[11px] text-foreground no-underline transition-colors hover:bg-accent"
                    >
                      {/* 目录 / 文件用图标形状区分即可；原来目录染 amber 会跟「等你行动」
                          的品牌琥珀抢注意力（附件 chip 并不需要用户行动） */}
                      {att.isDir ? (
                        <Folder className="size-3 shrink-0 text-muted-foreground" />
                      ) : (
                        <FileIcon className="size-3 shrink-0 text-muted-foreground" />
                      )}
                      <span className="min-w-0 truncate font-mono">
                        {pathBasename(att.absPath)}
                      </span>
                    </a>
                  </Tooltip>
                );
              })}
            </div>
          )}
        </div>
      );
      if (!isPanel) return bubble;
      // panel：气泡上方多一行元信息（右对齐、跟着气泡走）——action 归属标 + 时间
      return (
        <div>
          <div className="mb-1 flex items-center justify-end gap-1.5 text-[11px] text-muted-foreground">
            {action && (
              <ActionTag label={actionTagLabel(action)} />
            )}
            <span className="tabular-nums">{formatTs(ev.ts)}</span>
          </div>
          {bubble}
        </div>
      );
    }
    // ask 答题带图：过程行下挂缩略图（2026-07-20 用户实测：飞书答题贴图 app 里看不见——
    // 当时 centered 版式的 ask_user_reply 只走过程行、原图只有 panel 的卡里才渲染，所以这里补缩略图）
    if (ev.kind === "ask_user_reply" && images.length > 0) {
      return (
        <div>
          {processRow}
          <div className="mt-1.5 flex flex-wrap gap-2 pl-6">
            {imageGroup.map((g, i) => (
              <ImageThumb
                key={images[i].absPath}
                src={g.src}
                alt={g.alt}
                title={g.title}
                className="size-16"
                group={imageGroup}
                index={i}
              />
            ))}
          </div>
        </div>
      );
    }
    // info 细线化（Batch C）：普通系统提示降权成居中短线 + 小字；
    // awaitingAck 里程碑 / notice 行动指引仍走 processRow（要可见、可展开看全文）；
    // reconnecting / boot 已在上层分流 / 过滤
    if (ev.kind === "info" && !isAwaitingAck && !isNotice) {
      return (
        <Tooltip content={ev.text}>
          <div className="group/info flex items-center justify-center gap-2 py-0.5">
            <div className="h-px w-12 shrink bg-gradient-to-r from-transparent to-border" />
            <span className="max-w-[70%] truncate text-[11px] text-muted-foreground">
              <SearchHighlightText ownerId={ev.id} field="body" text={ev.text} />
            </span>
            <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground opacity-0 transition-opacity group-hover/info:opacity-100">
              {formatTs(ev.ts)}
            </span>
            <div className="h-px w-12 shrink bg-gradient-to-l from-transparent to-border" />
          </div>
        </Tooltip>
      );
    }
    // 过程行（thinking / tool_call / error / awaitingAck info…）：单行细条目、可展开
    return processRow;
  }

  if (!isDefaultVisible) {
    return processRow;
  }

  // panel 里剩下的默认展开事件（action_ack 里程碑 / ask 答题回复 / awaitingAck / notice 指引）
  // 保留「卡」的形态：它们是系统给你的回执 / 需要你照做的提示，不是对话正文——要的就是醒目的一块。
  // assistant / user 已在上面和 chat 共用同一套外观，不再进这里；
  // thinking / tool_call 的合并批、markdown 渲染等分支也随之只剩 processRow 在用。
  return (
    // my-1.5：卡不是对话、按过程行的紧凑间距排（pt-0.5）会贴着上下行，自带一点外边距
    <div className="my-1.5 flex gap-2 rounded-md border bg-card p-2">
      <div className="mt-0.5 shrink-0">{renderEventIcon(ev.kind)}</div>
      {/* min-w-0 防止 flex 子项把容器撑爆、配合下面的 wrap-break-word 让长文本自动换行 */}
      <div className="min-w-0 flex-1 text-xs">
        {/* header：整行 hover、点击切换折叠 */}
        <button
          type="button"
          onClick={handleToggle}
          aria-expanded={!collapsed}
          className="flex w-full cursor-pointer items-center gap-2 text-left text-muted-foreground transition-colors hover:text-foreground"
        >
          <CollapseChevron open={!collapsed} />
          {action && (
            <ActionTag label={actionTagLabel(action)} />
          )}
          <span className="shrink-0 text-[11px]">{EVENT_LABEL[ev.kind]}</span>
          <span className="shrink-0 text-[11px] tabular-nums">
            {formatTs(ev.ts)}
          </span>
          {/* 折叠态把摘要也放 header 里、用户一眼看到这是啥事件、不用展开 */}
          {collapsed && summary && (
            <span className="min-w-0 flex-1 truncate">{summary}</span>
          )}
        </button>
        {/* 展开态才渲染 body（展开 / 收起走高度动画） */}
        <Collapse open={!collapsed}>
          <div
            className={cn(
              "mt-1 leading-relaxed wrap-break-word text-foreground",
              // 行动指引类提示是多行结构（结论 + 明细 + 下一步）、换行得留住
              isNotice && "whitespace-pre-wrap",
            )}
          >
            <SearchHighlightText ownerId={ev.id} field="body" text={bodyText} />
          </div>
        </Collapse>
        {/* ask_user_reply 附图缩略图：折叠 / 展开都显示（图比文字更值得"始终见到"）
            点缩略图站内 lightbox 看大图、多图可左右切换（V0.8.8 统一 ImageThumb）*/}
        {hasImageMeta && images.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-2">
            {imageGroup.map((g, i) => (
              <ImageThumb
                key={images[i].absPath}
                src={g.src}
                alt={g.alt}
                title={g.title}
                className="size-16"
                group={imageGroup}
                index={i}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
};

// React.memo（V0.5.14）：props 是 ev / taskId 这种引用稳定值、Virtuoso 滚动时
// 已渲染 item 不重渲染、SSE 推新 chunk 时其他 item props 不变也跳过 reconcile
export const EventRow = memo(EventRowImpl);

// ===========================================
// AskUserRequestRow（V0.3.2 简化版：纯回放卡片）
// ===========================================
//
// V0.3.2 改造（用户拍板）：交互移到 AskUserDialog modal、事件流里只做「历史回放」
//
// 渲染规则：
//   - 没找到 reply：显示「AI 在弹窗里问你 N 个问题、请到弹窗答」（简洁占位、不放交互）
//   - 找到 reply：显示拼接好的 Q&A 文本（reply 事件的 text 就是 markdown 拼好的）
//
// 这样做的好处：
//   - 不会被 thinking / tool_call 等过程事件淹没（真正的交互在 modal、屏幕中央可见）
//   - 历史回放清晰、所有 Q1/Q2 一目了然
//   - 取消「inline 一次只能答一个」的破碎感

interface AskUserRequestRowProps {
  ev: TaskEvent;
  task: Task;
}

/**
 * 「用户没答、直接发新消息」跳过 / 「等待超过 24 小时」过期：收成一行灰色细行、点开看原问题。
 *
 * 为什么不直接从事件流里抹掉（用户拍板）：事件流是历史记录、AI 确实问过，
 * 彻底删掉会让回溯时看不懂 agent 后面那句「按你说的继续」是接着什么说的。
 */
const CollapsedAskRow = ({
  ev,
  count,
  verdict,
  hint,
}: {
  ev: TaskEvent;
  count: number;
  verdict: string;
  /** 展开后顶上一句原因（过期才写；跳过标题已经够） */
  hint?: string;
}) => {
  // 展开看原问题（默认收起——跳过 / 过期了就说明这组题不再等答）
  const [open, setOpen] = useState(false);
  const questions = useMemo(() => extractAskQuestions(ev.meta), [ev.meta]);

  return (
    <div className="rounded-md border bg-card">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full cursor-pointer items-center gap-1.5 px-2.5 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:text-foreground"
      >
        {open ? (
          <ChevronDown className="size-3.5 shrink-0" />
        ) : (
          <ChevronRight className="size-3.5 shrink-0" />
        )}
        <Ban className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate">
          AI 提过 {count} 个问题 · {verdict}
        </span>
        <span className="shrink-0 text-[11px] tabular-nums">
          {formatTs(ev.ts)}
        </span>
      </button>
      <Collapse open={open}>
        <div className="flex flex-col gap-1.5 border-t px-2.5 py-2 text-xs text-muted-foreground">
          {hint && <div>{hint}</div>}
          {questions.length > 0 ? (
            questions.map((q, idx) => (
              <div key={q.id} className="flex items-start gap-2">
                <span className="mt-px shrink-0 font-mono text-[11px]">
                  Q{idx + 1}
                </span>
                <div className="min-w-0 flex-1 wrap-break-word">
                  {q.question}
                </div>
              </div>
            ))
          ) : (
            // meta.questions 丢了的脏数据：退回事件原文
            <div className="wrap-break-word">{ev.text}</div>
          )}
        </div>
      </Collapse>
    </div>
  );
};

const AskUserRequestRowImpl = ({ ev, task }: AskUserRequestRowProps) => {
  const askId =
    ev.meta && typeof ev.meta.askId === "string" ? ev.meta.askId : "";

  // 找对应 reply 事件
  const replyEvent = useMemo(
    () =>
      task.events.find(
        (e) =>
          e.kind === "ask_user_reply" &&
          typeof e.meta?.askId === "string" &&
          e.meta.askId === askId,
      ),
    [task.events, askId],
  );
  const answered = !!replyEvent;
  // 已答卡给人看的文本（第二轮 review V12-01）：replyEvent.text 是写给 agent 的协议文本，
  // 展示读结构化的 meta.answers（题目来自本条提问）；「稍后再补充」不再把对 AI 的指令整段露出来
  // Q7b-03：返回结构化块——题目走 MarkdownText、答案走纯文本容器（答案不能经 markdown：
  // GFM 裸链接识别先于反斜杠转义，URL 答案会变坏链接）
  const replyDisplayBlocks = useMemo(
    () =>
      replyEvent
        ? askReplyDisplayBlocks(replyEvent, extractAskQuestions(ev.meta))
        : [],
    [replyEvent, ev.meta],
  );

  // 是否已被作废：断线重启 / 换 agent / 停止时后端补一条 info 标记（判定见 lib/ask-pending）。
  // 作废的 ask 没有真实 reply、显示中性失效态、别再误导成「正在等你答」。
  const superseded = useMemo(
    () => isAskSuperseded(task.events, askId),
    [task.events, askId],
  );

  // 「用户没答、直接发了新消息」这一种作废（ask-skip 写的标记）——收成一行、可展开看原问题。
  // answered 优先：极窄竞态下可能同时存在 reply 和跳过标记，有真答案就按已答显示
  const skipped = useMemo(
    () => !answered && isAskSkipped(task.events, askId),
    [answered, task.events, askId],
  );
  // 24h 硬超时：跟跳过同款折叠行，别再 Amber「等你答」
  const expired = useMemo(
    () => !answered && isAskExpired(task.events, askId),
    [answered, task.events, askId],
  );

  // 问题数量：从 meta.questions 拿、没有就尝试用 text 行数估
  const questionsCount =
    ev.meta && Array.isArray(ev.meta.questions)
      ? (ev.meta.questions as unknown[]).length
      : ev.text.split("\n").filter((l) => l.trim().length > 0).length;

  if (skipped) {
    return (
      <CollapsedAskRow ev={ev} count={questionsCount} verdict="已跳过" />
    );
  }
  if (expired) {
    return (
      <CollapsedAskRow
        ev={ev}
        count={questionsCount}
        verdict="已过期"
        hint="等待超过 24 小时，本轮已结束。在下方继续即可。"
      />
    );
  }

  return (
    <div
      className={cn(
        "flex flex-col gap-2 rounded-md p-3",
        // 事件流 v2：只有「未答」保留强视觉；已答 / 已失效是历史回放，降成中性白卡
        // （已答再加一道绿色左线）——跟历史错误卡同一套「过去的事不抢戏」语言。
        // 旧版三态都是 border-2 + 整块底色，一屏里全是彩色大块、分不清哪张还在等你
        superseded
          ? "border bg-card"
          : answered
            ? "border border-l-[3px] border-l-success bg-card"
            : // 未答 = 「等你行动」信号族、走品牌琥珀
              "border-2 border-brand/40 bg-brand/10",
      )}
    >
      <div className="flex items-center gap-2 text-xs">
        {superseded ? (
          <Ban className="size-4 text-muted-foreground" />
        ) : answered ? (
          <CheckCircle2 className="size-4 text-success" />
        ) : (
          <Sparkles className="size-4 text-brand" />
        )}
        <span
          className={cn("font-medium", superseded && "text-muted-foreground")}
        >
          {superseded
            ? "这组提问已失效"
            : answered
              ? // 「稍后再补充」没有任何答案：卡头不能说「已回答」（V12-01）
                replyEvent?.meta?.deferred === true
                ? `${questionsCount} 个问题稍后再补充`
                : `已回答 ${questionsCount} 个问题`
              : `AI 问了 ${questionsCount} 个问题`}
        </span>
        <span className="text-[11px] tabular-nums text-muted-foreground">
          {formatTs(ev.ts)}
        </span>
      </div>

      {/* 已失效：卡头只说「这组提问已失效」、用户看不到问了什么（V6-01）——题干折叠只读放回来 */}
      {superseded && (
        <AskQuestionsReadonly
          meta={ev.meta}
          fallbackText={ev.text}
          baseDir={task.workCwd}
        />
      )}

      {/* 未答且未失效但没走内联卡（非最新一条的脏数据残留）：中性占位、不放交互 */}
      {!answered && !superseded && (
        <div className="rounded-md border border-dashed bg-card px-3 py-2 text-xs text-muted-foreground">
          这组提问未被回答（已被更新的提问顶替）
        </div>
      )}

      {/* 已答：题目走 markdown、答案逐字纯文本（内陷一档：页面底色，跟外面的白卡分出层次） */}
      {answered && replyEvent && (
        <div className="flex flex-col gap-2 rounded-md border bg-background px-3 py-2 text-sm">
          {replyDisplayBlocks.map((b, i) =>
            b.kind === "plain" ? (
              <p key={i} className="whitespace-pre-wrap break-words">
                {b.text}
              </p>
            ) : (
              <div key={i} className="flex flex-col gap-1">
                {b.question !== null ? (
                  <MarkdownText
                    text={`${b.label}: ${b.question}`}
                    baseDir={task.workCwd}
                  />
                ) : (
                  <p className="font-mono text-[11px] text-muted-foreground">
                    {b.label}
                  </p>
                )}
                <p className="whitespace-pre-wrap break-words">{b.answer}</p>
              </div>
            ),
          )}
        </div>
      )}
    </div>
  );
};

// React.memo（V0.5.14）：props 是 ev / task、ev 稳定 + task 父组件 memo 过的引用
// 跟 EventRow 同理、SSE 频繁推 chunk 时 ask 卡片不无意义重渲染
export const AskUserRequestRow = memo(AskUserRequestRowImpl);
