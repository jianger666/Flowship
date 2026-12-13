"use client";

/**
 * 工具块 UI（Phase 1）：running→completed 合并渲染 + GB 折叠规则 + inline diff
 *
 * 视觉：图标 + 名称 + 摘要一行；展开区缩进 + 左边线；token 用 muted/border。
 * Chat 打磨：shell 默认折叠、摘要不 dump args JSON（**例外**：未映射工具——submit_mr / MCP——运行中摘要回落到 `调用 x:{args}`，
 * 完成后变输出首行；Tooltip 的挂载决定为此做了闩锁，见 resolveRowTooltip / R7-03）；运行中直播输出、完成后收起。
 * task 工具：专属「子代理」任务条（Bot 图标 + 标题；整条点击开详情抽屉，不内联展开）。
 */

import { memo, useCallback, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  Bot,
  Check,
  Circle,
  CircleSlash,
  FileCode2,
  ListTodo,
  Loader2,
  Radio,
  Terminal,
  X,
} from "lucide-react";
import { toast } from "sonner";

import {
  CopyableBlock,
  type CopyTextSource,
} from "@/components/ui/copy-button";
import { Tooltip } from "@/components/ui/tooltip";
import {
  IdePathLink,
  useIdePathLinker,
  type IdePathLinker,
} from "@/components/ui/ide-path-link";
import { useOpenSubagentDetail } from "@/components/tasks/subagent-detail-context";
import { useDiffSyntaxTokens } from "@/hooks/use-diff-syntax-tokens";
import { useRowViewState } from "@/hooks/use-row-view-state";
import { useTaskBaseDir } from "@/hooks/use-task-base-dir";
import { diffLanguageFromPath, type DiffSyntaxToken } from "@/lib/diff-syntax";
import { liveOutputTailLine } from "@/lib/live-output-cap";
import {
  ROW_VIEW_FIELD,
  toolRowViewKey,
  verbGroupViewKey,
} from "@/lib/row-view-keys";
import { resolveRowTooltip, toolPathRowParts } from "@/lib/tool-path-display";
import {
  subagentBarMetaText,
  subagentTargetFromToolBlock,
} from "@/lib/subagent-run-display";
import { isSkippableWaitBlock, LOOP_WAIT_DETAIL, LOOP_WAIT_TOOL_NAME } from "@/lib/wait-display";
import { cn } from "@/lib/utils";
import {
  countDiffStats,
  isTodoTool,
  parseTaskToolArgs,
  parseTodoToolArgs,
  parseUnifiedDiff,
  shouldScrollOutputToEnd,
  streamItemStableId,
  todoListSummary,
  toolBlockDefaultCollapsed,
  toolBlockAutoCollapsed,
  toolBlockArgsTruncatedHint,
  toolBlockDetailLine,
  toolBlockExpandedArgsPreview,
  toolBlockFilePath,
  toolBlockSummary,
  toolDetailPathSegment,
  verbGroupLabel,
  type DiffViewLine,
  type TodoItem,
  type ToolBlock,
  type ToolVerbGroup,
} from "@/lib/tool-display";
import {
  CollapseChevron,
  PROCESS_BODY_RAIL,
  PROCESS_ROW_BUTTON,
} from "./stream-style";
import { Collapse } from "./collapse";
import { SkipWaitButton } from "./skip-wait-button";
import { formatTs } from "./utils";

// ---------- 干净 diff 视图（解析层 parseUnifiedDiff；双列行号 + 无 @@ 原文）----------

const DIFF_LINE_NUM_CLASS =
  "w-8 shrink-0 select-none pr-1 text-right tabular-nums text-muted-foreground";

/**
 * diff 行号格。给了 linker + filePath 的那一列可点、跳 IDE 对应行。
 * 只有「新文件行号」列接跳转——删除行在盘上已经没了、跳过去定位必偏。
 */
const DiffLineNum = ({
  n,
  linker,
  filePath,
}: {
  n?: number;
  linker?: IdePathLinker;
  filePath?: string | null;
}) => {
  if (n == null || !linker || !filePath) {
    return <span className={DIFF_LINE_NUM_CLASS}>{n ?? ""}</span>;
  }
  return (
    <IdePathLink
      linker={linker}
      path={filePath}
      line={n}
      className={DIFF_LINE_NUM_CLASS}
      // 行号保持原本的暗色、只在 hover 时提示可点（整列染蓝太吵）
      linkClassName="cursor-pointer underline-offset-2 hover:text-info hover:underline"
    >
      {n}
    </IdePathLink>
  );
};

/**
 * 语法色 token 的颜色：浅色走 `--sdm-c`，深色走 `--shiki-dark`（Shiki 双主题）。
 * class 串与 Streamdown 代码块里的完全一致——那组 class 已经被 Tailwind 生成过、在本应用两种主题下实测可用。
 */
const DIFF_TOKEN_CLASS =
  "text-[var(--sdm-c,inherit)] dark:text-[var(--shiki-dark,var(--sdm-c,inherit))]";

const DiffTokens = ({ tokens }: { tokens: DiffSyntaxToken[] }) => {
  if (tokens.length === 0) return <>{" "}</>;
  return (
    <>
      {tokens.map((t, i) => (
        <span
          key={i}
          className={DIFF_TOKEN_CLASS}
          style={
            {
              "--sdm-c": t.light,
              "--shiki-dark": t.dark,
              ...(t.italic ? { fontStyle: "italic" } : {}),
              ...(t.bold ? { fontWeight: 600 } : {}),
            } as CSSProperties
          }
        >
          {t.content}
        </span>
      ))}
    </>
  );
};

const DiffLine = ({
  line,
  tokens,
  linker,
  filePath,
}: {
  line: DiffViewLine;
  /** 语法色 token；null = 没有（语言不认 / 还没算出来 / diff 太大），退回整行红绿字 */
  tokens?: DiffSyntaxToken[] | null;
  linker?: IdePathLinker;
  filePath?: string | null;
}) => {
  // hunk：极细分隔，不回显 @@ 原文（文件名已在标题行）
  if (line.kind === "hunk") {
    return (
      <div className="flex select-none items-center gap-2 px-2 py-1">
        <div className="h-px flex-1 border-t border-dashed border-border/60" />
        <span className="text-[11px] leading-none text-muted-foreground">
          ⋯
        </span>
        <div className="h-px flex-1 border-t border-dashed border-border/60" />
      </div>
    );
  }

  // 有语法色时，文字颜色交给 token，「新增 / 删除」只靠底色区分（底色比整行染字时略深一档，
  // 否则文字不再带红绿后，改动行不够醒目）；没有语法色就保持原来的整行红绿字
  const highlighted = tokens != null;
  return (
    <div
      className={cn(
        "flex font-mono text-[11px] leading-relaxed",
        line.kind === "add" &&
          (highlighted ? "bg-success/15" : "bg-success/10 text-success"),
        line.kind === "del" &&
          (highlighted
            ? "bg-destructive/15"
            : "bg-destructive/10 text-destructive"),
        line.kind === "context" && !highlighted && "text-muted-foreground",
      )}
    >
      <DiffLineNum n={line.oldLine} />
      <DiffLineNum n={line.newLine} linker={linker} filePath={filePath} />
      {/* whitespace-pre + 外层横滚：折行会打乱双列行号对齐 */}
      <span className="min-w-0 flex-1 whitespace-pre px-2 py-px">
        {tokens ? <DiffTokens tokens={tokens} /> : line.text || " "}
      </span>
    </div>
  );
};

/**
 * 干净 diff 块。事件流内联（edit 工具）和任务「代码改动」面板共用。
 * 默认 `max-h-64` 滚动；面板里由外层滚动、传 `scrollClassName="max-h-none"` 取消高度上限。
 */
export const InlineDiff = ({
  diff,
  truncated,
  linker,
  filePath,
  highlightPath,
  className,
  scrollClassName,
}: {
  diff: string;
  truncated?: boolean;
  /** 有 linker + filePath 时新行号可点、跳 IDE 对应行 */
  linker?: IdePathLinker;
  filePath?: string | null;
  /**
   * 仅用来按扩展名选语法高亮的语言（默认取 filePath）。
   * 已删除文件没有可跳转的 filePath、但扩展名还在，由调用方单独传。
   */
  highlightPath?: string | null;
  /** 外层容器追加 class（默认已带 mt-1.5） */
  className?: string;
  /** 内层滚动区追加 class（靠 cn 覆盖默认的 max-h-64，如传 max-h-none） */
  scrollClassName?: string;
}) => {
  const lines = useMemo(() => parseUnifiedDiff(diff), [diff]);
  const tokenLines = useDiffSyntaxTokens(
    lines,
    diffLanguageFromPath(highlightPath ?? filePath),
  );
  return (
    // 复制的是 unified diff 原文（能直接贴回终端 / patch）；服务端截断过的就只有这些、
    // diff 没有「加载完整」通道（跟工具输出不同、落盘的只有截断后的那份）
    <CopyableBlock
      text={diff}
      label="复制 diff"
      className={cn("mt-1.5 min-w-0 max-w-full", className)}
    >
      <div
        className={cn(
          "max-h-64 w-full max-w-full overflow-auto rounded-md border border-border bg-card",
          scrollClassName,
        )}
      >
        {/* min-w-max：横滚内容宽 = 最长行，行级 diff 高亮铺满整行（否则背景只到容器宽、右侧无底色） */}
        <div className="min-w-max">
          {lines.map((line, i) => (
            <DiffLine
              key={i}
              line={line}
              tokens={tokenLines?.[i]}
              linker={linker}
              filePath={filePath}
            />
          ))}
          {truncated && (
            <div className="border-t border-border/50 px-2 py-1 text-[11px] text-muted-foreground">
              diff 已截断
            </div>
          )}
        </div>
      </div>
    </CopyableBlock>
  );
};

// ---------- 单工具块 ----------

const ToolBlockIcon = ({
  block,
}: {
  block: ToolBlock;
}) => {
  // backgroundRunning：shell 超时 / 被要求后台跑，tool_call 虽已「完成」进程还在跑（常见于
  // AI 随后调 wait 等它）——不能亮绿色终端图标说「跑完了」，继续转圈直到进程退出或本轮收尾。
  if (block.status === "running" || block.backgroundRunning) {
    return <Loader2 className="size-3.5 shrink-0 animate-spin text-info" />;
  }
  // run 终结未收到完成帧 / 渲染层 coerce：中性灰、不转圈
  if (block.status === "interrupted") {
    return <CircleSlash className="size-3.5 shrink-0 text-muted-foreground" />;
  }
  if (block.status === "error") {
    return <X className="size-3.5 shrink-0 text-destructive" />;
  }
  // 完成态一律 success 色：形状表达「哪种工具」（终端 / 文件 / 通用），
  // 颜色只表达「跑完了没出错」。原来 edit/write 用 amber、跟 warning 撞语义，
  // 看起来像「这次编辑有问题」，其实只是成功的编辑。
  if (block.name.toLowerCase() === "shell") {
    return <Terminal className="size-3.5 shrink-0 text-success" />;
  }
  if (
    block.name.toLowerCase() === "edit" ||
    block.name.toLowerCase() === "write"
  ) {
    return <FileCode2 className="size-3.5 shrink-0 text-success" />;
  }
  return <Check className="size-3.5 shrink-0 text-success" />;
};

const formatDuration = (ms?: number): string | null => {
  if (ms == null || !Number.isFinite(ms)) return null;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
};

interface ToolBlockRowProps {
  block: ToolBlock;
  taskId: string;
  /** shell 流式实时输出（仅 running；完成后被 result.output 替换） */
  liveOutput?: string;
  /** verb group 内成员：强制更紧凑、默认折叠 */
  nested?: boolean;
}

/**
 * 从 tool_result.fullPath 取已消毒的文件名（无目录 / 无 .txt）。
 * 子代理 callId 常含 `\n`，直接拿 callId 请求会被旧 API 拒或 URL 怪异；
 * fullPath 落盘时已 sanitize，与磁盘文件名一致。
 */
const toolOutputIdFromFullPath = (fullPath: string): string =>
  fullPath.replace(/^.*\//, "").replace(/\.txt$/i, "");

/**
 * 拉工具完整输出（展示被截断时用）。「加载完整输出」按钮和「复制」共用这一条通道。
 * 404（写盘失败 / 已被 prune）与网络错误都 toast 后返 null——调用方按「拿不到」处理。
 */
const fetchToolFullOutput = async (
  taskId: string,
  block: ToolBlock,
): Promise<string | null> => {
  try {
    const fromPath = toolOutputIdFromFullPath(block.result?.fullPath ?? "");
    // 优先 fullPath 消毒名；兜底 callId（普通工具 callId 本身已安全）
    const outputId = fromPath || block.callId;
    const res = await fetch(
      `/api/tasks/${encodeURIComponent(taskId)}/tool-output/${encodeURIComponent(outputId)}`,
    );
    // 历史事件写盘失败 / 已被 prune：降级提示，不当成硬错误
    if (res.status === 404) {
      toast.error("完整输出已不可用（可能未保存或已清理）");
      return null;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } catch {
    toast.error("完整输出加载失败");
    return null;
  }
};

/**
 * 「复制输出」的取值源——复制的永远是**全量**、不是滚动框里可见的那截：
 * 展示被截断且还没拉过全量 → 复制时现拉（顺手补进视图、跟按钮同源）；否则直接给当前文本。
 */
const buildOutputCopySource = (
  taskId: string,
  block: ToolBlock,
  fullText: string | null,
  displayOutput: string | undefined,
  onLoaded: (text: string) => void,
): CopyTextSource => {
  if (fullText != null) return fullText;
  if (block.result?.truncated && block.result?.fullPath) {
    return async () => {
      const text = await fetchToolFullOutput(taskId, block);
      if (text != null) onLoaded(text);
      return text;
    };
  }
  return displayOutput ?? "";
};

/** 展开区底部：加载完整输出按钮（truncated + fullPath） */
const LoadFullOutputButton = ({
  block,
  taskId,
  fullText,
  fullLoading,
  onLoaded,
  onLoadingChange,
  onEnsureOpen,
}: {
  block: ToolBlock;
  taskId: string;
  fullText: string | null;
  fullLoading: boolean;
  onLoaded: (text: string) => void;
  onLoadingChange: (v: boolean) => void;
  onEnsureOpen: () => void;
}) => {
  if (
    !block.result?.truncated ||
    !block.result?.fullPath ||
    fullText !== null
  ) {
    return null;
  }
  return (
    <button
      type="button"
      disabled={fullLoading}
      onClick={() => {
        onLoadingChange(true);
        onEnsureOpen();
        void (async () => {
          const text = await fetchToolFullOutput(taskId, block);
          if (text != null) onLoaded(text);
          onLoadingChange(false);
        })();
      }}
      className="mt-1 cursor-pointer text-[11px] text-primary hover:underline disabled:opacity-50"
    >
      {fullLoading ? "加载中…" : "已截断 · 加载完整输出"}
    </button>
  );
};

/** 展开区空态：running → 等待输出；interrupted → 已中断；完成 → 无输出 */
const ExpandedEmptyPlaceholder = ({
  status,
}: {
  status: ToolBlock["status"];
}) => {
  if (status === "running") {
    return (
      <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
        <Loader2 className="size-3 shrink-0 animate-spin" />
        <span>等待输出…</span>
      </div>
    );
  }
  if (status === "interrupted") {
    return <div className="text-[11px] text-muted-foreground">已中断</div>;
  }
  return <div className="text-[11px] text-muted-foreground">无输出</div>;
};

/**
 * name=task 子代理专属迷你卡。
 * 与普通工具行拉开层次：左侧紫轨 + 浅紫渐变底 + 圆角边框。
 *
 * 只有一行「任务条」、没有内联展开区：整条是一个按钮，点一下开右侧详情抽屉
 * （任务书全文 + 子代理自己的工作过程 + 产出，见 `subagent-detail.tsx`）。
 * 用户 2026-10-18：「点击整个子代理的任务条就是打开抽屉，后面的详情按钮可以去掉，
 * 抽屉里的功能已经覆盖了展开的功能」——所以不再有折叠 / 展开、任务书 / 产出预览、「详情」按钮。
 */
const TaskSubagentBlock = ({
  block,
  liveOutput,
  nested,
}: ToolBlockRowProps) => {
  // 打开详情抽屉（宿主在 EventStream 层）；不在宿主里（单独复用卡片 / 单测）为 null → 退成不可点的展示行
  const openDetail = useOpenSubagentDetail();

  const taskArgs = useMemo(
    () => parseTaskToolArgs(block.args),
    [block.args],
  );
  const title = taskArgs?.description?.trim() || "子代理任务";

  // 运行中：条上露出最新一行输出，不用开抽屉也能看到它还在动
  const liveTail =
    block.status === "running" && liveOutput
      ? (liveOutputTailLine(liveOutput) ?? null)
      : null;

  // 后台子代理：派出去的那次工具调用早就「完成」了（status=success），但子代理还在干活——
  // 与 running 同样转圈，别亮绿勾（backgroundRunning 由事件流按「后台在跑清单」打上）
  const stillWorking =
    block.status === "running" || block.backgroundRunning === true;
  const statusIcon = stillWorking ? (
    <Loader2 className="size-3.5 shrink-0 animate-spin text-info" aria-hidden />
  ) : block.status === "interrupted" ? (
    <CircleSlash className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
  ) : block.status === "error" ? (
    <X className="size-3.5 shrink-0 text-destructive" aria-hidden />
  ) : (
    <Check className="size-3.5 shrink-0 text-success" aria-hidden />
  );
  // 图标读屏读不到：给读屏补一句状态文字。后台运行中条上本来就有可见的「后台运行中」，不重复
  const statusSrText = block.backgroundRunning
    ? null
    : block.status === "running"
      ? "运行中"
      : block.status === "interrupted"
        ? "已中断"
        : block.status === "error"
          ? "失败"
          : "已完成";

  // 整条 Tooltip：窄栏里标题可能被截断、徽标可能整体隐藏（V17-04），悬停时给全文。
  // 内容恒非空（标题缺省「子代理任务」）——Tooltip 在「content 为空返回 children」与「包装」之间切换会
  // 让按钮重挂、键盘焦点丢，所以别让它有为空的分支
  const metaText = subagentBarMetaText(taskArgs);
  const barTooltip = (
    <>
      <div>{title}</div>
      {metaText && (
        <div className="mt-0.5 text-muted-foreground">{metaText}</div>
      )}
    </>
  );

  const barClass =
    "flex w-full min-w-0 items-center gap-1.5 px-2.5 py-1.5 text-left text-xs text-muted-foreground";
  const barContent = (
    <>
      <span className="flex size-5 shrink-0 items-center justify-center rounded-sm bg-subagent/15">
        <Bot className="size-3.5 text-subagent" />
      </span>
      <span className="shrink-0 rounded-sm bg-subagent/15 px-1.5 py-px text-[11px] font-semibold tracking-wide text-subagent">
        子代理
      </span>
      {/* 标题：保底 3rem 再可收（truncate）。原来是 `min-w-0 shrink`——任务条里别的件全是 shrink-0，
          窄栏（≈307px）带「模型 + 强度」徽标时标题成了唯一让位的、被压到 0 宽（V17-04）。
          不用报告建议的 `shrink-0 max-w-[55%]`：max-w 会把标题钳死、溢出转嫁给状态图标，理由见 subagent-bar-layout-contract 测试头 */}
      <span className="min-w-12 shrink truncate text-[11px] font-medium text-foreground">
        {title}
      </span>
      {/* 模型 / 强度徽标：args 有值才显示；历史缺值不硬造。
          徽标显示的是模型传的入参：pi 的 task 校验不过会整个调用报错
          （卡片是错误态、没起子会话），所以非错误态卡片上的徽标 = 实际生效值。
          两个徽标装进一个「先让位」的容器：shrink-[100] 让它在标题（shrink=1）之前吃掉绝大部分收缩量，
          min-w-0 + overflow-hidden 让它能一路收到 0 宽（窄栏里整体隐藏，不留只剩边框的小方块）；
          容器里模型徽标可截断、强度徽标整块保持——窄了先裁掉强度、再截断模型。
          被裁 / 隐藏的内容靠整条 Tooltip 看（见 barTooltip） */}
      {(taskArgs?.model || taskArgs?.effort) && (
        <span
          data-subagent-badges
          className="flex min-w-0 shrink-[100] items-center gap-1.5 overflow-hidden"
        >
          {taskArgs?.model && (
            <span className="min-w-0 truncate rounded-sm border border-subagent/25 bg-background/60 px-1 py-px font-mono text-[11px] text-subagent">
              {taskArgs.model}
            </span>
          )}
          {taskArgs?.effort && (
            <span className="shrink-0 rounded-sm border border-subagent/25 bg-background/60 px-1 py-px font-mono text-[11px] text-muted-foreground">
              {taskArgs.effort}
            </span>
          )}
        </span>
      )}
      {statusIcon}
      {statusSrText ? <span className="sr-only">{statusSrText}</span> : null}
      {liveTail ? (
        <span className="min-w-0 flex-1 truncate text-[11px]">{liveTail}</span>
      ) : block.backgroundRunning ? (
        // 后台运行中没有直播输出可露，写明「还在跑」，否则只有一个小圈、看不出为什么 success 的卡还在转
        <span className="shrink-0 text-[11px]">后台运行中</span>
      ) : null}
      <span className="ml-auto shrink-0 text-[11px] tabular-nums opacity-0 transition-opacity group-hover/tool:opacity-100 group-focus-within/tool:opacity-100">
        {formatTs(block.ts)}
      </span>
    </>
  );

  return (
    <div
      className={cn(
        // 迷你卡：与普通工具行拉开层次（边框 + 渐变底 + 左侧紫轨）
        "group/tool min-w-0 max-w-full overflow-hidden rounded-lg border border-subagent/25",
        "bg-gradient-to-br from-subagent/[0.08] via-subagent/[0.02] to-transparent",
        "dark:from-subagent/15 dark:via-subagent/[0.04]",
        nested && "pl-0",
      )}
    >
      <div className="border-l-[3px] border-l-subagent/60">
        <Tooltip content={barTooltip}>
          {openDetail ? (
            <button
              type="button"
              // 抽屉开着时点这条 = 换内容 / 保持打开，不算「点了抽屉外面」（见 keepsSubagentDrawerOpen）
              data-subagent-opener=""
              onClick={() => openDetail(subagentTargetFromToolBlock(block))}
              aria-haspopup="dialog"
              // 不再写 aria-label：它会整条覆盖按钮的可访问名称，条上的状态（转圈 / 对勾 / 后台运行中 / 模型徽标）读屏就拿不到了。
              // 名称让它从内容算（「子代理 · 标题 · 状态…」）
              className={cn(
                barClass,
                "cursor-pointer transition-colors hover:bg-subagent/[0.08] hover:text-foreground",
                // 外层 overflow-hidden 会把浏览器默认 outline 裁掉、键盘焦点就看不见了：用向内的 ring（不会被裁）
                "outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60",
              )}
            >
              {barContent}
            </button>
          ) : (
            <div className={barClass}>{barContent}</div>
          )}
        </Tooltip>
      </div>
    </div>
  );
};


const RegularToolBlockRow = ({
  block,
  taskId,
  liveOutput,
  nested = false,
}: ToolBlockRowProps) => {
  // write 完成后收起（产物栏已有文件）；用户点过则以手动为准。
  // 其余工具仍走 toolBlockDefaultCollapsed（edit 展开看 diff；读/shell 折叠）。
  //
  // 这四个视图状态走 useRowViewState（V2-05）：Virtuoso 行离开视口就卸载，用户点开 / 加载完的内容
  // 滚走再滚回来不能丢（fullText 丢了还要再请求一次）。加载中 fullLoading 是瞬时态、不进存档。
  const [manualCollapsed, setManualCollapsed] = useRowViewState<boolean | null>(
    toolRowViewKey(taskId, block, ROW_VIEW_FIELD.toolManualCollapsed),
    null,
  );
  const autoCollapsed = toolBlockAutoCollapsed(block.name, block.status, nested);
  const collapsed = manualCollapsed ?? autoCollapsed;
  // 第二层：完整 output（默认折叠；展开一层只看摘要/命令）
  const [outputOpen, setOutputOpen] = useRowViewState<boolean>(
    toolRowViewKey(taskId, block, ROW_VIEW_FIELD.toolOutputOpen),
    false,
  );
  // edit diff：默认展开（collapsed_edit_blocks=OFF）
  const [diffCollapsed, setDiffCollapsed] = useRowViewState<boolean>(
    toolRowViewKey(taskId, block, ROW_VIEW_FIELD.toolDiffCollapsed),
    false,
  );
  // 截断输出的完整内容（2026-07-20 用户拍板去弹窗：点「加载完整输出」就地替换进滚动框）
  const [fullText, setFullText] = useRowViewState<string | null>(
    toolRowViewKey(taskId, block, ROW_VIEW_FIELD.toolFullText),
    null,
  );
  const [fullLoading, setFullLoading] = useState(false);

  // 原「运行中自动展开、完成自动收起」已删（2026-07-20 用户实测「图标像反了」）：
  // running 强制展开（v）但 task 子代理等工具展开区无内容、空撑一块；完成行反而
  // 折叠（>）带摘要——观感颠倒。折叠行内 liveTail 实时滚动已够看，想看全点开即可。

  const summary = toolBlockSummary(block);
  const detailLine = toolBlockDetailLine(block);
  const argsPreview = toolBlockExpandedArgsPreview(block);
  // 命令 / 路径本身只剩半截（args 超服务端上限被截断）→ 展开区明说，别让半截命令读成完整命令
  const argsTruncatedHint = toolBlockArgsTruncatedHint(block);
  const diff = block.result?.diff;
  const diffStats = useMemo(
    () => (diff ? countDiffStats(diff) : null),
    [diff],
  );

  // 本块指向的文件（edit / write / read）——路径、diff 标题、diff 行号都拿它去跳 IDE
  const filePath = useMemo(() => toolBlockFilePath(block), [block]);
  // 任何带文件路径的块都要 task cwd：相对路径靠它拼绝对路径（IDE 跳转），绝对路径靠它在折叠行里剥掉
  // 工作目录前缀（V4-07：前缀对用户是纯噪音，还把文件名挤出窄栏）。useTaskBaseDir 对同一任务只发一次
  // 详情请求（模块级缓存），不是每个块一次。
  const baseDir = useTaskBaseDir(taskId, !!filePath, block.actionId);
  // 拼不出绝对路径时 IdePathLink 自己退化成纯文本（不给点了没反应的假链接）
  const linker = useIdePathLinker(baseDir);
  // detail 行里可点的那一段（不是路径行 → null、整行走原纯文本）
  const detailPath = toolDetailPathSegment(detailLine, filePath);

  // 成功不写 ✓：左边图标已经是 success 色。exit 0 每行都写太吵，只留非 0。
  const statusBits: string[] = [];
  if (block.status === "error") statusBits.push("✗");
  if (block.status === "interrupted") statusBits.push("已中断");
  if (block.backgroundRunning) statusBits.push("后台运行中");
  if (block.result?.exitCode != null && block.result.exitCode !== 0) {
    statusBits.push(`exit ${block.result.exitCode}`);
  }
  const dur = formatDuration(block.result?.executionTime);
  if (dur) statusBits.push(dur);

  const displayOutput =
    block.status === "running" && liveOutput
      ? liveOutput
      : block.result?.output;

  // 折叠态仍可瞥一眼 shell 直播尾行（一行）
  const liveTail =
    collapsed &&
    block.status === "running" &&
    liveOutput
      ? // `\r` 刷新（进度条）取最后一次刷新的内容，不是整串当一行只显示最早的百分比（R7-02）
        (liveOutputTailLine(liveOutput) ?? null)
      : null;

  // 折叠行的路径摘要（V4-07）：只在摘要本来就是「路径 [+N/−M]」时拆段（shell 命令 / grep 模式等不动）。
  // 拆段结果只依赖路径 / baseDir / diff 统计、不依赖折叠状态——下面 Tooltip 的内容也取自它（原因见 toolRowTooltipText）
  // useMemo（D5-02）：输入都是稳定值（块引用稳定后 summary / filePath / diffStats 不变），
  // 折叠 / 展开 / 直播输出这些只改本行 state 的重渲染不用再拆一遍路径、再拼一遍 Tooltip 文案
  const pathParts = useMemo(
    () =>
      filePath && toolDetailPathSegment(summary, filePath)
        ? toolPathRowParts({ filePath, baseDir, stats: diffStats })
        : null,
    [filePath, summary, baseDir, diffStats],
  );
  // 折叠且不在直播尾行时才画三段；展开 / 直播时行内没有这条摘要
  const pathRow = collapsed && !liveTail ? pathParts : null;
  // Tooltip 挂不挂跨渲染稳定（R7-03）：未映射工具运行中摘要是 `调用 x:{json}`、完成后变输出首行，
  // 内容长度跨过阈值会让包装「有 ↔ 无」切换、行按钮重挂失焦。闩锁 + 运行中恒挂见 resolveRowTooltip
  const tipMountedRef = useRef(false);
  const rowTip = resolveRowTooltip({
    summary,
    pathParts,
    running: block.status === "running" || block.backgroundRunning === true,
    mounted: tipMountedRef.current,
    fallback: block.name,
  });
  tipMountedRef.current = rowTip.mounted;
  const rowTooltip = rowTip.content;

  // 展开区是否已有实质内容（detail / args 兜底 / diff / output）
  const hasExpandedBody = Boolean(
    detailLine || argsPreview || diff || displayOutput,
  );

  // 全量输出到手后，shell 的输出框滚到底（U3a-06 尾巴）：shell 预览是「头 + 尾」，用户点
  // 「加载完整输出」想看的是尾巴，不滚的话 <pre> 停在最顶、要手动拖。
  // ref 回调的身份只随「有没有全量 / 要不要滚」变：全量刚到手那一次重渲染 React 会先 null 再重新调用它，
  // 此时 DOM 已经换成全文、scrollHeight 是对的；之后的重渲染（流式 / 状态变）身份不变、不会再把用户拖走。
  // 行被虚拟列表卸载后带着存档里的全量重挂也会再滚一次——输出框内部的滚动位置本来就不跨挂载保留。
  // 截断的预览本身（头 + 尾，报错 / 汇总在尾部）也滚到底（R7-05）：不然展开后停在最顶、要先滚过一大段噪声头。
  // 判定在 shouldScrollOutputToEnd（纯函数）；全量到手时 hasFullText 变 → 回调身份变 → 再滚一次
  const hasFullText = fullText != null;
  const scrollOutputToEnd = shouldScrollOutputToEnd(block, hasFullText);
  // hasFullText 回调体里没用到，但它变（全量到手）必须换回调身份，React 才会重新调用 ref 再滚一次到尾——所以对这一处放行 exhaustive-deps
  /* eslint-disable react-hooks/exhaustive-deps */
  const fullOutputRef = useCallback(
    (el: HTMLPreElement | null) => {
      if (el && scrollOutputToEnd) el.scrollTop = el.scrollHeight;
    },
    [hasFullText, scrollOutputToEnd],
  );
  /* eslint-enable react-hooks/exhaustive-deps */

  // 复制输出：截断时现拉全量（不是复制滚动框里可见的那截）
  const outputCopySource = buildOutputCopySource(
    taskId,
    block,
    fullText,
    displayOutput,
    setFullText,
  );

  return (
    <div className={cn("group/tool w-full min-w-0 max-w-full", nested && "pl-0")}>
      {/* 整行 Tooltip（V4-07）：折叠行里的路径剥了 baseDir 前缀、目录段还会被省略，完整路径 / 长命令靠它看。
          顶层块和 verb group / 工作过程组里的 nested 块是同一个组件，所以都有。
          内容为空时 Tooltip 直接返回 children；内容刻意不随折叠状态变（见 toolRowTooltipText） */}
      <Tooltip content={rowTooltip}>
        <button
          type="button"
          onClick={() => setManualCollapsed(!collapsed)}
          aria-expanded={!collapsed}
          className={PROCESS_ROW_BUTTON}
        >
          <CollapseChevron open={!collapsed} />
          <ToolBlockIcon block={block} />
          <span className="shrink-0 font-medium text-foreground">
            {block.name}
          </span>
          {pathRow ? (
            // 路径摘要三段：目录可被省略（min-w-0 truncate）、文件名钉住（shrink-0）、+N/−M 钉右（shrink-0）。
            // 窄栏（task 事件流栏 ≈307px）下视觉就是「头 … 文件名  +N/−M」，不再是行尾 truncate 先吃 +N/−M 再吃文件名
            <span className="flex min-w-0 flex-1 items-baseline gap-1.5 font-mono">
              <span className="flex min-w-0 items-baseline">
                {pathRow.dir && (
                  <span data-path-dir className="min-w-0 truncate">
                    {pathRow.dir}
                  </span>
                )}
                {/* min-w-0 不能省：truncate 的 flex item 默认 min-width:auto = 整串文字宽，min 会压过 max-w-full，
                    超长文件名就溢出而不是截断（ui-conventions「min-w-0 加在自己是 nowrap 内容的那个 flex item 上」） */}
                <span
                  data-path-base
                  className="min-w-0 max-w-full shrink-0 truncate"
                >
                  {pathRow.base}
                </span>
              </span>
              {pathRow.stats && (
                <span data-path-stats className="shrink-0 tabular-nums">
                  {pathRow.stats}
                </span>
              )}
            </span>
          ) : (
            collapsed &&
            (liveTail || summary) && (
              <span
                className={cn(
                  "min-w-0 flex-1 truncate",
                  // shell 命令 / 路径用 mono，一眼可辨
                  (block.name.toLowerCase() === "shell" ||
                    block.name.toLowerCase() === "edit" ||
                    block.name.toLowerCase() === "write" ||
                    block.name.toLowerCase() === "read") &&
                    "font-mono",
                )}
              >
                {liveTail ?? summary}
              </span>
            )
          )}
          {/* 展开态的路径：点它跳 IDE、点行内其它地方仍是折叠（IdePathLink 内部 stopPropagation） */}
          {!collapsed && block.result?.filePath && !diff && (
            <IdePathLink
              linker={linker}
              path={block.result.filePath}
              className="min-w-0 flex-1 truncate font-mono"
            />
          )}
          <span className="ml-auto flex shrink-0 items-center gap-1.5">
            {statusBits.length > 0 && block.status !== "running" && (
              <span className="text-[11px] tabular-nums text-muted-foreground">
                {statusBits.join(" · ")}
              </span>
            )}
            <span className="text-[11px] tabular-nums opacity-0 transition-opacity group-hover/tool:opacity-100 group-focus-within/tool:opacity-100">
              {formatTs(block.ts)}
            </span>
          </span>
        </button>
      </Tooltip>

      {/* wait 在睡：不论折叠与否都露出「跳过等待」（task 形态没有状态行，这是唯一入口）。
          放在标题按钮外面——按钮套按钮不合法、点击也会冒泡成折叠 / 展开 */}
      {isSkippableWaitBlock(block) && (
        <div className="ml-5 mt-0.5">
          <SkipWaitButton taskId={taskId} />
        </div>
      )}

      {/* 展开 / 收起走高度动画：write 完成自动收起、用户手动点开都不再「啪」地跳 */}
      <Collapse open={!collapsed}>
        <div
          className={cn(
            "ml-5 mt-1 min-w-0 max-w-full space-y-1.5",
            PROCESS_BODY_RAIL,
          )}
        >
          {/* 一层：可读命令 / 路径；无 detailLine 时用 args 截断兜底 */}
          {(detailLine || (!displayOutput && !diff && argsPreview)) && (
            <div
              className={cn(
                "min-w-0 max-w-full text-[11px] text-muted-foreground",
                // 展开就是为了看全：折行吃满宽度，不要再 truncate 留一截空白
                "whitespace-pre-wrap break-all font-mono",
              )}
            >
              {/* detail 打头是文件路径（read 的路径 / edit 的「路径 +N/−M」）→ 路径段可点 */}
              {detailPath && filePath ? (
                <>
                  <IdePathLink linker={linker} path={filePath}>
                    {detailPath}
                  </IdePathLink>
                  {detailLine?.slice(detailPath.length)}
                </>
              ) : (
                (detailLine ?? argsPreview)
              )}
              {argsTruncatedHint && (
                <span className="ml-1.5 font-sans text-[11px] text-warning">
                  {argsTruncatedHint}
                </span>
              )}
            </div>
          )}

          {/* edit diff */}
          {diff && (
            <div className="min-w-0 max-w-full">
              <button
                type="button"
                onClick={() => setDiffCollapsed((c) => !c)}
                className="flex w-full min-w-0 cursor-pointer items-center gap-1 text-left text-[11px] text-muted-foreground hover:text-foreground"
              >
                <CollapseChevron open={!diffCollapsed} />
                {filePath ? (
                  <IdePathLink
                    linker={linker}
                    path={filePath}
                    className="min-w-0 flex-1 truncate font-mono"
                  />
                ) : (
                  <span className="min-w-0 flex-1 truncate font-mono">diff</span>
                )}
                {diffStats && (
                  <span className="shrink-0 tabular-nums">
                    +{diffStats.added}/−{diffStats.removed}
                  </span>
                )}
                {block.result?.diffTruncated && (
                  <span className="shrink-0 text-[11px] text-warning">
                    已截断
                  </span>
                )}
              </button>
              <Collapse open={!diffCollapsed}>
                <InlineDiff
                  diff={diff}
                  truncated={block.result?.diffTruncated}
                  linker={linker}
                  filePath={filePath}
                />
              </Collapse>
            </div>
          )}

          {/* 输出：running 直播 / completed 可再展开 */}
          {displayOutput && (
            <div>
              {block.status !== "running" && (
                <button
                  type="button"
                  onClick={() => setOutputOpen((o) => !o)}
                  className="flex cursor-pointer items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground"
                >
                  <CollapseChevron open={outputOpen} />
                  输出
                </button>
              )}
              <Collapse open={block.status === "running" || outputOpen}>
                <CopyableBlock
                  text={outputCopySource}
                  label="复制输出"
                  className="mt-1"
                >
                  <pre
                    ref={fullOutputRef}
                    className="max-h-48 overflow-y-auto whitespace-pre-wrap break-all rounded-md border border-border bg-card p-2 font-mono text-[11px] leading-relaxed text-muted-foreground"
                  >
                    {fullText ?? displayOutput}
                  </pre>
                </CopyableBlock>
              </Collapse>
              {/* 仅 truncated+fullPath 都有才出按钮；写盘失败只有 truncated、点开会 404。
                  点击就地拉全量替换进上面的滚动框（不再弹 Dialog——用户嫌重） */}
              <LoadFullOutputButton
                block={block}
                taskId={taskId}
                fullText={fullText}
                fullLoading={fullLoading}
                onLoaded={setFullText}
                onLoadingChange={setFullLoading}
                onEnsureOpen={() => setOutputOpen(true)}
              />
            </div>
          )}

          {/* 仍无内容：running 等输出 / 完成态无输出 */}
          {!hasExpandedBody && (
            <ExpandedEmptyPlaceholder status={block.status} />
          )}
        </div>
      </Collapse>
    </div>
  );
};

/**
 * name=updateTodos 待办清单专属卡。
 * 默认展开（清单本身就是要看的）；解析失败由分流点回退 RegularToolBlockRow。
 */
const TodoToolBlock = ({
  block,
  taskId,
  nested,
}: ToolBlockRowProps) => {
  // 清单默认展开；nested（verb 内）仍跟 defaultCollapsed。
  // 走 useRowViewState（V2-05）：用户折叠 / 展开后，行被虚拟列表卸载再滚回来不回到默认。
  // key 的行身份是合并待办块的 stableId（= 首条待办），不是最新一条 call 的 id：agent 每更新一次待办
  // id 就换一个，按 id 存的折叠态每次都落空、卡片自己弹开（R4-02）
  const [collapsed, setCollapsed] = useRowViewState<boolean>(
    toolRowViewKey(taskId, block, ROW_VIEW_FIELD.todoCollapsed),
    () => toolBlockDefaultCollapsed(block.name, nested),
  );

  const todos = useMemo(
    () => parseTodoToolArgs(block.args) ?? [],
    [block.args],
  );
  const summary = todoListSummary(todos);

  const statusIcon =
    block.status === "running" ? (
      <Loader2 className="size-3.5 shrink-0 animate-spin text-info" />
    ) : block.status === "interrupted" ? (
      <CircleSlash className="size-3.5 shrink-0 text-muted-foreground" />
    ) : block.status === "error" ? (
      <X className="size-3.5 shrink-0 text-destructive" />
    ) : (
      <Check className="size-3.5 shrink-0 text-success" />
    );

  return (
    <div className={cn("group/tool w-full min-w-0 max-w-full", nested && "pl-0")}>
      <button
        type="button"
        onClick={() => setCollapsed((c) => !c)}
        aria-expanded={!collapsed}
        className={PROCESS_ROW_BUTTON}
      >
        <CollapseChevron open={!collapsed} />
        <span className="flex size-5 shrink-0 items-center justify-center rounded-sm bg-info/15">
          <ListTodo className="size-3.5 text-info" />
        </span>
        <span className="shrink-0 rounded-sm bg-info/15 px-1.5 py-px text-[11px] font-semibold tracking-wide text-info">
          待办
        </span>
        <span className="min-w-0 flex-1 truncate tabular-nums">{summary}</span>
        {statusIcon}
        <span className="ml-auto shrink-0 text-[11px] tabular-nums opacity-0 transition-opacity group-hover/tool:opacity-100 group-focus-within/tool:opacity-100">
          {formatTs(block.ts)}
        </span>
      </button>

      <Collapse open={!collapsed}>
        <ul className={cn("ml-5 mt-1 space-y-1", PROCESS_BODY_RAIL)}>
          {todos.map((item, i) => (
            <TodoToolItemRow key={i} item={item} />
          ))}
        </ul>
      </Collapse>
    </div>
  );
};

/** 单行待办：状态图标 + 内容（truncate + title 全文） */
const TodoToolItemRow = ({ item }: { item: TodoItem }) => {
  const done = item.status === "completed";
  const cancelled = item.status === "cancelled";
  const active = item.status === "in_progress";

  return (
    <li className="flex min-w-0 items-start gap-1.5">
      <TodoStatusIcon status={item.status} />
      <Tooltip content={item.content}>
        <span
          className={cn(
            "min-w-0 flex-1 truncate text-xs leading-5",
            done && "text-muted-foreground line-through",
            cancelled && "text-muted-foreground line-through",
            active && "font-medium text-foreground",
            !done && !cancelled && !active && "text-muted-foreground",
          )}
        >
          {item.content || "（无标题）"}
        </span>
      </Tooltip>
    </li>
  );
};

const TodoStatusIcon = ({ status }: { status: TodoItem["status"] }) => {
  if (status === "completed") {
    return (
      <Check className="mt-0.5 size-3.5 shrink-0 text-success" />
    );
  }
  if (status === "in_progress") {
    // 实心点 primary：当前推进项高亮
    return (
      <span
        className="mt-1.5 size-2 shrink-0 rounded-full bg-primary"
        aria-hidden
      />
    );
  }
  if (status === "cancelled") {
    return (
      <CircleSlash className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
    );
  }
  // pending：空心圈
  return <Circle className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />;
};

/**
 * 连续对话的保活行（`loop_wait`）：模型正用 shell 前台 curl 挂在我们自己的等待接口上、等人说话。
 *
 * 为什么单开一种行（不画成普通工具块）：
 *   - 它不是命令、也不产出东西，把 curl 命令 / 协议输出摊给用户只是噪音（地址里还带着连接口令）；
 *   - 它要传达的是「会话没断、你可以直接说话」——跟普通 `wait`（在等外部条件、带「跳过等待」）是两件事，
 *     所以这里不转圈、不折叠、没有「加载完整输出」。
 * 已结束的那些根本不渲染（见 tool-display 的 mergeToolDisplayEvents）：每 10 分钟一次的心跳不该刷屏，
 * 所以屏上最多只有这一条「当前正挂着」的行。
 */
const LoopWaitBlock = ({ block, taskId }: ToolBlockRowProps) => (
  <div className="flex w-full min-w-0 max-w-full items-center gap-1.5 py-0.5">
    <Radio className="size-3.5 shrink-0 text-info" aria-hidden />
    <span className="shrink-0 text-xs font-medium text-foreground">
      会话保持中
    </span>
    <span className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground">
      {LOOP_WAIT_DETAIL}
    </span>
    {block.status === "running" ? (
      <SkipWaitButton taskId={taskId} label="结束保持" />
    ) : null}
  </div>
);

const ToolBlockRowImpl = (props: ToolBlockRowProps) => {
  // task 子代理：走专属卡片（独立组件，避免 hooks 条件分支）
  if (props.block.name.toLowerCase() === "task") {
    return <TaskSubagentBlock {...props} />;
  }
  // 答完保持连接（loop_wait）：专属的「会话保持中」行
  if (props.block.name.toLowerCase() === LOOP_WAIT_TOOL_NAME) {
    return <LoopWaitBlock {...props} />;
  }
  // updateTodos：解析成功才走专属卡；失败回退普通行（别渲空清单）
  if (isTodoTool(props.block.name) && parseTodoToolArgs(props.block.args)) {
    return <TodoToolBlock {...props} />;
  }
  return <RegularToolBlockRow {...props} />;
};

export const ToolBlockRow = memo(ToolBlockRowImpl);

// ---------- verb group ----------

const ToolVerbGroupRowImpl = ({
  group,
  taskId,
}: {
  group: ToolVerbGroup;
  taskId: string;
}) => {
  // 默认折叠成一行（GB group_tool_verbs）；展开态进存档，滚走再滚回来不丢（V2-05）
  const [collapsed, setCollapsed] = useRowViewState<boolean>(
    verbGroupViewKey(taskId, group, ROW_VIEW_FIELD.verbCollapsed),
    true,
  );
  return (
    <div className="group/verb">
      <button
        type="button"
        onClick={() => setCollapsed((c) => !c)}
        aria-expanded={!collapsed}
        className={PROCESS_ROW_BUTTON}
      >
        <CollapseChevron open={!collapsed} />
        <Check className="size-3.5 shrink-0 text-success" />
        <span className="min-w-0 flex-1 truncate">{verbGroupLabel(group)}</span>
        <span className="ml-auto shrink-0 text-[11px] tabular-nums opacity-0 transition-opacity group-hover/verb:opacity-100 group-focus-within/verb:opacity-100">
          {formatTs(group.ts)}
        </span>
      </button>
      <Collapse open={!collapsed}>
        <div className="ml-5 mt-0.5 space-y-0.5 border-l border-border pl-2">
          {group.members.map((m) => (
            <ToolBlockRow
              key={streamItemStableId(m)}
              block={m}
              taskId={taskId}
              nested
            />
          ))}
        </div>
      </Collapse>
    </div>
  );
};

export const ToolVerbGroupRow = memo(ToolVerbGroupRowImpl);
