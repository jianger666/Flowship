"use client";

/**
 * Action artifact 面板（V0.6 重写、原 phase artifact 面板）
 *
 * V0.6 变更：
 *   - 接收 `action: ActionRecord` 而非 `phase: PhaseState`
 *   - 拉 artifact 内容走 `fetchActionRevisions(taskId, actionId)`、自己异步加载
 *   - 修订对比走 `fetchActionDiff(taskId, actionId, from, to)` + buildRevisionView 内联渲染
 *   - PHASE_LABEL → ACTION_LABEL
 *   - looksLikeArtifactRef 返 { n, type }、点击切到目标 action（父组件自己根据 n+type 在 task.actions 里查）
 *
 * 保留：
 *   - 正文常显 +「修订」开关（原 Diff tab 已退役）
 *   - revision 对比基准下拉
 *   - inline code 路径 → cursor:// 跳转
 *   - 红点提示「有未看 revision」（按 actionId 维度记 localStorage）
 *
 * Content 加载策略：
 *   - 进 action / action.endedAt 变化（agent 写完 artifact 后会 setActionStatus）→ 重拉
 *   - revisions 列表跟 content 同一接口返回（`fetchActionRevisions`）、节省一次 fetch
 */

import dynamic from "next/dynamic";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  FileText,
  Gamepad2,
  ListChecks,
  Loader2,
  Plus,
  Send,
  Share2,
  ShieldCheck,
  Trash2,
  XCircle,
} from "lucide-react";
import { toast } from "sonner";
import {
  Streamdown,
  defaultRemarkPlugins,
  type Components,
  type ThemeInput,
} from "streamdown";
import { code as streamdownCode } from "@streamdown/code";
import { math as streamdownMath } from "@streamdown/math";
import { cjk as streamdownCjk } from "@streamdown/cjk";
import "katex/dist/katex.min.css";
import "streamdown/styles.css";

// Streamdown 插件 / 主题（模块级一份、Shiki 高亮器有初始化开销）
const ARTIFACT_STREAMDOWN_PLUGINS = {
  code: streamdownCode,
  // 带外部资源预扫闸的 mermaid（不能用上游单例：标签里的 <img> / url() 渲染即发请求，R7-1），与对话 / 修订视图共用同一份
  mermaid: GATED_MERMAID,
  math: streamdownMath,
  cjk: streamdownCjk,
};
const ARTIFACT_SHIKI_THEME: [ThemeInput, ThemeInput] = [
  "github-light",
  "github-dark",
];
// remark 插件：带上 defaultRemarkPlugins（含 gfm）再追加自定义（同 markdown-text）
const ARTIFACT_REMARK_PLUGINS = [
  ...Object.values(defaultRemarkPlugins),
  remarkCodeReference,
  remarkKeepTrailingUnderscore,
  remarkTrimAutolinkCjk,
  remarkUrlCodeLink,
];

import { MarkdownLink } from "@/components/markdown-link";
import {
  GATED_MERMAID,
  MARKDOWN_PROSE_DOCUMENT,
  STREAMDOWN_CONTROLS,
  STREAMDOWN_REHYPE_PLUGINS,
} from "@/components/markdown-text";
import { DeliveryReceiptBanner } from "@/components/tasks/delivery-receipt-banner";
import { EventStreamSearchBar } from "@/components/tasks/event-stream-search-bar";
import { insertIntoComposer } from "@/lib/composer-insert-bridge";
import { ShareToGroupDialog } from "@/components/tasks/share-to-group-dialog";
import { Button } from "@/components/ui/button";
import { ChoiceButton } from "@/components/ui/choice-button";
import { Tooltip } from "@/components/ui/tooltip";
import { MarkdownImage } from "@/components/ui/image-preview";
import { LoadingState } from "@/components/ui/loading-state";
import { Picker } from "@/components/ui/picker";
import {
  SelectionFloatButton,
  useSelectionFloat,
} from "@/components/ui/selection-float";
import { useShareToGroup } from "@/hooks/use-share-to-group";
import {
  wrapLocalMarkdownImageDestinations,
  wrapLocalMarkdownLinkDestinations,
} from "@/lib/local-image-src";
import { extractMrUrlsFromText } from "@/lib/mr-inbox";
import {
  SHARE_TO_GROUP_CONTENT_MAX,
  buildSelectionShareInput,
} from "@/lib/share-to-group";
import {
  LocalFileLink,
  LocalFilePathSegments,
  useLocalFilePathLinker,
  type LocalFilePathLinker,
} from "@/components/ui/local-file-link";
import { resolveLocalFileAbsolute } from "@/components/ui/local-file-preview-context";
import { jumpRevisionHit } from "@/lib/revision-hit";
import { normalizeArtifactSearchQuery } from "@/lib/artifact-search";
import {
  applyDomSearchHighlights,
  clearDomSearchHighlights,
  findRootDomSearchMatches,
  scrollDomSearchMatchIntoView,
  type DomSearchMatch,
} from "@/lib/dom-text-search";
import {
  ARTIFACT_SEARCH_FOCUS_EVENT,
  setActivePaneSearchScope,
} from "@/lib/pane-search";
import {
  stabilizeOccurrenceIndex,
  stepOccurrenceIndex,
} from "@/lib/text-search-highlight";
import {
  hasValidRepoPrefix,
  looksLikeArtifactRef,
  looksLikePath,
  parsePathSegments,
  pathDisplayLabel,
  type ActionArtifactRef,
} from "@/lib/path-utils";
import { remarkCodeReference } from "@/lib/remark-code-reference";
import { remarkKeepTrailingUnderscore } from "@/lib/remark-keep-trailing-underscore";
import { remarkTrimAutolinkCjk } from "@/lib/remark-trim-autolink-cjk";
import { remarkUrlCodeLink } from "@/lib/remark-url-code-link";
import { ACTION_LABEL_EN, ACTION_LABEL_SHORT } from "@/lib/task-display";

/** toolbar 展示用（与 md-revision.RevisionStats 结构对齐，避免 panel 依赖 md-revision 运行时） */
type RevisionToolbarStats = {
  ins: number;
  del: number;
  degraded?: boolean;
};

// 修订视图懒加载（含 Streamdown 修订插件 + buildRevisionView），关修订时不进主 chunk
const ArtifactRevisionView = dynamic(
  () =>
    import("@/components/tasks/artifact-revision-view").then(
      (m) => m.ArtifactRevisionView,
    ),
  {
    ssr: false,
    loading: () => <LoadingState variant="block" label="加载修订…" />,
  },
);

// 恐龙快跑懒加载：内联 canvas 引擎较重、且只要客户端；不拖任务页首屏
const DinoRunner = dynamic(
  () =>
    import("@/components/games/dino-runner").then((m) => m.DinoRunner),
  {
    ssr: false,
    loading: () => <LoadingState variant="block" label="加载游戏…" />,
  },
);
import { fetchActionDiff, fetchActionRevisions } from "@/lib/task-store";
import {
  type ActionRecord,
  type ArtifactRevision,
} from "@/lib/types";

// artifact-panel 的标题用「中文（英文）」复合形式
// V0.7：中文部分用 SHORT、跟 timeline 同口径——build 全工作区统一叫「实现」、不再「改代码」
const formatActionTitle = (type: string) => {
  const short = ACTION_LABEL_SHORT[type] ?? type;
  const en = ACTION_LABEL_EN[type];
  return en ? `${short} (${en})` : short;
};

// 短时间格式（dropdown 选项用）：MM-DD HH:mm
const pad2 = (n: number) => String(n).padStart(2, "0");
const formatShortTime = (ts: number): string => {
  const d = new Date(ts);
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};

// artifact 读到空、但 action 已是「该有产物」态时的退避重试参数
// 修「agent 产出了 artifact、但页面停在『没有产物』、要手动刷新 / 切 tab 才看到」：
// 产出那一刻文件刚落盘 / agent 调 submit_work 与写文件有时序差、一次性拉可能读到 null、
// 之后 action.status 不再变 effect 就不会重拉 → 退避重试几次自愈。
//
// V0.6.12 实测加码：agent 第一次 edit 新 artifact 因工具参数名（contents/content）写失败、
// 却抢跑调 submit_work 标了 awaiting_ack（meta 已写 artifactPath、文件却还不存在）、
// 2~3s 后才 thinking「写入失败」并重写落盘——原 5×800ms=4s 固定退避刚好差 ~2s 没等到、
// 停在「没有产物」要切 tab 才出。改指数退避、总时长拉到 ~28s 覆盖 agent 重写落盘的延迟。
const ARTIFACT_LOAD_MAX_RETRIES = 8;
const ARTIFACT_LOAD_BASE_MS = 800; // 首次退避间隔（之后 ×1.7 指数增长）
const ARTIFACT_LOAD_MAX_MS = 5000; // 单次退避上限（指数增长封顶、避免越等越久）

// localStorage key：分 task × actionId 维度
const seenStorageKey = (taskId: string, actionId: string) =>
  `flowship:artifact-revisions-seen:${taskId}:${actionId}`;

const readSeenTs = (taskId: string, actionId: string): number => {
  if (typeof window === "undefined") return 0;
  try {
    const raw = window.localStorage.getItem(seenStorageKey(taskId, actionId));
    if (!raw) return 0;
    const n = Number(raw);
    return Number.isFinite(n) ? n : 0;
  } catch {
    return 0;
  }
};

const writeSeenTs = (taskId: string, actionId: string, ts: number) => {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(seenStorageKey(taskId, actionId), String(ts));
  } catch {
    // 忽略 quota 失败
  }
};

// 返回体断言成 Streamdown Components——我们的 a/img/code 用宽松 props（string|Blob 等）、
// 跟 Streamdown 严格签名对不上、运行时形状兼容
const buildMarkdownComponents = (
  linker: LocalFilePathLinker,
  repoShortNames: string[] | undefined,
  onArtifactRefClick: ((ref: ActionArtifactRef) => void) | undefined,
): Components => (({
  // markdown 原生链接：http(s) 新窗口 / 系统浏览器、相对路径降级纯文本（V0.7.7）
  a: MarkdownLink,
  // markdown 内嵌图（![]()）走统一组件、点击站内看大图（V0.8.8）
  img: MarkdownImage,
  // 只覆盖 **inline code**（走 Streamdown 的 inlineCode 槽、原来覆盖 code
  // 会连 fenced 一起接管、fenced 失去 Shiki 高亮）——fenced 交给 code 插件的 CodeBlock。
  // inline code 里识别文件路径 / artifact 引用、转可点（预览 Sheet / 跳 action）
  inlineCode: ({
    children,
    ...rest
  }: {
    children?: React.ReactNode;
    [key: string]: unknown;
  }) => {
    const text = String(children ?? "");
    const ref = looksLikeArtifactRef(text);
    if (ref && onArtifactRefClick) {
      return (
        <Tooltip content={`跳到 ${ACTION_LABEL_SHORT[ref.type] ?? ref.type} action #${ref.n}`}>
          <button
            type="button"
            className="group cursor-pointer bg-transparent p-0 align-baseline"
            onClick={() => onArtifactRefClick(ref)}
          >
            <span className="font-mono text-[0.85em] text-info underline-offset-2 group-hover:underline">
              {text}
            </span>
          </button>
        </Tooltip>
      );
    }
    if (looksLikePath(text)) {
      const prefixOk = hasValidRepoPrefix(text, repoShortNames);
      const resolved = prefixOk ? resolveLocalFileAbsolute(text, linker.baseDir) : null;
      const parsed = parsePathSegments(text);
      if (resolved && parsed && parsed.segments.length > 1) {
        return (
          <LocalFilePathSegments
            linker={linker}
            parsedPath={parsed.path}
            segments={parsed.segments}
            showActions
          />
        );
      }
      if (!resolved) {
        return (
          <Tooltip
            content={
              prefixOk
                ? text
                : `${text}\n（路径缺少仓名前缀、定位不到文件、无法预览）`
            }
          >
            <span {...rest}>
              <span className="font-mono text-[0.85em] text-foreground">{text}</span>
            </span>
          </Tooltip>
        );
      }
      return (
        <LocalFileLink
          linker={linker}
          path={text}
          showActions
          linkClassName="font-mono text-[0.85em] text-info underline-offset-2 hover:underline"
        >
          {pathDisplayLabel(resolved.absolute)}
        </LocalFileLink>
      );
    }
    return <code {...rest}>{children}</code>;
  },
}) as unknown as Components);

export interface VerificationRunSummary {
  label: string;
  status: "pass" | "fail" | "ran";
}

interface AcceptanceItem {
  id: string;
  text: string;
  actionLabel: string;
  done: boolean;
  evidence: "人工确认" | "工具实跑";
}

const acceptanceStorageKey = (taskId: string) =>
  `flowship:acceptance-checklist:${taskId}`;

const loadAcceptanceItems = (taskId: string): AcceptanceItem[] => {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(acceptanceStorageKey(taskId));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as AcceptanceItem[]) : [];
  } catch {
    return [];
  }
};

const saveAcceptanceItems = (taskId: string, items: AcceptanceItem[]) => {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(acceptanceStorageKey(taskId), JSON.stringify(items));
  } catch {
    /* ignore */
  }
};

interface Props {
  action: ActionRecord;
  taskId: string;
  baseDir?: string;
  /** 多仓 task 的仓短名清单（相对 baseDir）、用于路径前缀校验；单仓不传 = 不校验 */
  repoShortNames?: string[];
  onArtifactRefClick?: (ref: ActionArtifactRef) => void;
  /**
   * 是否可「分享到需求群 / 打开需求群」。日常任务（无飞书链接）与需求任务一样可用（群关联只存在任务本地、
   * 不依赖工作项），所以详情页现在恒传 true；保留为 prop 只是让别处复用产物面板时能关掉。缺省 false。
   */
  canShareToGroup?: boolean;
  /** 已绑定的飞书需求群名 / chatId（用于分享确认弹窗明确展示目标群） */
  groupName?: string;
  chatId?: string;
  /** #07d：由任务事件流提取的本轮真实命令验证记录（只读、稳定引用） */
  verificationRuns?: VerificationRunSummary[];
}

const revisionOptionLabel = (
  rev: ArtifactRevision,
  idxInDesc: number,
  total: number,
): string => {
  const time = formatShortTime(rev.timestamp);
  if (idxInDesc === 0) return `${time}（上次）`;
  if (idxInDesc === total - 1) return `${time}（初版）`;
  return time;
};

const ArtifactPanelImpl = ({
  action,
  taskId,
  baseDir,
  repoShortNames,
  onArtifactRefClick,
  canShareToGroup = false,
  groupName,
  chatId,
  verificationRuns,
}: Props) => {
  const actionTitle = formatActionTitle(action.type);
  const pathLinker = useLocalFilePathLinker(baseDir);
  // 依赖里的 repoShortNames / onArtifactRefClick 必须由调用方稳定住（页面里是 useMemo / useCallback）：
  // Streamdown 的 Block 比较器逐键比 components，任何一项换引用 = 整篇产物 markdown 重渲（V11-07）
  const markdownComponents = useMemo(
    () => buildMarkdownComponents(pathLinker, repoShortNames, onArtifactRefClick),
    [pathLinker, repoShortNames, onArtifactRefClick],
  );
  // 分享到需求群（确认 dialog + API；canShareToGroup=false 不渲按钮）
  // guideDialog = bot 不在群时的手动添加引导（叠在确认 dialog 之上、加完可原地重试）
  const { runShare, guideDialog } = useShareToGroup();
  const [shareOpen, setShareOpen] = useState(false); // 分享确认 dialog 开关
  const [sharing, setSharing] = useState(false); // 整份产物分享飞行中、防双击
  const [sharingSelection, setSharingSelection] = useState(false); // 选中段分享飞行中
  // #16b：轻量验收清单（按任务持久化，空时不占视觉）
  const [acceptanceItems, setAcceptanceItems] = useState<AcceptanceItem[]>(() =>
    loadAcceptanceItems(taskId),
  );
  const [acceptanceOpen, setAcceptanceOpen] = useState(false);
  const [newAcceptanceText, setNewAcceptanceText] = useState("");
  useEffect(() => {
    setAcceptanceItems(loadAcceptanceItems(taskId));
  }, [taskId]);
  const updateAcceptance = useCallback(
    (updater: (prev: AcceptanceItem[]) => AcceptanceItem[]) => {
      setAcceptanceItems((prev) => {
        const next = updater(prev);
        saveAcceptanceItems(taskId, next);
        return next;
      });
    },
    [taskId],
  );
  const addAcceptanceItem = useCallback(
    (rawText: string) => {
      const text = rawText.trim();
      if (!text) return;
      updateAcceptance((prev) => [
        ...prev,
        {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          text,
          actionLabel: `#${action.n} ${ACTION_LABEL_SHORT[action.type] ?? action.type}`,
          done: false,
          evidence: "人工确认",
        },
      ]);
      setNewAcceptanceText("");
    },
    [action.n, action.type, updateAcceptance],
  );

  // 产物栏内联搜索
  const [searchActive, setSearchActive] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchHitIndex, setSearchHitIndex] = useState(-1);
  const [searchHitCount, setSearchHitCount] = useState(0);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchMatchesRef = useRef<DomSearchMatch[]>([]);
  const lastSearchQueryRef = useRef("");

  const activateArtifactSearch = useCallback(() => {
    setActivePaneSearchScope("artifact");
    setSearchActive(true);
    searchInputRef.current?.focus();
    requestAnimationFrame(() => {
      requestAnimationFrame(() => searchInputRef.current?.focus());
    });
  }, []);

  const closeArtifactSearch = useCallback(() => {
    setSearchActive(false);
    setSearchQuery("");
    setSearchHitIndex(-1);
    setSearchHitCount(0);
  }, []);

  useEffect(() => {
    const onFocusSearch = () => activateArtifactSearch();
    window.addEventListener(ARTIFACT_SEARCH_FOCUS_EVENT, onFocusSearch);
    return () =>
      window.removeEventListener(ARTIFACT_SEARCH_FOCUS_EVENT, onFocusSearch);
  }, [activateArtifactSearch]);

  useEffect(() => {
    closeArtifactSearch();
    lastSearchQueryRef.current = "";
  }, [action.id, closeArtifactSearch]);

  const [revisionOn, setRevisionOn] = useState(false); // 修订开关：开则正文变内联修订视图
  // 运行中默认视图偏好（#06c）：支持「进度 / 休息一下」切换；减少动态效果下默认进度
  const pickDefaultRunningView = useCallback((): "progress" | "game" => {
    if (typeof window === "undefined") return "progress";
    try {
      const saved = window.localStorage.getItem("flowship:running-panel-view");
      if (saved === "progress" || saved === "game") return saved;
    } catch {
      /* ignore */
    }
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      return "progress";
    }
    return "game";
  }, []);
  const [panelView, setPanelView] = useState<"artifact" | "progress" | "game">(() =>
    action.status === "running" ? pickDefaultRunningView() : "artifact",
  );
  const [nowTick, setNowTick] = useState(() => Date.now());
  useEffect(() => {
    if (panelView !== "progress" || action.status !== "running") return;
    const id = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [panelView, action.status]);
  const switchPanelView = useCallback((next: "artifact" | "progress" | "game") => {
    setPanelView(next);
    if (next === "progress" || next === "game") {
      try {
        window.localStorage.setItem("flowship:running-panel-view", next);
      } catch {
        /* ignore */
      }
    }
  }, []);
  // 本 action 是否已做过「自动进游戏」——用户手动切回产物后不再强拉回游戏
  const autoGameAppliedRef = useRef(false);
  // 本 action 是否已提示过「产物已生成」——从无到有只 toast 一次
  const artifactToastShownRef = useRef(false);
  // 上一次「加载完成后」是否有产物：null = 初始加载还没出结果。
  // 三态是为了区分「挂载后亲眼看到的从无到有」（该 toast）和「remount 时产物本来
  // 就在」（静默显示、不打扰）——从设置页返回会 remount、二态版会误弹（用户实测踩过）
  const prevHadArtifactRef = useRef<boolean | null>(null);
  // 小恐龙是否在局中（onStart/onGameOver 维护）——产物到达时据此决定立即切回还是等局末
  const gamePlayingRef = useRef(false);
  // 产物到达时正在局中 → 记「局末自动切回」标记、Game over 时消费
  const pendingReturnRef = useRef(false);
  // 局末切回的延迟 timer（留 1.5s 看一眼分数）；卸载/手动切走时清理
  const returnTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // artifact 正文（异步加载）+ 文件名
  const [currentArtifact, setCurrentArtifact] = useState<{
    content: string;
    filename: string;
  } | null>(null);
  // 初始 true：组件（含按 action.id remount）一挂载就要拉产物、
  // 首帧直接走「加载产物…」、不闪上一个 action 的内容、也不误显「没有产物」。
  const [contentLoading, setContentLoading] = useState(true);
  // 拉产物失败文案（null = 无错）。失败 ≠ 没有产物：以前请求失败（断网 / 5xx）退避重试耗尽后
  // 只 console.warn、落到 !currentArtifact 分支显示「没有产物」，把「没拉到」说成「不存在」。
  const [loadError, setLoadError] = useState<string | null>(null);
  // 强制重拉产物（失败态「重试」按钮递增）
  const [loadRetryKey, setLoadRetryKey] = useState(0);
  // revision 列表
  const [revisions, setRevisions] = useState<ArtifactRevision[]>([]);
  // 对比基准时间戳（默认最新快照 =「上次」）
  const [compareFromTs, setCompareFromTs] = useState<number | null>(null);
  // 修订对比两端全文（开修订后拉取）
  const [diffData, setDiffData] = useState<{
    from: { content: string; timestamp: number };
    to: { content: string; timestamp: number | null };
  } | null>(null);
  // 拉对比全文中
  const [diffLoading, setDiffLoading] = useState(false);
  // 拉对比失败文案（null = 无错）；失败时修订区展示 + 重试，避免假「加载修订…」
  const [diffError, setDiffError] = useState<string | null>(null);
  // 子组件算完后回传的词级统计（toolbar +/−）
  const [revisionStats, setRevisionStats] = useState<RevisionToolbarStats | null>(
    null,
  );
  // 强制重拉 diff（重试按钮递增）
  const [diffRetryKey, setDiffRetryKey] = useState(0);
  // localStorage 已读最大 revision timestamp
  const [seenTsLoaded, setSeenTsLoaded] = useState<number>(0);
  // 「上一处 / 下一处」当前 hit 下标（-1 = 尚未跳过）
  const hitIndexRef = useRef(-1);
  // 修订正文滚动容器（跳转 scrollIntoView 用）
  const scrollRef = useRef<HTMLDivElement>(null);
  // 切 action 时读最新 status（不把 status 放进 reset effect 依赖，避免交卷后强切视图）
  const actionStatusRef = useRef(action.status);
  actionStatusRef.current = action.status;

  // 选中正文一段 → 浮「分享到群」（与事件流「引用」同一个公共件）。
  // 修订视图下关掉：那时正文是 diff 标记、选出来的片段带增删痕迹、发出去没意义
  const {
    containerRef: contentRef,
    selection: shareSelection,
    onMouseUp: onContentMouseUp,
    clear: clearShareSelection,
  } = useSelectionFloat({
    enabled: canShareToGroup && !revisionOn,
    maxLength: SHARE_TO_GROUP_CONTENT_MAX,
  });

  // action 维度的「已看」状态：进 action 时读、切 action 时重置
  useEffect(() => {
    setSeenTsLoaded(readSeenTs(taskId, action.id));
    setRevisionOn(false);
    setDiffData(null);
    setDiffError(null);
    setRevisionStats(null);
    hitIndexRef.current = -1;
    // 切 action（或 remount）按自动规则重算默认视图：running → 先默认游戏（等待产物）
    autoGameAppliedRef.current = false;
    artifactToastShownRef.current = false;
    prevHadArtifactRef.current = null;
    const defaultRunning = actionStatusRef.current === "running";
    setPanelView(defaultRunning ? pickDefaultRunningView() : "artifact");
    if (defaultRunning) autoGameAppliedRef.current = true;
  }, [taskId, action.id, pickDefaultRunningView]);

  // 同 action 内：推进刚变为 running 且还没有产物 → 自动切到运行视图（只自动一次）
  useEffect(() => {
    if (autoGameAppliedRef.current) return;
    if (action.status === "running" && !currentArtifact) {
      setPanelView(pickDefaultRunningView());
      autoGameAppliedRef.current = true;
    }
  }, [action.status, currentArtifact, pickDefaultRunningView]);

  // 产物从无到有、且用户还停在游戏视图 → 自动切回策略（2026-07-15 用户拍板）：
  // - 没在局中（Game over / 没开跑）→ 直接自动切回产物
  // - 正在局中 → 不打断、toast 带「查看产物」按钮；这局 Game over 后停 1.5s（看眼分数）自动切回
  // 只认「挂载后亲眼看到的 无→有」（基线 false → true）；remount 时产物本来就在
  //（基线 null → true）静默显示产物、不弹 toast——从设置页返回等场景不重复打扰
  useEffect(() => {
    if (contentLoading) return; // 加载中不动基线：还没出结果、谈不上「无→有」
    const hasArtifact = !!currentArtifact;
    const prev = prevHadArtifactRef.current;
    prevHadArtifactRef.current = hasArtifact;
    if (
      !hasArtifact ||
      prev === true ||
      (panelView !== "game" && panelView !== "progress") ||
      artifactToastShownRef.current
    ) {
      return;
    }
    artifactToastShownRef.current = true;
    if (prev === null) {
      // 初始加载就有产物（remount）：游戏是默认视图不是用户选的、直接静默纠正
      setPanelView("artifact");
      return;
    }
    if (gamePlayingRef.current) {
      pendingReturnRef.current = true;
      toast.success("产物已生成、这局结束后自动切回", {
        duration: 10_000,
        action: {
          label: "立即查看",
          onClick: () => {
            pendingReturnRef.current = false;
            setPanelView("artifact");
          },
        },
      });
    } else {
      setPanelView("artifact");
      toast.success("产物已生成");
    }
  }, [currentArtifact, panelView, contentLoading]);

  // 手动切走 / 卸载时清掉局末切回的余波（防切走后 timer 又把视图拽回来）
  useEffect(() => {
    if (panelView !== "game") {
      pendingReturnRef.current = false;
      if (returnTimerRef.current) {
        clearTimeout(returnTimerRef.current);
        returnTimerRef.current = null;
      }
    }
  }, [panelView]);
  useEffect(
    () => () => {
      if (returnTimerRef.current) clearTimeout(returnTimerRef.current);
    },
    [],
  );

  // artifact 内容 + revision 列表一起拉
  // 依赖：action.id + action.endedAt（agent 写完 artifact 会 patchAction(endedAt) ）+ action.status
  // status / endedAt 变化时正文应该刷新
  //
  // 兜底重试：action 已进入「该有产物」态（awaiting_ack / completed）却读到空、
  // 大概率是产出那一刻文件刚落盘 / SSE 事件时序、退避重试几次直到读到（见顶部常量注释）。
  useEffect(() => {
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let tries = 0;
    // 这些状态下 agent 已交卷、artifact 文件理应存在；读到空 = 时序、值得重试
    const shouldHaveArtifact =
      action.status === "awaiting_ack" || action.status === "completed";
    const load = async () => {
      setContentLoading(true);
      // 本次是否安排了重试：是的话保持 loading 态、避免重试间隙闪「没有产物」
      let willRetry = false;
      try {
        const data = await fetchActionRevisions(taskId, action.id);
        if (cancelled) return;
        setLoadError(null);
        setCurrentArtifact(data.current);
        setRevisions(data.revisions);
        setCompareFromTs((cur) => {
          if (data.revisions.length === 0) return null;
          if (cur != null && data.revisions.some((r) => r.timestamp === cur)) {
            return cur;
          }
          return data.revisions[data.revisions.length - 1]!.timestamp;
        });
        // 读到空但理应有产物（agent 抢跑标 awaiting_ack / 重写未落盘）→ 指数退避重试
        if (
          !data.current &&
          shouldHaveArtifact &&
          tries < ARTIFACT_LOAD_MAX_RETRIES
        ) {
          const delay = Math.min(
            ARTIFACT_LOAD_BASE_MS * 1.7 ** tries,
            ARTIFACT_LOAD_MAX_MS,
          );
          tries += 1;
          willRetry = true;
          retryTimer = setTimeout(() => void load(), delay);
        }
      } catch (err) {
        if (cancelled) return;
        console.warn("[artifact-panel] fetch revisions 失败", err);
        if (shouldHaveArtifact && tries < ARTIFACT_LOAD_MAX_RETRIES) {
          const delay = Math.min(
            ARTIFACT_LOAD_BASE_MS * 1.7 ** tries,
            ARTIFACT_LOAD_MAX_MS,
          );
          tries += 1;
          willRetry = true;
          retryTimer = setTimeout(() => void load(), delay);
        }
        // 没有后续重试了 = 这次是最终失败：落错误态（有旧正文时面板仍显示旧正文、不受影响）
        if (!willRetry) {
          setLoadError(err instanceof Error ? err.message : "加载产物失败");
        }
      } finally {
        if (!cancelled && !willRetry) setContentLoading(false);
      }
    };
    void load();
    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
    };
    // V0.6.12：依赖里加 action.artifactUpdatedAt——agent 每次写成功后端会刷新它、
    // 这里据此事件驱动重拉（不再只靠退避猜落盘时刻、根治「产出后停在『没有产物』」）
  }, [
    taskId,
    action.id,
    action.endedAt,
    action.status,
    action.artifactPath,
    action.artifactUpdatedAt,
    loadRetryKey,
  ]);

  // 修订开启时拉对比两端全文
  useEffect(() => {
    if (!revisionOn || compareFromTs == null) {
      setDiffData(null);
      setDiffError(null);
      setRevisionStats(null);
      return;
    }
    let cancelled = false;
    const load = async () => {
      setDiffLoading(true);
      setDiffError(null);
      try {
        const data = await fetchActionDiff(
          taskId,
          action.id,
          compareFromTs,
          "current",
        );
        if (cancelled) return;
        setDiffData(data);
        hitIndexRef.current = -1;
      } catch (err) {
        if (cancelled) return;
        console.warn("[artifact-panel] fetch diff 失败", err);
        setDiffData(null);
        setDiffError(
          err instanceof Error ? err.message : "加载修订对比失败",
        );
      } finally {
        if (!cancelled) setDiffLoading(false);
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [revisionOn, compareFromTs, taskId, action.id, diffRetryKey]);

  const handleRevisionStatsChange = useCallback(
    (stats: RevisionToolbarStats | null) => {
      setRevisionStats(stats);
    },
    [],
  );

  const handleDiffRetry = useCallback(() => {
    setDiffRetryKey((k) => k + 1);
  }, []);

  const handleLoadRetry = useCallback(() => {
    setLoadRetryKey((k) => k + 1);
  }, []);

  const hasUnseen = useMemo(
    () =>
      !revisionOn && revisions.some((r) => r.timestamp > seenTsLoaded),
    [revisions, seenTsLoaded, revisionOn],
  );

  const maxRevisionTs = useMemo(
    () =>
      revisions.length > 0
        ? revisions[revisions.length - 1]!.timestamp
        : 0,
    [revisions],
  );

  const revisionsDesc = useMemo(() => [...revisions].reverse(), [revisions]);

  const markRevisionsSeen = useCallback(() => {
    if (maxRevisionTs > 0 && maxRevisionTs > seenTsLoaded) {
      writeSeenTs(taskId, action.id, maxRevisionTs);
      setSeenTsLoaded(maxRevisionTs);
    }
  }, [maxRevisionTs, seenTsLoaded, taskId, action.id]);

  const handleRevisionToggle = useCallback(
    (next: boolean) => {
      setRevisionOn(next);
      if (next) markRevisionsSeen();
      else hitIndexRef.current = -1;
    },
    [markRevisionsSeen],
  );

  const handleJumpHit = useCallback((direction: "prev" | "next") => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    hitIndexRef.current = jumpRevisionHit(
      scroller,
      direction,
      hitIndexRef.current,
    );
  }, []);

  const artifactBody = currentArtifact?.content ?? "";
  const isSearchFiltering =
    searchActive &&
    !revisionOn &&
    normalizeArtifactSearchQuery(searchQuery).length > 0;

  useEffect(() => {
    if (!isSearchFiltering) {
      setSearchHitIndex(-1);
      setSearchHitCount(0);
      return;
    }
    setSearchHitIndex((prev) =>
      stabilizeOccurrenceIndex(prev, searchHitCount),
    );
  }, [isSearchFiltering, searchHitCount]);

  const goToSearchHit = useCallback((index: number) => {
    if (index < 0 || index >= searchHitCount) return;
    setSearchHitIndex(index);
  }, [searchHitCount]);

  const goToNextSearchHit = useCallback(() => {
    const next = stepOccurrenceIndex(
      searchHitIndex,
      searchHitCount,
      "next",
    );
    if (next >= 0) goToSearchHit(next);
  }, [goToSearchHit, searchHitCount, searchHitIndex]);

  const goToPrevSearchHit = useCallback(() => {
    const prev = stepOccurrenceIndex(
      searchHitIndex,
      searchHitCount,
      "prev",
    );
    if (prev >= 0) goToSearchHit(prev);
  }, [goToSearchHit, searchHitCount, searchHitIndex]);

  useEffect(() => {
    if (!isSearchFiltering || searchHitCount === 0) return;
    if (lastSearchQueryRef.current !== searchQuery) {
      lastSearchQueryRef.current = searchQuery;
      goToSearchHit(0);
    }
  }, [goToSearchHit, isSearchFiltering, searchHitCount, searchQuery]);

  useEffect(() => {
    const root = contentRef.current;
    if (!root || !isSearchFiltering || panelView !== "artifact") {
      searchMatchesRef.current = [];
      clearDomSearchHighlights(
        "flowship-artifact-search",
        "flowship-artifact-search-active",
      );
      return;
    }

    let frame = 0;
    const refresh = () => {
      frame = 0;
      const matches = findRootDomSearchMatches(root, searchQuery);
      searchMatchesRef.current = matches;
      setSearchHitCount((count) =>
        count === matches.length ? count : matches.length,
      );
      applyDomSearchHighlights(
        matches,
        "flowship-artifact-search",
        "flowship-artifact-search-active",
        (match) => match.ownerOccurrenceIndex === searchHitIndex,
      );
    };
    const scheduleRefresh = () => {
      if (frame) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(refresh);
    };
    scheduleRefresh();
    const observer = new MutationObserver(scheduleRefresh);
    observer.observe(root, { childList: true, subtree: true, characterData: true });
    return () => {
      observer.disconnect();
      if (frame) cancelAnimationFrame(frame);
      clearDomSearchHighlights(
        "flowship-artifact-search",
        "flowship-artifact-search-active",
      );
    };
  }, [
    artifactBody,
    contentRef,
    isSearchFiltering,
    panelView,
    searchHitIndex,
    searchQuery,
  ]);

  useEffect(() => {
    if (!isSearchFiltering || searchHitIndex < 0) return;
    const frame = requestAnimationFrame(() => {
      scrollDomSearchMatchIntoView(searchMatchesRef.current[searchHitIndex]);
    });
    return () => cancelAnimationFrame(frame);
  }, [isSearchFiltering, searchHitIndex]);

  // ---- 渲染 ----
  // 整页 loading：仅「产物」视图且尚无内容、且不是推进中（推进中默认游戏，不挡开玩）
  if (
    contentLoading &&
    !currentArtifact &&
    panelView === "artifact" &&
    action.status !== "running"
  ) {
    return <LoadingState variant="block" label="加载产物…" />;
  }

  const totalRevisions = revisions.length;
  const canRevise = totalRevisions > 0;
  const showGame = panelView === "game";
  const showProgress = panelView === "progress";
  const elapsedSec = Math.max(0, Math.floor((nowTick - (action.startedAt ?? nowTick)) / 1000));
  const elapsedLabel = elapsedSec >= 60 ? `${Math.floor(elapsedSec / 60)} 分 ${elapsedSec % 60} 秒` : `${elapsedSec} 秒`;

  // 选中段分享：直接发、不再弹确认（选区本身就是用户的明确意图）。
  // kind=message：短内容进卡片正文，不像整份产物那样另发 md 文件。
  const handleShareSelection = async (text: string) => {
    if (sharingSelection) return;
    const input = buildSelectionShareInput(text, actionTitle);
    if (!input) return;
    setSharingSelection(true);
    try {
      // 成败的 toast 由 runShare 收口；发出去了才清选区（失败时保留、方便原样重试）
      if (await runShare(taskId, input)) clearShareSelection(true);
    } finally {
      setSharingSelection(false);
    }
  };

  // 整份产物分享：正文不截断（走 md 文件）；MR 链接复用 extractMrUrlsFromText
  const handleShareConfirm = async () => {
    if (!currentArtifact || sharing) return;
    setSharing(true);
    try {
      const mrUrls = extractMrUrlsFromText(currentArtifact.content);
      const links =
        mrUrls.length > 0
          ? mrUrls.map((url, i) => ({
              label: mrUrls.length === 1 ? "MR" : `MR ${i + 1}`,
              url,
            }))
          : undefined;
      const ok = await runShare(taskId, {
        kind: "artifact",
        title: actionTitle,
        content: currentArtifact.content,
        links,
      });
      if (ok) setShareOpen(false);
    } finally {
      setSharing(false);
    }
  };

  return (
    <div
      className="flex h-full flex-col"
      data-pane-search="artifact"
      onPointerDown={() => setActivePaneSearchScope("artifact")}
    >
      {/* toolbar：左视图切换 / 右修订 + 搜索（跟修订同栏、切换别抢戏） */}
      <div className="flex h-10 shrink-0 items-center gap-2 overflow-x-auto border-b px-4 text-xs">
        {/* 左组：视图切换 tabs + 当前产物文件名（跟在后面、左对齐、截断） */}
        <div className="flex min-w-0 flex-1 items-center gap-0.5">
          <Tooltip content="查看产物">
            <ChoiceButton
              shape="tab"
              selected={panelView === "artifact"}
              onClick={() => switchPanelView("artifact")}
              className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap"
            >
              <FileText className="size-3.5" />
              产物
            </ChoiceButton>
          </Tooltip>
          <Tooltip content="查看本轮执行进度">
            <ChoiceButton
              shape="tab"
              selected={panelView === "progress"}
              onClick={() => switchPanelView("progress")}
              className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap"
            >
              <Activity className="size-3.5" />
              进度
            </ChoiceButton>
          </Tooltip>
          <Tooltip content="恐龙快跑（休息一下）">
            <ChoiceButton
              shape="tab"
              selected={panelView === "game"}
              onClick={() => switchPanelView("game")}
              className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap"
            >
              <Gamepad2 className="size-3.5" />
              休息一下
            </ChoiceButton>
          </Tooltip>
          {currentArtifact && !searchActive && (
            <>
              <span className="mx-2 h-4 w-px shrink-0 bg-border/60" />
              <Tooltip content={currentArtifact.filename}>
                <span className="flex min-w-0 items-center text-muted-foreground">
                  <span className="min-w-0 truncate font-mono text-[11px]">
                    {currentArtifact.filename}
                  </span>
                </span>
              </Tooltip>
            </>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {!showGame && !showProgress && !revisionOn && currentArtifact && (
            <EventStreamSearchBar
              active={searchActive}
              query={searchQuery}
              hitIndex={searchHitIndex}
              hitCount={searchHitCount}
              onActivate={activateArtifactSearch}
              onQueryChange={setSearchQuery}
              onClose={closeArtifactSearch}
              onPrev={goToPrevSearchHit}
              onNext={goToNextSearchHit}
              inputRef={searchInputRef}
              placeholder="搜索产物…"
              ariaLabel="搜索产物"
              className="mr-1"
            />
          )}
          {!showGame && !showProgress && currentArtifact && (
            <Tooltip content="管理本任务验收清单">
              <span className="inline-flex">
                <ChoiceButton
                  shape="tab"
                  selected={acceptanceOpen}
                  onClick={() => setAcceptanceOpen((v) => !v)}
                  className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap"
                >
                  <ListChecks className="size-3.5" />
                  验收
                  {acceptanceItems.length > 0 && (
                    <span className="tabular-nums text-[11px] text-muted-foreground">
                      {acceptanceItems.filter((i) => i.done).length}/{acceptanceItems.length}
                    </span>
                  )}
                </ChoiceButton>
              </span>
            </Tooltip>
          )}
          {/* 有飞书链接 + 有产物正文才显示；日常轻量任务隐藏。
              「需求群」建/进群入口在 task 顶栏 WorkspaceActions，不挂产物栏 */}
          {canShareToGroup && currentArtifact && (
            <Tooltip content="分享到需求群">
              <span className="inline-flex">
                <ChoiceButton
                  shape="tab"
                  selected={false}
                  disabled={sharing}
                  onClick={() => setShareOpen(true)}
                  className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap"
                >
                  {sharing ? (
                    <Loader2 className="size-3.5 animate-spin" />
                  ) : (
                    <Share2 className="size-3.5" />
                  )}
                  分享到群
                </ChoiceButton>
              </span>
            </Tooltip>
          )}
          <Tooltip
            content={
              canRevise
                ? hasUnseen
                  ? "AI 有新的修订、打开看改了哪"
                  : revisionOn
                    ? "关闭修订视图"
                    : "打开修订视图（Track Changes）"
                : "该 action 还没有修订记录、用户「再聊聊」一次后才会有"
            }
          >
            <span className="inline-flex">
              <ChoiceButton
                shape="tab"
                selected={revisionOn}
                onClick={() => handleRevisionToggle(!revisionOn)}
                disabled={!canRevise}
                className="relative shrink-0 whitespace-nowrap"
              >
                修订
                {hasUnseen && (
                  <span
                    aria-hidden
                    className="absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-destructive ring-2 ring-background"
                  />
                )}
              </ChoiceButton>
            </span>
          </Tooltip>

          {revisionOn && canRevise && (
            <>
              <Picker
                // 未选对比版本时用空字符串保持受控（跟旧 Select 的 null 同语义）
                value={compareFromTs == null ? "" : String(compareFromTs)}
                onChange={(v) => {
                  if (v) setCompareFromTs(Number(v));
                }}
                placeholder=""
                className="ml-1 h-7 w-auto max-w-[160px] text-xs"
                align="end"
                options={revisionsDesc.map((rev, idx) => ({
                  value: String(rev.timestamp),
                  label: revisionOptionLabel(rev, idx, totalRevisions),
                }))}
              />
              {revisionStats && (
                <Tooltip content="词级增删统计">
                  <span className="ml-1 tabular-nums text-[11px] text-muted-foreground">
                    <span className="text-success">+{revisionStats.ins}</span>{" "}
                    <span className="text-destructive">−{revisionStats.del}</span>
                  </span>
                </Tooltip>
              )}
              <Tooltip content="上一处改动">
                <span className="inline-flex">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    className="ml-0.5"
                    aria-label="上一处改动"
                    disabled={!diffData || !!diffError}
                    onClick={() => handleJumpHit("prev")}
                  >
                    <ChevronUp />
                  </Button>
                </span>
              </Tooltip>
              <Tooltip content="下一处改动">
                <span className="inline-flex">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label="下一处改动"
                    disabled={!diffData || !!diffError}
                    onClick={() => handleJumpHit("next")}
                  >
                    <ChevronDown />
                  </Button>
                </span>
              </Tooltip>
            </>
          )}
        </div>
      </div>

      {/* 游戏视图：贴面板背景；少 padding 避免再套一层「卡片感」。
          captureGlobalKeys 默认开：按键不要求焦点停在游戏小框上（点了页面别处也能跳、
          2026-07-15 用户反馈「焦点只有那么点」）；组件内部已忽略 input/textarea 的按键、
          右侧聊天输入不受影响；切走视图组件卸载、监听随之移除 */}
      {showProgress ? (
        <div className="flex flex-1 items-center justify-center overflow-y-auto px-6 py-6">
          <div className="w-full max-w-md space-y-4 rounded-lg border border-border/70 bg-muted/20 p-5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
                {action.status === "running" ? (
                  <Loader2 className="size-4 animate-spin text-info" />
                ) : (
                  <Activity className="size-4 text-muted-foreground" />
                )}
                <span>{actionTitle}</span>
              </div>
              <span className="rounded-full bg-background px-2 py-0.5 text-[11px] font-medium text-muted-foreground tabular-nums">
                {action.status === "running"
                  ? `已运行 ${elapsedLabel}`
                  : action.status === "awaiting_ack"
                    ? "待审阅确认"
                    : action.status === "completed"
                      ? "已完成"
                      : "已中断"}
              </span>
            </div>
            <div className="space-y-2 text-xs text-muted-foreground">
              <div className="flex items-center gap-2">
                <span className="size-2 rounded-full bg-success" />
                <span className="text-foreground">1. 已启动执行</span>
              </div>
              <div className="flex items-center gap-2">
                <span
                  className={
                    currentArtifact
                      ? "size-2 rounded-full bg-success"
                      : action.status === "running"
                        ? "size-2 rounded-full bg-info"
                        : "size-2 rounded-full bg-muted-foreground/40"
                  }
                />
                <span className={currentArtifact ? "text-foreground" : undefined}>
                  2. {currentArtifact ? `已产出 ${currentArtifact.filename}` : "等待 AI 写入产物"}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <span
                  className={
                    action.status === "completed"
                      ? "size-2 rounded-full bg-success"
                      : action.status === "awaiting_ack"
                        ? "size-2 rounded-full bg-warning"
                        : "size-2 rounded-full bg-muted-foreground/40"
                  }
                />
                <span>
                  3. {action.status === "completed" ? "已确认通过" : "产出后自动切回产物供审阅"}
                </span>
              </div>
            </div>
            <div className="flex items-center gap-2 pt-1">
              {currentArtifact && (
                <Button
                  type="button"
                  size="sm"
                  variant="default"
                  onClick={() => switchPanelView("artifact")}
                >
                  查看产物
                </Button>
              )}
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => switchPanelView("game")}
              >
                <Gamepad2 className="size-3.5" />
                休息一下
              </Button>
            </div>
          </div>
        </div>
      ) : showGame ? (
        <div className="flex flex-1 items-center justify-center overflow-y-auto px-2 py-3">
          {/* autoStart：进游戏视图就开跑、不用先按键（action 开始即有动静）。
              onStart/onGameOver 喂局中状态：产物到达时局中不打断、局末 1.5s 后自动切回产物 */}
          <DinoRunner
            className="w-full max-w-xl"
            autoFocus
            autoStart
            onStart={() => {
              gamePlayingRef.current = true;
            }}
            onGameOver={() => {
              gamePlayingRef.current = false;
              if (pendingReturnRef.current) {
                pendingReturnRef.current = false;
                returnTimerRef.current = setTimeout(
                  () => setPanelView("artifact"),
                  1500,
                );
              }
            }}
          />
        </div>
      ) : contentLoading && !currentArtifact ? (
        <LoadingState variant="block" label="加载产物…" />
      ) : !currentArtifact ? (
        <div className="flex flex-1 flex-col">
          <div className="flex flex-1 items-center justify-center px-6 text-center">
            {loadError ? (
              // 拉取失败 ≠ 没有产物：说清楚是「没拉到」、给重试（与下方修订对比失败态同一套样式）
              <div className="flex flex-col items-center justify-center gap-3 text-sm text-muted-foreground">
                <p>加载产物失败：{loadError}</p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={handleLoadRetry}
                >
                  重试
                </Button>
              </div>
            ) : (
              <div className="text-sm text-muted-foreground">
                <div className="mb-2 flex justify-center">
                  <FileText className="size-8 opacity-40" />
                </div>
                {action.status === "running"
                  ? `${actionTitle} 正在生成产物…`
                  : `${actionTitle} 没有产物`}
              </div>
            )}
          </div>
        </div>
      ) : (
        /* content area */
        <div ref={scrollRef} className="flex-1 overflow-y-auto">
          <div className="px-6 py-4">
            {revisionOn ? (
              diffLoading ? (
                <LoadingState variant="block" label="加载修订…" />
              ) : diffError ? (
                <div className="flex flex-col items-center justify-center gap-3 py-16 text-center">
                  <p className="text-sm text-muted-foreground">
                    加载修订失败：{diffError}
                  </p>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={handleDiffRetry}
                  >
                    重试
                  </Button>
                </div>
              ) : diffData ? (
                <ArtifactRevisionView
                  oldMd={diffData.from.content}
                  newMd={diffData.to.content}
                  baseComponents={markdownComponents}
                  onStatsChange={handleRevisionStatsChange}
                />
              ) : (
                <LoadingState variant="block" label="加载修订…" />
              )
            ) : (
              <>
                {/* relative：选区浮动「分享到群」按钮相对本容器定位（跟着滚动一起走） */}
                <div
                  ref={contentRef}
                  className="relative"
                  onMouseUp={onContentMouseUp}
                >
                  {shareSelection && (
                    <SelectionFloatButton
                      state={shareSelection}
                      label="分享到群"
                      disabled={sharingSelection}
                      icon={
                        sharingSelection ? (
                          <Loader2 className="size-3 animate-spin" />
                        ) : (
                          <Share2 className="size-3" />
                        )
                      }
                      onTrigger={(text) => void handleShareSelection(text)}
                    />
                  )}
                  <DeliveryReceiptBanner
                    actionType={action.type}
                    actionStatus={action.status}
                    content={currentArtifact.content}
                    repoShortNames={repoShortNames}
                  />
                  {/* #07d：基于真实工具执行事件的验证证据摘要 */}
                  {(action.status === "awaiting_ack" || action.status === "completed") &&
                    verificationRuns && (
                      <div className="mb-3 flex flex-wrap items-center gap-1.5 rounded-md border border-border/60 bg-muted/20 px-3 py-1.5 text-[11px]">
                        <span className="inline-flex items-center gap-1 font-medium text-muted-foreground">
                          <ShieldCheck className="size-3.5" />
                          验证证据
                        </span>
                        {verificationRuns.length === 0 ? (
                          <span className="text-muted-foreground">
                            本轮无自动验证执行记录
                          </span>
                        ) : (
                          verificationRuns.map((run, idx) => (
                            <span
                              key={`${run.label}-${idx}`}
                              className="inline-flex items-center gap-1 rounded bg-background px-1.5 py-0.5 text-[11px]"
                            >
                              {run.status === "pass" ? (
                                <CheckCircle2 className="size-3 text-success" />
                              ) : run.status === "fail" ? (
                                <XCircle className="size-3 text-destructive" />
                              ) : (
                                <Activity className="size-3 text-info" />
                              )}
                              <span className="font-mono">{run.label}</span>
                            </span>
                          ))
                        )}
                      </div>
                    )}
                  {/* #16b：轻量验收清单（展开时可管理） */}
                  {acceptanceOpen && (
                    <div className="mb-4 rounded-lg border border-border/70 bg-muted/20 p-3 text-xs">
                      <div className="mb-2 flex items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                          <ListChecks className="size-3.5 text-brand" />
                          任务验收清单
                          {acceptanceItems.length > 0 && (
                            <span className="text-[11px] font-normal text-muted-foreground tabular-nums">
                              已完成 {acceptanceItems.filter((i) => i.done).length}/{acceptanceItems.length}
                            </span>
                          )}
                        </span>
                        {acceptanceItems.some((i) => !i.done) && (
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            onClick={() => {
                              const open = acceptanceItems.filter((i) => !i.done);
                              const msg = [
                                `请核对并补齐以下 ${open.length} 项待验收内容：`,
                                ...open.map((it, idx) => `${idx + 1}. ${it.text}（来源 ${it.actionLabel}）`),
                              ].join("\n");
                              if (insertIntoComposer(taskId, msg)) {
                                toast.success("已把未验收项填入输入框");
                              }
                            }}
                            className="gap-1"
                          >
                            <Send className="size-3" />
                            未验收带回对话
                          </Button>
                        )}
                      </div>
                      <form
                        className="mb-2 flex items-center gap-1.5"
                        onSubmit={(e) => {
                          e.preventDefault();
                          addAcceptanceItem(newAcceptanceText);
                        }}
                      >
                        <input
                          type="text"
                          value={newAcceptanceText}
                          onChange={(e) => setNewAcceptanceText(e.target.value)}
                          placeholder="新增验收项，如：窄屏下按钮不溢出、typecheck 通过…"
                          className="h-7 min-w-0 flex-1 rounded-md border border-input bg-background px-2.5 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        />
                        <Button type="submit" size="xs" variant="outline" disabled={!newAcceptanceText.trim()}>
                          <Plus className="size-3" />
                          添加
                        </Button>
                      </form>
                      {acceptanceItems.length === 0 ? (
                        <p className="text-[11px] text-muted-foreground">
                          还没有验收项。添加后可区分「人工确认」与「工具实跑」，勾选记录会保存在本地。
                        </p>
                      ) : (
                        <ul className="space-y-1">
                          {acceptanceItems.map((it) => (
                            <li
                              key={it.id}
                              className="flex items-center gap-2 rounded bg-background/80 px-2 py-1"
                            >
                              <button
                                type="button"
                                onClick={() =>
                                  updateAcceptance((prev) =>
                                    prev.map((x) => (x.id === it.id ? { ...x, done: !x.done } : x)),
                                  )
                                }
                                className="shrink-0 cursor-pointer text-muted-foreground hover:text-foreground"
                                aria-label={it.done ? "取消完成" : "标记验收通过"}
                              >
                                {it.done ? (
                                  <CheckCircle2 className="size-3.5 text-success" />
                                ) : (
                                  <Circle className="size-3.5" />
                                )}
                              </button>
                              <span
                                className={
                                  it.done
                                    ? "min-w-0 flex-1 text-muted-foreground line-through"
                                    : "min-w-0 flex-1 text-foreground"
                                }
                              >
                                {it.text}
                              </span>
                              <button
                                type="button"
                                onClick={() =>
                                  updateAcceptance((prev) =>
                                    prev.map((x) =>
                                      x.id === it.id
                                        ? {
                                            ...x,
                                            evidence:
                                              x.evidence === "人工确认" ? "工具实跑" : "人工确认",
                                          }
                                        : x,
                                    ),
                                  )
                                }
                                className="shrink-0 cursor-pointer rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground hover:text-foreground"
                              >
                                {it.evidence}
                              </button>
                              <button
                                type="button"
                                aria-label="删除验收项"
                                onClick={() =>
                                  updateAcceptance((prev) => prev.filter((x) => x.id !== it.id))
                                }
                                className="shrink-0 cursor-pointer text-muted-foreground hover:text-destructive"
                              >
                                <Trash2 className="size-3" />
                              </button>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                  {/* max-w-none：覆盖 Tailwind prose 默认的 max-width(65ch) 上限——
                      让正文随左栏拖宽撑满容器、不再卡固定字宽导致右侧大片留白
                      （用户拖中间分隔条把左栏拉宽时、md 应跟着铺满、表格 / 代码块也能多显示） */}
                  <div className={MARKDOWN_PROSE_DOCUMENT}>
                    <Streamdown
                      mode="static"
                      shikiTheme={ARTIFACT_SHIKI_THEME}
                      plugins={ARTIFACT_STREAMDOWN_PLUGINS}
                      remarkPlugins={ARTIFACT_REMARK_PLUGINS}
                      rehypePlugins={STREAMDOWN_REHYPE_PLUGINS}
                      components={markdownComponents}
                      controls={STREAMDOWN_CONTROLS}
                    >
                      {wrapLocalMarkdownLinkDestinations(
                        wrapLocalMarkdownImageDestinations(
                          currentArtifact.content,
                        ),
                      )}
                    </Streamdown>
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      )}
      {canShareToGroup && currentArtifact && (
        <ShareToGroupDialog
          open={shareOpen}
          onOpenChange={setShareOpen}
          title={actionTitle}
          groupName={groupName}
          chatId={chatId}
          mrCount={extractMrUrlsFromText(currentArtifact.content).length}
          sharing={sharing}
          onConfirm={() => void handleShareConfirm()}
        />
      )}
      {guideDialog}
    </div>
  );
};

// memo：task 页面每帧 / 每条 SSE 事件都会重渲，而产物栏只关心 action / 回调这几项。
// 浅比较生效的前提是调用方的 props 稳定（见页面里的 useMemo / useCallback 与 task.actions 窄依赖）
export const ArtifactPanel = memo(ArtifactPanelImpl);
