"use client";

/**
 * ModelSelect（统一模型选择器）
 *
 * 全站模型选择的唯一组件：trigger + 可搜索 popover + 思考档 chips。
 * 常用 = 当前提供方下拉里点五角星钉住的最多 2 个模型（不是使用次数）。
 */

import { useMemo, useState } from "react";
import { Star } from "lucide-react";
import { toast } from "sonner";

import { ChoiceButton } from "@/components/ui/choice-button";
import { Picker } from "@/components/ui/picker";
import { Tooltip } from "@/components/ui/tooltip";
import {
  DEFAULT_THINKING_VALUE,
  isDefaultThinkingValue,
  isThinkingParamId,
  resolveThinkingTriggerLabel,
  thinkingChipLabel,
  withDefaultThinkingParam,
} from "@/lib/custom-effort";
import { getStarredModelIds, toggleStarredModel } from "@/lib/local-store";
import {
  visibleModelParameters,
  withoutHiddenModelParams,
} from "@/lib/model-params";
import { settingsUrl } from "@/lib/settings-link";
import {
  isCursorProvider,
  type ModelOption,
  type ModelParameter,
  type ModelSelection,
} from "@/lib/types";
import { cn } from "@/lib/utils";

const isIconToken = (s?: string) => !s || /:icon-/.test(s);

/** Cursor 用 SDK 原文案；自定义思考档统一 thinking + 英文协议值 */
const renderParamLabel = (p: ModelParameter, cursorNative: boolean): string => {
  if (!cursorNative && isThinkingParamId(p.id)) return "thinking";
  return isIconToken(p.displayName) ? p.id : (p.displayName as string);
};

const renderParamValue = (
  p: ModelParameter,
  v: { value: string; displayName?: string },
  cursorNative: boolean,
): string => {
  if (!cursorNative && isThinkingParamId(p.id)) return thinkingChipLabel(v.value);
  if (isIconToken(v.displayName)) {
    return v.value === "true" ? "开" : v.value === "false" ? "关" : v.value;
  }
  return v.displayName as string;
};

const thinkingParamOf = (m: ModelOption | undefined): ModelParameter | undefined =>
  visibleModelParameters(m?.parameters)?.find((p) => isThinkingParamId(p.id));

const isFastParamId = (id: string): boolean => id.trim().toLowerCase() === "fast";

// 自定义：切模型落到 Default（不传思考覆盖）。Cursor：走 SDK 自己的 isDefault variant，
// 但若用户此前显式开关过 fast 且新模型也支持该档位，保留用户的 fast 偏好（防切模型悄悄把 fast 切回开）。
const defaultParamsFor = (
  m: ModelOption | undefined,
  cursorNative: boolean,
  prevParams?: ModelSelection["params"],
): ModelSelection["params"] => {
  if (!cursorNative) {
    const thinking = thinkingParamOf(m);
    if (thinking) {
      return withoutHiddenModelParams([
        { id: thinking.id, value: DEFAULT_THINKING_VALUE },
      ]);
    }
  }
  const def = m?.variants?.find((v) => v.isDefault) ?? m?.variants?.[0];
  const base = def && def.params.length > 0 ? [...def.params] : [];
  if (cursorNative && m) {
    const prevFast = prevParams?.find((p) => isFastParamId(p.id));
    const targetFastParam = visibleModelParameters(m.parameters)?.find((p) =>
      isFastParamId(p.id),
    );
    if (
      prevFast &&
      targetFastParam?.values.some((v) => v.value === prevFast.value)
    ) {
      const idx = base.findIndex((p) => isFastParamId(p.id));
      if (idx >= 0) {
        base[idx] = { id: targetFastParam.id, value: prevFast.value };
      } else {
        base.push({ id: targetFastParam.id, value: prevFast.value });
      }
    }
  }
  return withoutHiddenModelParams(base.length > 0 ? base : undefined);
};

const modelName = (m: ModelOption): string =>
  isIconToken(m.displayName) ? m.id : m.displayName;

/** 建任务 / 推进：常用 chip 单独一行，不塞进模型列、避免和提供方并排错位 */
export const ModelQuickPicks = ({
  models,
  selection,
  onChange,
  disabled = false,
  providerId,
  starTick,
}: {
  models: ModelOption[];
  selection: ModelSelection;
  onChange: (next: ModelSelection) => void;
  disabled?: boolean;
  providerId: string;
  /** 跟下拉里点星共用的刷新信号 */
  starTick: number;
}) => {
  const starredIds = useMemo(
    () => getStarredModelIds(providerId),
    [providerId, starTick],
  );
  if (starredIds.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span className="shrink-0 text-[11px] text-muted-foreground">常用</span>
      {starredIds.map((id) => {
        const m = models.find((x) => x.id === id);
        return (
          <ChoiceButton
            key={id}
            shape="chip"
            selected={selection.id === id}
            disabled={disabled}
            onClick={() => {
              if (selection.id === id) return;
              if (m) {
                onChange({
                  id: m.id,
                  params: defaultParamsFor(
                    m,
                    isCursorProvider(providerId),
                    selection.params,
                  ),
                });
              } else {
                onChange({ id, params: undefined });
              }
            }}
            className="text-xs"
          >
            {m ? modelName(m) : id}
          </ChoiceButton>
        );
      })}
    </div>
  );
};

const modelLabelOf = (models: ModelOption[], id: string): string => {
  const m = models.find((x) => x.id === id);
  return m ? modelName(m) : id;
};

/**
 * 输入条 trigger 用的短标签：窄面板下长 id（custom 常见 20+ 字符）会把整排挤爆。
 * 有展示名用展示名；超长只留头部（同家尾部常撞车如 deepseek-chat-v4，版本号更是噪音），
 * 完整 id 放 trigger 的 tooltip（见 renderTrigger）。
 * 阈值 18：composer-2.5 这类不动；超长取前 15 字 + 省略号。
 */
const COMPACT_LABEL_MAX = 18;
const COMPACT_LABEL_HEAD = 15;
export const compactModelLabel = (
  models: ModelOption[],
  id: string,
): string => {
  const full = modelLabelOf(models, id);
  if (full.length <= COMPACT_LABEL_MAX) return full;
  return `${full.slice(0, COMPACT_LABEL_HEAD)}…`;
};

interface Props {
  models: ModelOption[];
  selection: ModelSelection;
  onChange: (next: ModelSelection) => void;
  disabled?: boolean;
  variant?: "full" | "compact";
  emptyPlaceholder?: string;
  onOpenChange?: (open: boolean) => void;
  /** 当前提供方：有值才画五角星 / 常用 chip */
  providerId?: string;
  /** 常用 chip 行（full 表单用；compact footer 只留星标在下拉里） */
  quickPicks?: boolean;
  /** 点星后通知外层（ProviderModelPicker 的常用行跟下拉里的星同步） */
  onStarredChange?: () => void;
}

export const ModelSelect = ({
  models,
  selection,
  onChange,
  disabled = false,
  variant = "full",
  emptyPlaceholder = "选择模型",
  onOpenChange,
  providerId,
  quickPicks = false,
  onStarredChange,
}: Props) => {
  // 弹层开关：选模型 / 调参数都不主动关；点外 / Esc 才关
  const [open, setOpen] = useState(false);
  // 点星后刷新常用列表（settings 缓存变了、组件自己再读一遍）
  const [starTick, setStarTick] = useState(0);

  const cursorNative = isCursorProvider(providerId);

  const selectedModel = useMemo(
    () => models.find((m) => m.id === selection.id),
    [models, selection.id],
  );

  const thinkingLabel = useMemo(
    () =>
      selection.id
        ? resolveThinkingTriggerLabel(
            selectedModel,
            selection.params,
            cursorNative,
          )
        : null,
    [selection.id, selection.params, selectedModel, cursorNative],
  );

  const starredIds = useMemo(
    () => (providerId ? getStarredModelIds(providerId) : []),
    [providerId, starTick],
  );

  const pickerOptions = useMemo(
    () => models.map((m) => ({ value: m.id, label: modelName(m) })),
    [models],
  );

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    onOpenChange?.(next);
  };

  const handlePickModel = (m: ModelOption) => {
    // 重复点当前已选模型不重置 params（防误点把手动关掉的 fast 或思考档打回默认）
    if (m.id === selection.id) return;
    onChange({
      id: m.id,
      params: defaultParamsFor(m, cursorNative, selection.params),
    });
  };

  const handlePickParam = (paramId: string, value: string) => {
    const old = selection.params ?? [];
    const exists = old.some((p) => p.id === paramId);
    const next = exists
      ? old.map((p) => (p.id === paramId ? { ...p, value } : p))
      : [...old, { id: paramId, value }];
    onChange({
      id: selection.id,
      params: withoutHiddenModelParams(next),
    });
  };

  const handleToggleStar = (modelId: string) => {
    if (!providerId || disabled) return;
    const result = toggleStarredModel(providerId, modelId);
    if (result.full) {
      toast.error("该提供方最多 2 个常用", { id: "starred-models-full" });
      return;
    }
    setStarTick((n) => n + 1);
    onStarredChange?.();
  };

  const quickPickRow =
    quickPicks && providerId ? (
      <ModelQuickPicks
        models={models}
        selection={selection}
        onChange={onChange}
        disabled={disabled}
        providerId={providerId}
        starTick={starTick}
      />
    ) : null;

  const visibleParams = (
    visibleModelParameters(selectedModel?.parameters) ?? []
  ).map((p) => (cursorNative ? p : withDefaultThinkingParam(p)));
  const paramFooter =
    visibleParams.length > 0 ? (
      <div className="flex flex-col gap-2 border-t px-3 py-2">
        {visibleParams.map((p) => {
          const rawCurrent = selection.params?.find((x) => x.id === p.id)?.value;
          const current =
            cursorNative &&
            rawCurrent != null &&
            isThinkingParamId(p.id) &&
            isDefaultThinkingValue(rawCurrent)
              ? undefined
              : rawCurrent;
          return (
            <div key={p.id} className="flex flex-col gap-1">
              <span className="text-[11px] capitalize text-muted-foreground">
                {renderParamLabel(p, cursorNative)}
              </span>
              <div className="flex flex-wrap gap-1">
                {p.values.map((v) => {
                  const selected =
                    current === v.value ||
                    (!cursorNative &&
                      isThinkingParamId(p.id) &&
                      isDefaultThinkingValue(v.value) &&
                      (current == null || isDefaultThinkingValue(current)));
                  return (
                    <ChoiceButton
                      key={v.value}
                      shape="chip"
                      selected={selected}
                      disabled={disabled}
                      onClick={() => handlePickParam(p.id, v.value)}
                    >
                      {renderParamValue(p, v, cursorNative)}
                    </ChoiceButton>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
    ) : null;

  const popoverEl = (
    <Picker
      open={open}
      onOpenChange={handleOpenChange}
      options={pickerOptions}
      value={selection.id}
      onChange={(id) => {
        const m = models.find((x) => x.id === id);
        if (m) handlePickModel(m);
      }}
      searchable
      closeOnSelect={false}
      disabled={disabled}
      placeholder={emptyPlaceholder}
      searchPlaceholder="搜索模型…"
      // compact（输入框底栏）：上限 12rem 放在 wrapper、trigger 自己 max-w-full 跟 wrapper 走。
      // trigger 是 <button>，width:auto 按 shrink-to-fit 算、下限 = 内容 min-content（nowrap 文案
      // 即全宽）——祖先每层 min-w-0 也收不住它，窗口一窄就顶穿父级压到右侧动作组上
      // （2026-10-12 Chrome 实测：窗口 640 压 60px、560 压 140px）。max-w-full 才让内部 truncate 生效。
      className={
        variant === "compact" ? "h-7 min-w-0 w-auto max-w-full text-xs" : undefined
      }
      wrapperClassName={variant === "compact" ? "w-auto min-w-0 max-w-48" : undefined}
      contentClassName={variant === "compact" ? "w-72 min-w-72 max-w-72" : undefined}
      emptyHint={
        models.length === 0 ? (
          <a
            href={settingsUrl("model")}
            className="text-primary underline-offset-2 hover:underline"
          >
            去设置页拉取模型列表
          </a>
        ) : (
          "无候选"
        )
      }
      filterOption={(option, query) => {
        const q = query.trim().toLowerCase();
        if (!q) return true;
        const m = models.find((x) => x.id === option.value);
        if (!m) return option.value.toLowerCase().includes(q);
        return (
          m.id.toLowerCase().includes(q) ||
          m.displayName.toLowerCase().includes(q)
        );
      }}
      renderOption={(option) => {
        const m = models.find((x) => x.id === option.value);
        if (!m) return option.label;
        return (
          <span className="flex min-w-0 flex-1 flex-col overflow-hidden">
            <span className="truncate text-sm">{modelName(m)}</span>
            <span className="truncate font-mono text-[11px] text-muted-foreground">
              {m.id}
            </span>
          </span>
        );
      }}
      renderOptionAction={
        providerId
          ? (option) => {
              const starred = starredIds.includes(option.value);
              return (
                <Tooltip content={starred ? "取消常用" : "设为常用"}>
                  <button
                    type="button"
                    disabled={disabled}
                    aria-label={starred ? "取消常用" : "设为常用"}
                    onClick={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      handleToggleStar(option.value);
                    }}
                    className={cn(
                      "shrink-0 rounded-sm p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground",
                      starred && "text-foreground",
                    )}
                  >
                    <Star
                      className={cn("size-3.5", starred && "fill-current")}
                    />
                  </button>
                </Tooltip>
              );
            }
          : undefined
      }
      renderTrigger={() => {
        const triggerInner = (
          <span
            className={cn(
              "flex min-w-0 flex-1 items-center text-left",
              !selection.id && "text-muted-foreground",
            )}
          >
            <span className="min-w-0 flex-1 truncate">
              {selection.id
                ? compactModelLabel(models, selection.id)
                : emptyPlaceholder}
            </span>
            {thinkingLabel ? (
              <span className="max-w-20 shrink-0 truncate text-muted-foreground">
                {" · "}
                {thinkingLabel}
              </span>
            ) : null}
          </span>
        );
        // 空态（无 id）不包 Tooltip：content 本来就是 undefined，还挂 hover 监听弹空泡纯属浪费
        if (!selection.id) return triggerInner;
        // hover 显示完整模型名 + 思考档（输入条只显示短名，完整信息这里看）
        const fullTip = thinkingLabel
          ? `${modelLabelOf(models, selection.id)} · ${thinkingLabel}`
          : modelLabelOf(models, selection.id);
        return <Tooltip content={fullTip}>{triggerInner}</Tooltip>;
      }}
      footer={paramFooter}
    />
  );

  if (!quickPickRow) return popoverEl;
  return (
    <div className="flex flex-col gap-1.5">
      {quickPickRow}
      {popoverEl}
    </div>
  );
};
