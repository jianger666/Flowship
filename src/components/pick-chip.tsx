"use client";

/**
 * 「页面元素」卡片（chip）：内置浏览器里点选的元素，在输入框上方 / 用户消息气泡里的样子。
 *
 * 点选结果发给 AI 的是一整块文本（首行「来自网页」标注、选择器、源码位置、文本、HTML 片段、末行结束标记），
 * 把它摊在输入框 / 气泡里，用户那句真正想说的话就被淹了（2026-12-04 用户反馈）。所以界面上只留一张短卡片：
 * 图标 + 元素名称（读不出名称就退到元素文本 / 组件名 / 选择器末段，见 lib/pick-blocks.describePickBlock），
 * 点开弹层看到「选中了什么」（页面 / 选择器 / 文本 / HTML 片段）；输入框里的卡片带 ✕ 可移除，气泡里的只读。
 *
 * 产品原则（用户 2026-12-04 拍板）：用户对那段给 AI 看的样板文案**没有感知**——他只是想标记网页上的一个区域。
 * 所以样板（首末行标注、引用头行）任何界面上都不出现，弹层里也不摆（describePickBlockDetail 把它们去掉）；
 * 「不能改块里的某一行」「↑ 不带卡片」这类也不是代价——没有人想改它。发给 AI 的字节一点没变。
 */

import { memo, useMemo } from "react";
import { MousePointerClick, X } from "lucide-react";

import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { describePickBlock, describePickBlockDetail } from "@/lib/pick-blocks";
import { cn } from "@/lib/utils";

export interface PickChipProps {
  /** 块原文（composePickedText 的完整输出，含首 / 末行标记；界面只画它的短标题和去掉样板的详情） */
  block: string;
  /** 给了就在卡片右侧画 ✕（输入框里的卡片可移除）；不给 = 只读（消息气泡里） */
  onRemove?: () => void;
  /** 弹层相对卡片的方向（输入框在页面底部、默认朝上） */
  side?: "top" | "bottom";
  className?: string;
}

export const PickChip = memo(({ block, onRemove, side = "top", className }: PickChipProps) => {
  const info = useMemo(() => describePickBlock(block), [block]);
  const detail = useMemo(() => describePickBlockDetail(block), [block]);
  return (
    <span
      className={cn(
        "inline-flex min-w-0 max-w-full items-center rounded-md border bg-background/60 text-xs",
        className,
      )}
    >
      <Popover>
        <PopoverTrigger
          render={
            <button
              type="button"
              aria-label={`查看引用的页面元素：${info.label}`}
              className={cn(
                "flex min-w-0 cursor-pointer items-center gap-1.5 py-1 pl-2 text-left outline-none transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50",
                onRemove ? "rounded-l-md pr-1.5" : "rounded-md pr-2",
              )}
            />
          }
        >
          <MousePointerClick className="size-3 shrink-0 text-primary" aria-hidden />
          <span className="min-w-0 truncate">{info.label}</span>
        </PopoverTrigger>
        <PopoverContent side={side} align="start" className="w-[min(36rem,calc(100vw-2rem))] p-0">
          <div className="border-b px-3 py-2">
            <div className="flex items-center gap-1.5 text-xs font-medium">
              <MousePointerClick className="size-3 shrink-0 text-primary" aria-hidden />
              <span className="min-w-0 truncate">页面元素 · {info.label}</span>
            </div>
            {info.where ? (
              <div className="mt-0.5 truncate text-[11px] text-muted-foreground">{info.where}</div>
            ) : null}
          </div>
          {/* 选中了什么：块去掉给 AI 看的首末行标注 / 引用头行之后的字段，可选中复制；不压 opacity（文字对比度） */}
          {detail ? (
            <pre className="max-h-72 overflow-auto px-3 py-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap wrap-anywhere">
              {detail}
            </pre>
          ) : null}
          <div
            className={cn("px-3 py-1.5 text-[11px] text-muted-foreground", detail && "border-t")}
          >
            {onRemove ? "会随消息一起发给 AI，不需要就点 ✕ 移除。" : "已随这条消息一起发给 AI。"}
          </div>
        </PopoverContent>
      </Popover>
      {onRemove ? (
        <button
          type="button"
          onClick={onRemove}
          aria-label={`移除页面元素：${info.label}`}
          className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-r-md text-muted-foreground outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          <X className="size-3" aria-hidden />
        </button>
      ) : null}
    </span>
  );
});
PickChip.displayName = "PickChip";

export interface PickChipListProps {
  /** 块原文列表（按出现顺序）；空 = 不渲染任何东西 */
  blocks: readonly string[];
  /** 给了 = 每张卡片带 ✕（编辑框里的卡片可移除）；不给 = 只读（消息气泡里） */
  onRemove?: (block: string) => void;
  side?: "top" | "bottom";
  /** 每张卡片的类名：气泡 / 编辑框的底色比页面深一档，卡片要垫实色底（bg-background） */
  chipClassName?: string;
  /** 这一排的外边距等 */
  className?: string;
}

/**
 * 一排「页面元素」卡片：消息气泡（只读）、等待中的本地气泡（只读）、两处编辑框（可移除）共用，
 * 间距 / 换行只有这一份——占位气泡 → 落盘后的真气泡之间不会因为画法不同而跳一下。
 */
export const PickChipList = ({
  blocks,
  onRemove,
  side,
  chipClassName,
  className,
}: PickChipListProps) => {
  if (blocks.length === 0) return null;
  return (
    <div className={cn("flex flex-wrap gap-1.5", className)}>
      {blocks.map((block, i) => (
        <PickChip
          // 老消息里同一个元素可能点过两次：原文相同，key 带上序号
          key={`${i}:${block.length}`}
          block={block}
          side={side}
          className={chipClassName}
          onRemove={onRemove ? () => onRemove(block) : undefined}
        />
      ))}
    </div>
  );
};
