"use client";

/**
 * 多仓交付回执（只读先行，#07a）
 *
 * 在联调 / 提测 / 实现产物上方，按仓库汇总 MR 链接、提及状态与待核对项，
 * 让用户在多仓交付时一眼看出哪一仓已出 MR、哪一仓仍待确认或未提及。
 */

import { useMemo } from "react";
import { CheckCircle2, ExternalLink, GitPullRequest, HelpCircle } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { extractMrUrlsFromText } from "@/lib/mr-inbox";

interface Props {
  actionType: string;
  actionStatus: string;
  content: string;
  repoShortNames?: string[];
}

const DELIVERY_ACTION_TYPES = new Set(["dev", "ship", "test", "qa", "merge", "build"]);

export const DeliveryReceiptBanner = ({
  actionType,
  actionStatus,
  content,
  repoShortNames,
}: Props) => {
  const summary = useMemo(() => {
    const mrUrls = extractMrUrlsFromText(content);
    const repos = (repoShortNames ?? []).filter(Boolean);
    const shouldShow =
      mrUrls.length > 0 || (DELIVERY_ACTION_TYPES.has(actionType) && repos.length > 1);
    if (!shouldShow) return null;

    const lowerContent = content.toLowerCase();
    const repoRows = repos.map((name) => {
      const lowerName = name.toLowerCase();
      const matchedMrs = mrUrls.filter((u) => u.toLowerCase().includes(lowerName));
      const mentioned = lowerContent.includes(lowerName);
      return {
        name,
        mrUrls: matchedMrs,
        mentioned,
      };
    });

    const matchedSet = new Set(repoRows.flatMap((r) => r.mrUrls));
    const unmatchedMrs = mrUrls.filter((u) => !matchedSet.has(u));
    return { mrUrls, repoRows, unmatchedMrs };
  }, [actionType, content, repoShortNames]);

  if (!summary) return null;

  return (
    <div className="mb-4 rounded-lg border border-border/70 bg-muted/20 p-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-medium text-foreground">
          <GitPullRequest className="size-3.5 text-info" />
          <span>交付回执（只读汇总）</span>
        </div>
        <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
          <span>MR 链接：{summary.mrUrls.length}</span>
          {summary.repoRows.length > 0 && <span>· 涉及仓库：{summary.repoRows.length}</span>}
          <Badge variant="outline" size="xs">
            {actionStatus === "completed"
              ? "已确认"
              : actionStatus === "awaiting_ack"
                ? "待你确认"
                : actionStatus === "running"
                  ? "生成中"
                  : "已停止"}
          </Badge>
        </div>
      </div>

      {summary.repoRows.length > 0 && (
        <div className="mt-2.5 divide-y divide-border/50 rounded-md border border-border/60 bg-background">
          {summary.repoRows.map((row) => (
            <div
              key={row.name}
              className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5"
            >
              <div className="flex min-w-0 items-center gap-1.5">
                {row.mrUrls.length > 0 ? (
                  <CheckCircle2 className="size-3.5 shrink-0 text-success" />
                ) : (
                  <HelpCircle className="size-3.5 shrink-0 text-warning" />
                )}
                <span className="truncate font-mono text-[11px] font-medium text-foreground">
                  {row.name}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {row.mrUrls.length > 0 ? (
                  row.mrUrls.map((url, idx) => (
                    <a
                      key={url}
                      href={url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-0.5 rounded bg-info/10 px-1.5 py-0.5 text-[11px] text-info hover:underline"
                    >
                      MR{row.mrUrls.length > 1 ? ` ${idx + 1}` : ""}
                      <ExternalLink className="size-2.5" />
                    </a>
                  ))
                ) : row.mentioned ? (
                  <span className="text-[11px] text-muted-foreground">
                    正文已提及 · 未识别到 MR 链接（请核对）
                  </span>
                ) : (
                  <span className="text-[11px] text-warning">
                    正文未提及此仓（待确认是否需要改动）
                  </span>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {summary.unmatchedMrs.length > 0 && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
          <span>其他 MR 链接：</span>
          {summary.unmatchedMrs.map((url, idx) => (
            <a
              key={url}
              href={url}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-0.5 rounded bg-info/10 px-1.5 py-0.5 text-info hover:underline"
            >
              MR {idx + 1}
              <ExternalLink className="size-2.5" />
            </a>
          ))}
        </div>
      )}
    </div>
  );
};
