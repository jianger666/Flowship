"use client";

/**
 * 输入框 `/` 唤起 skill（Codex 式内联 token）
 *
 * 交互：
 * - 光标前正在打 `/xxx`（行首 / 空白后 / 紧贴中文·全角标点后；URL / 路径里的 `/` 不算，见 lib/composer-trigger）
 *   → 输入框上方弹 skill 菜单、继续打字过滤
 * - ↑↓ 选、Enter/Tab 确认、Esc 关；点击也可选
 * - 选中：优先走编辑器注入的 pickHandler（Lexical 直接插 SkillTokenNode）；
 *   否则 fallback 把光标前 `/partial` 补全成纯文本 `/skill-name `（applyDraft）
 * - 高亮：Composer Lexical SkillTokenNode 品牌色 tag（见 composer-skill-token-node.tsx）
 * - 发送时把 slash.references（name + absPath）作为独立字段传给 API；
 *   用户气泡只存原文（含 `/skill-name`）、skill 指引由服务端拼进 agent 消息
 *
 * 用法：const slash = useSlashSkills({ applyDraft }) 后把 slash 整个传给
 * <Composer slash={slash} />（菜单 / 键盘 / 光标同步都在 Composer 内接好）、
 * 发送时传 text + skillRefs（= references 的 name/absPath）、成功后 slash.reset()。
 */

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { Sparkles } from "lucide-react";

import { cn } from "@/lib/utils";
import { useActiveOptionScroll } from "@/hooks/use-active-option-scroll";
import { optionDomId } from "@/lib/menu-scroll";
import {
  matchSlashMenuTrigger,
  matchSlashTrigger,
  parseSkillTokens,
} from "@/lib/skill-token";
import { isImeComposing } from "@/lib/ime";

// 对外 re-export：调用方仍可从本模块拿解析 API（Composer 既有 import 路径不断）
export {
  matchLongestSkillName,
  matchSlashTrigger,
  parseSkillTokens,
  SKILL_NAME_CHAR_CLASS,
  SKILL_TOKEN_RE,
  SLASH_RE,
  type SkillTokenMatch,
} from "@/lib/skill-token";

export interface SlashSkill {
  name: string;
  description: string;
  absPath: string;
}

// 模块级缓存：skills 列表全局一份、多个输入框 / 反复挂载不重复拉。
// TTL 60s（永不失效会让「对话创建」刚建好的 skill 唤不起）——过期后
// 下一个输入框 mount 时重拉
const SKILLS_CACHE_TTL_MS = 60_000;
export type FetchSkillsResult =
  | { ok: true; skills: SlashSkill[] }
  | { ok: false; error: string };

let skillsCache: SlashSkill[] | null = null;
let skillsCachedAt = 0;
let skillsInflight: Promise<FetchSkillsResult> | null = null;

/** 拉 enabled skills（区分成功与失败，供斜杠菜单展示加载态 / 失败重试） */
export const fetchSkillsResult = async (opts?: {
  force?: boolean;
}): Promise<FetchSkillsResult> => {
  if (opts?.force) {
    skillsCache = null;
    skillsCachedAt = 0;
  }
  if (skillsCache && Date.now() - skillsCachedAt < SKILLS_CACHE_TTL_MS) {
    return { ok: true, skills: skillsCache };
  }
  skillsCache = null;
  skillsInflight ??= fetch("/api/skills", { cache: "no-store" })
    .then((r) => {
      // 5xx / 4xx 不写缓存：否则空数组进 TTL、60s 内菜单一直空
      if (!r.ok) throw new Error(`skills fetch failed: ${r.status}`);
      return r.json();
    })
    .then((d: { skills?: Array<{ name?: string; description?: string; absPath?: string; enabled?: boolean }> }): FetchSkillsResult => {
      // 同名多来源（builtin/app/feishu-cli）按扫描顺序去重取首个——跟 loadSkills 注入优先级一致；
      // v1.1.x：用户关掉的（enabled=false）不进菜单
      const seen = new Set<string>();
      const out: SlashSkill[] = [];
      for (const s of d.skills ?? []) {
        if (!s.name || !s.absPath || seen.has(s.name)) continue;
        seen.add(s.name);
        if (s.enabled === false) continue;
        out.push({ name: s.name, description: s.description ?? "", absPath: s.absPath });
      }
      skillsCache = out;
      skillsCachedAt = Date.now();
      skillsInflight = null; // 下次过期后能重新发起
      return { ok: true, skills: out };
    })
    .catch((err): FetchSkillsResult => {
      skillsInflight = null; // 失败不缓存、下次重试
      return {
        ok: false,
        error: err instanceof Error ? err.message : "技能列表加载失败",
      };
    });
  return skillsInflight;
};

/** 拉 enabled skills（模块级 60s 缓存）；斜杠菜单 / 重发时解 skill 引用 / Action 管理页共用 */
export const fetchSkills = async (): Promise<SlashSkill[]> => {
  const r = await fetchSkillsResult();
  return r.ok ? r.skills : [];
};

/**
 * 按出现顺序去重，映射成 SlashSkill[]（未知名已在 parse 阶段滤掉）。
 */
export const resolveSkillReferences = (
  text: string,
  skills: SlashSkill[],
): SlashSkill[] => {
  const byName = new Map(skills.map((s) => [s.name, s]));
  const known = new Set(byName.keys());
  const seen = new Set<string>();
  const refs: SlashSkill[] = [];
  for (const t of parseSkillTokens(text, known)) {
    if (seen.has(t.name)) continue;
    seen.add(t.name);
    const s = byName.get(t.name);
    if (s) refs.push(s);
  }
  return refs;
};

// 跨页 handoff：别处（如设置页「对话创建 skill」）跳转进对话前写入、
// 输入框 mount 时消费一次——往草稿头部插入 `/skill-name `（用完即删、不残留）
const PENDING_KEY = "flowship:pending-slash-skill";

/** 跳转到对话页前调：让目标页输入框自动带上指定 skill 的内联 token */
export const setPendingSlashSkill = (name: string) => {
  try {
    sessionStorage.setItem(PENDING_KEY, name);
  } catch {
    /* sessionStorage 不可用、降级为用户自己 / 唤起 */
  }
};

/** Lexical 编辑器注入的选中回调：成功插 token 返 true，否则 hook 走字符串 fallback */
export type SlashPickHandler = (skill: SlashSkill) => boolean;

export interface SlashSkillsApi {
  /** 菜单是否打开（有匹配的 slash 词，且有候选或正在加载 / 加载失败） */
  menuOpen: boolean;
  /** 技能列表加载状态 */
  status: "loading" | "ready" | "error";
  /** 加载失败时的错误信息 */
  error: string | null;
  /** 手动重试拉取技能列表 */
  retry: () => void;
  /** 过滤后的候选（按 query 前缀 > 包含 排序） */
  filtered: SlashSkill[];
  /** 键盘高亮索引 */
  activeIndex: number;
  /** 列表 DOM id（输入框 aria-controls / 选项 id 的前缀） */
  listId: string;
  /**
   * 当前草稿里解析出的 skill 引用（去重、按出现序）。
   * 供发送时作为独立 skills 字段传给 API；UI token 由 Lexical 节点渲染，不靠这个。
   */
  references: SlashSkill[];
  /** 已知 enabled skill 名集合——编辑器 transform / 解析 token 用 */
  knownNames: ReadonlySet<string>;
  /** 草稿变化时调（传最新纯文本 + 光标纯文本 offset） */
  onDraftChange: (draft: string, cursor: number) => void;
  /** 键盘事件最前面调；返回 true = 事件已被菜单消费、调用方直接 return */
  onKeyDown: (e: KeyboardEvent) => boolean;
  /** 点击 / 键盘选中菜单项 */
  pickAt: (index: number) => void;
  /**
   * ComposerEditor 挂载时注入：选中后直接插 SkillTokenNode。
   * 返回 unsubscribe；不传 / 返 false 时 pickAt 仍走 applyDraft 字符串补全。
   */
  registerPickHandler: (handler: SlashPickHandler | null) => () => void;
  /** 只清菜单态（不清草稿——草稿由调用方清） */
  reset: () => void;
}

export const useSlashSkills = (opts: {
  /** 当前草稿——references 从这里实时解析（单一真相、不另存 picked） */
  draft: string;
  /**
   * 选中 fallback / pending 消费时把新草稿写回调用方 state。
   * 第二参 cursor：希望编辑器落位的纯文本 offset（补全后应在 token 尾空格之后）。
   */
  applyDraft: (next: string, cursor?: number) => void;
  /**
   * 是否消费跨页 handoff（setPendingSlashSkill 写的那份）。默认 true。
   * 同一页有第二个输入框时（推进弹窗）必须传 false——否则两个 hook 抢同一份
   * pending、skill token 可能落进用户没看的那个框、还把 sessionStorage 清了。
   */
  consumePending?: boolean;
}): SlashSkillsApi => {
  // 全量 skills（首次用到时拉、模块级缓存）
  const [skills, setSkills] = useState<SlashSkill[]>(() => skillsCache ?? []);
  const [status, setStatus] = useState<"loading" | "ready" | "error">(() =>
    skillsCache && Date.now() - skillsCachedAt < SKILLS_CACHE_TTL_MS
      ? "ready"
      : "loading",
  );
  const [error, setError] = useState<string | null>(null);
  // 当前 slash 查询词（null = 没在打 slash、菜单关）
  const [query, setQuery] = useState<string | null>(null);
  // 键盘高亮索引
  const [activeIndex, setActiveIndex] = useState(0);
  const listId = useId();
  const mountedRef = useRef(true);
  const statusRef = useRef(status);
  statusRef.current = status;
  // 追踪当前 / 触发位置与手动 Esc 关闭态，避免 error 状态下每次按键重复请求或重新弹开菜单
  const prevTriggerStartRef = useRef<number | null>(null);
  const dismissedStartRef = useRef<number | null>(null);
  // 最近一次 onDraftChange 的草稿 + 光标（选中时做文本替换用）
  const stateRef = useRef({ draft: opts.draft, cursor: opts.draft.length });
  // Lexical 注入的 pick：优先插 SkillTokenNode，失败再字符串 fallback
  const pickHandlerRef = useRef<SlashPickHandler | null>(null);

  const { applyDraft, draft, consumePending = true } = opts;
  // applyDraft / draft 可能每次 render 都是新引用——ref 化避免 pending effect 依赖抖动
  const applyDraftRef = useRef(applyDraft);
  applyDraftRef.current = applyDraft;
  const draftRef = useRef(draft);
  draftRef.current = draft;

  const loadSkills = useCallback((force = false) => {
    if (force || !skillsCache) {
      setStatus("loading");
      setError(null);
    }
    void fetchSkillsResult({ force }).then((res) => {
      if (!mountedRef.current) return;
      if (res.ok) {
        setSkills(res.skills);
        setStatus("ready");
        setError(null);
      } else {
        setStatus("error");
        setError(res.error);
      }
    });
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    loadSkills(false);
    return () => {
      mountedRef.current = false;
    };
  }, [loadSkills]);

  const retry = useCallback(() => {
    loadSkills(true);
  }, [loadSkills]);

  // 跨页 handoff：skills 拉齐后再往草稿头插 `/name `（保证能命中 knownNames 才高亮）
  const pendingConsumedRef = useRef(false);
  useEffect(() => {
    if (!consumePending) return;
    if (skills.length === 0 || pendingConsumedRef.current) return;
    try {
      const pending = sessionStorage.getItem(PENDING_KEY);
      if (!pending) {
        pendingConsumedRef.current = true;
        return;
      }
      if (!skills.some((x) => x.name === pending)) {
        // 名单里没有：仍清掉 pending，避免反复尝试
        sessionStorage.removeItem(PENDING_KEY);
        pendingConsumedRef.current = true;
        return;
      }
      sessionStorage.removeItem(PENDING_KEY);
      pendingConsumedRef.current = true;
      const token = `/${pending} `;
      const cur = draftRef.current;
      // 已在空白边界上出现过同名 token → 不重复插（防 Strict Mode / 多输入框）
      if (parseSkillTokens(cur, new Set([pending])).length > 0) return;
      const next = token + cur;
      const cursor = token.length;
      stateRef.current = { draft: next, cursor };
      applyDraftRef.current(next, cursor);
    } catch {
      pendingConsumedRef.current = true;
    }
  }, [skills, consumePending]);

  const knownNames = useMemo(
    () => new Set(skills.map((s) => s.name)),
    [skills],
  );

  const references = useMemo(
    () => resolveSkillReferences(draft, skills),
    [draft, skills],
  );

  const filtered = useMemo(() => {
    if (query === null) return [];
    const q = query.toLowerCase();
    // 已引用的 skill 仍出现在菜单——用户可能想在另一处再补全一次
    const pool = skills;
    if (!q) return pool.slice(0, 8);
    const starts = pool.filter((s) => s.name.toLowerCase().startsWith(q));
    const contains = pool.filter(
      (s) => !s.name.toLowerCase().startsWith(q) && s.name.toLowerCase().includes(q),
    );
    return [...starts, ...contains].slice(0, 8);
  }, [skills, query]);

  const menuOpen =
    query !== null &&
    (filtered.length > 0 || status === "loading" || status === "error");

  const onDraftChange = useCallback(
    (nextDraft: string, cursor: number) => {
      stateRef.current = { draft: nextDraft, cursor };
      const before = nextDraft.slice(0, cursor);
      // 菜单用 matchSlashMenuTrigger：紧贴中文的空 query（「前端/」「增/删」）不展开 8 项（R6-06）
      const m = matchSlashMenuTrigger(before);
      if (m === null) {
        prevTriggerStartRef.current = null;
        dismissedStartRef.current = null;
        setQuery(null);
        setActiveIndex(0);
        return;
      }
      if (dismissedStartRef.current === m.start) {
        return;
      }
      const enteringNewTrigger = prevTriggerStartRef.current !== m.start;
      prevTriggerStartRef.current = m.start;
      setQuery(m.query);
      setActiveIndex(0);
      // 仅在刚进入 / 触发段时若此前失败或缓存过期才自动重拉，避免每次按键重复发请求
      if (
        enteringNewTrigger &&
        (statusRef.current === "error" ||
          !skillsCache ||
          Date.now() - skillsCachedAt >= SKILLS_CACHE_TTL_MS)
      ) {
        loadSkills(false);
      }
    },
    [loadSkills],
  );

  const registerPickHandler = useCallback((handler: SlashPickHandler | null) => {
    pickHandlerRef.current = handler;
    return () => {
      if (pickHandlerRef.current === handler) pickHandlerRef.current = null;
    };
  }, []);

  const pickAt = useCallback(
    (index: number) => {
      const skill = filtered[index];
      if (!skill) return;
      // Lexical 编辑器已注入 → 直接插 token 节点（不经字符串 round-trip）
      if (pickHandlerRef.current?.(skill)) {
        setQuery(null);
        return;
      }
      const { draft: cur, cursor } = stateRef.current;
      const before = cur.slice(0, cursor);
      const m = matchSlashTrigger(before);
      if (!m) {
        setQuery(null);
        return;
      }
      // fallback：把光标前的 `/partial` 补全成 `/skill-name `（尾空格关菜单）
      const cut = before.slice(0, m.start);
      const next = `${cut}/${skill.name} ${cur.slice(cursor)}`;
      const nextCursor = cut.length + skill.name.length + 2; // `/` + name + ` `
      stateRef.current = { draft: next, cursor: nextCursor };
      applyDraft(next, nextCursor);
      setQuery(null);
    },
    [filtered, applyDraft],
  );

  const onKeyDown = useCallback(
    (e: KeyboardEvent): boolean => {
      if (!menuOpen) return false;
      // IME 组合输入中（中文选词的 Enter / ↑↓）不归菜单——否则输入法候选操作被吞
      if (isImeComposing(e)) return false;
      if (e.key === "Escape") {
        e.preventDefault();
        dismissedStartRef.current = prevTriggerStartRef.current;
        setQuery(null);
        return true;
      }
      if (filtered.length === 0) {
        if (e.key === "Enter" || e.key === "Tab") {
          e.preventDefault();
          if (status === "error") retry();
          return true;
        }
        return false;
      }
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setActiveIndex((i) => (i + 1) % filtered.length);
        return true;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setActiveIndex((i) => (i - 1 + filtered.length) % filtered.length);
        return true;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        pickAt(activeIndex);
        return true;
      }
      return false;
    },
    [menuOpen, filtered.length, activeIndex, pickAt, status, retry],
  );

  const reset = useCallback(() => {
    // 只清菜单态；草稿由调用方清、references 随 draft prop 自然变空
    prevTriggerStartRef.current = null;
    dismissedStartRef.current = null;
    setQuery(null);
  }, []);

  return {
    menuOpen,
    status,
    error,
    retry,
    filtered,
    activeIndex,
    listId,
    references,
    knownNames,
    onDraftChange,
    onKeyDown,
    pickAt,
    registerPickHandler,
    reset,
  };
};

/** slash 菜单（挂在输入框容器内、absolute 浮在上方）。容器需要 relative。 */
export const SlashSkillMenu = ({ slash }: { slash: SlashSkillsApi }) => {
  // hook 必须在 early return 之前（hooks 顺序固定）：↑↓ / 回绕后高亮项滚进列表可视区（V5-03）
  const listRef = useActiveOptionScroll({
    activeIndex: slash.activeIndex,
    itemCount: slash.filtered.length,
    open: slash.menuOpen,
  });
  if (!slash.menuOpen) return null;
  return (
    <div className="absolute bottom-full left-2 z-30 mb-1 w-80 max-w-[calc(100%-1rem)] overflow-hidden rounded-lg border bg-popover shadow-md">
      {/* listbox 语义：焦点留在输入框（textbox），高亮项靠 aria-activedescendant 指过来；
          relative = 选项 offsetTop 以本容器为基准（滚动 hook 用） */}
      <div
        ref={listRef}
        id={slash.listId}
        role="listbox"
        aria-label="技能"
        className="relative max-h-64 overflow-y-auto p-1"
      >
        {slash.filtered.length === 0 ? (
          slash.status === "error" ? (
            <div className="flex items-center justify-between gap-2 px-2.5 py-2 text-xs text-destructive">
              <span className="truncate">
                技能列表加载失败
              </span>
              <button
                type="button"
                tabIndex={-1}
                onMouseDown={(e) => {
                  e.preventDefault();
                  slash.retry();
                }}
                className="shrink-0 rounded border border-destructive/40 px-2 py-0.5 text-[11px] font-medium hover:bg-destructive/10"
              >
                重试
              </button>
            </div>
          ) : (
            <div className="px-2.5 py-2 text-xs text-muted-foreground">
              正在加载技能列表…
            </div>
          )
        ) : (
          slash.filtered.map((s, i) => (
            <button
              key={s.name}
              type="button"
              role="option"
              id={optionDomId(slash.listId, i)}
              aria-selected={i === slash.activeIndex}
              data-option-index={i}
              tabIndex={-1}
              // onMouseDown 防 contentEditable 失焦（blur 会先于 click 关菜单）
              onMouseDown={(e) => {
                e.preventDefault();
                slash.pickAt(i);
              }}
              className={cn(
                "flex w-full cursor-pointer flex-col items-start gap-0.5 rounded-md px-2.5 py-1.5 text-left transition-colors",
                i === slash.activeIndex ? "bg-accent" : "hover:bg-accent/60",
              )}
            >
              <span className="flex items-center gap-1.5 text-xs font-medium">
                <Sparkles className="size-3 text-primary" />
                {s.name}
              </span>
              {s.description && (
                <span className="line-clamp-1 text-[11px] text-muted-foreground">
                  {s.description}
                </span>
              )}
            </button>
          ))
        )}
      </div>
      <div className="border-t bg-muted/40 px-2.5 py-1 text-[11px] text-muted-foreground">
        {slash.filtered.length === 0 && slash.status === "error"
          ? "Enter 重试 · Esc 关闭"
          : "↑↓ 选择 · Enter 确认 · Esc 关闭"}
      </div>
    </div>
  );
};

