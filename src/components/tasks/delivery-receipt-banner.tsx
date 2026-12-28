"use client";

/**
 * 多仓交付回执（只读先行，#07a / R01）
 *
 * 在联调 / 提测 / 实现产物上方，按仓库汇总 MR 链接与核对状态：
 * - 优先使用结构化 `action.sideEffects.mrs`（精确绑定 repoPath 与分支），不靠模糊子串猜测
 * - 正文兜底提取仅按 URL 路径段边界匹配（如 `/<repo>/-/merge_requests/` 或 `/<repo>/pull/`），
 *   避免 `api` 误命中 `shop/api-admin/-/merge_requests/218`
 * - 无法唯一归属的链接单独列在「正文提到的链接」，绝不重复背书给多个仓库
 */

import { useMemo } from "react";
import { AlertTriangle, CheckCircle2, ExternalLink, GitPullRequest, HelpCircle, Link2 } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Tooltip } from "@/components/ui/tooltip";
import { extractMrUrlsFromText } from "@/lib/mr-inbox";

export interface SideEffectMrRecord {
  repoPath: string;
  targetBranch?: string;
  mrUrl: string;
  mrVersion: number;
  branch: string;
  commitHash: string;
  hasConflicts?: boolean;
}

interface Props {
  actionType: string;
  actionStatus: string;
  content: string;
  repoShortNames?: string[];
  sideEffectMrs?: SideEffectMrRecord[];
}

const DELIVERY_ACTION_TYPES = new Set(["dev", "ship", "test", "qa", "merge", "build"]);

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const basenameOf = (p: string) => {
  const parts = p.replace(/[\\/]+$/, "").split(/[\\/]/);
  return (parts[parts.length - 1] ?? p).trim();
};

/** 仅按 URL 完整仓库路径段匹配，避免短仓名（如 api）误命中 api-admin */
const urlMatchesRepoSegment = (url: string, repoName: string): boolean => {
  const escaped = escapeRegExp(repoName.toLowerCase());
  const re = new RegExp(`/${escaped}(?:/-/merge_requests/|/pull/|/merge_requests/)`, "i");
  return re.test(url);
};

interface RepoReceiptRow {
  name: string;
  verifiedMrs: SideEffectMrRecord[];
  inferredMrUrls: string[];
  mentioned: boolean;
}

export const DeliveryReceiptBanner = ({
  actionType,
  actionStatus,
  content,
  repoShortNames,
  sideEffectMrs,
}: Props) => {
  const summary = useMemo(() => {
    const structuredMrs = (sideEffectMrs ?? []).filter((m) => Boolean(m.mrUrl?.trim()));
    const textMrUrls = extractMrUrlsFromText(content);
    const structuredUrlSet = new Set(structuredMrs.map((m) => m.mrUrl.trim()));
    const extraTextMrUrls = textMrUrls.filter((u) => !structuredUrlSet.has(u));

    const repoList = Array.from(
      new Set([
        ...(repoShortNames ?? []).filter(Boolean),
        ...structuredMrs.map((m) => basenameOf(m.repoPath)).filter(Boolean),
      ]),
    );

    const totalMrCount = structuredUrlSet.size + extraTextMrUrls.length;
    const shouldShow =
      totalMrCount > 0 || (DELIVERY_ACTION_TYPES.has(actionType) && repoList.length > 1);
    if (!shouldShow) return null;

    // 对正文提取的 MR，仅当恰好唯一匹配 1 个仓库路径段时才归入该仓；多仓歧义或无匹配归入「正文提到的链接」
    const inferredByRepo = new Map<string, string[]>();
    const unattributedUrls: string[] = [];
    for (const url of extraTextMrUrls) {
      const candidates = repoList.filter((name) => urlMatchesRepoSegment(url, name));
      if (candidates.length === 1) {
        const key = candidates[0]!.toLowerCase();
        const arr = inferredByRepo.get(key) ?? [];
        arr.push(url);
        inferredByRepo.set(key, arr);
      } else {
        unattributedUrls.push(url);
      }
    }

    const repoRows: RepoReceiptRow[] = repoList.map((name) => {
      const lowerName = name.toLowerCase();
      const verifiedMrs = structuredMrs.filter(
        (m) => basenameOf(m.repoPath).toLowerCase() === lowerName,
      );
      const inferredMrUrls = inferredByRepo.get(lowerName) ?? [];
      // 仅按独立词边界判断正文是否提及仓名，避免 api 命中 api-admin
      const mentionRe = new RegExp(`(?<![a-z0-9_-])${escapeRegExp(lowerName)}(?![a-z0-9_-])`, "i");
      const mentioned = mentionRe.test(content);
      return {
        name,
        verifiedMrs,
        inferredMrUrls,
        mentioned,
      };
    });

    return { totalMrCount, repoRows, unattributedUrls };
  }, [actionType, content, repoShortNames, sideEffectMrs]);

  if (!summary) return null;

  return (
    <div className="mb-4 rounded-lg border border-border/70 bg-muted/20 p-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-medium text-foreground">
          <GitPullRequest className="size-3.5 text-info" />
          <span>交付回执（只读汇总）</span>
        </div>
        <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
          <span>MR 链接：{summary.totalMrCount}</span>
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
          {summary.repoRows.map((row) => {
            const hasConflict = row.verifiedMrs.some((m) => m.hasConflicts);
            const hasVerified = row.verifiedMrs.length > 0;
            const hasInferred = row.inferredMrUrls.length > 0;
            return (
              <div
                key={row.name}
                className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5"
              >
                <div className="flex min-w-0 items-center gap-1.5">
                  {hasConflict ? (
                    <AlertTriangle className="size-3.5 shrink-0 text-destructive" />
                  ) : hasVerified ? (
                    <CheckCircle2 className="size-3.5 shrink-0 text-success" />
                  ) : hasInferred ? (
                    <Link2 className="size-3.5 shrink-0 text-info" />
                  ) : (
                    <HelpCircle className="size-3.5 shrink-0 text-muted-foreground" />
                  )}
                  <span className="truncate font-mono text-[11px] font-medium text-foreground">
                    {row.name}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {row.verifiedMrs.map((mr, idx) => (
                    <Tooltip
                      key={mr.mrUrl}
                      content={`${mr.branch}${mr.targetBranch ? ` → ${mr.targetBranch}` : ""}`}
                    >
                      <a
                        href={mr.mrUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex min-h-6 items-center gap-1 rounded bg-info/10 px-2 py-0.5 text-[11px] text-info hover:underline"
                      >
                        <span>
                          {row.name} MR{row.verifiedMrs.length > 1 ? ` ${idx + 1}` : ""}
                          {mr.targetBranch ? ` → ${mr.targetBranch}` : ""}
                        </span>
                        {mr.hasConflicts && (
                          <span className="text-destructive">（有冲突）</span>
                        )}
                        <ExternalLink className="size-2.5 shrink-0" />
                      </a>
                    </Tooltip>
                  ))}
                  {row.inferredMrUrls.map((url, idx) => (
                    <a
                      key={url}
                      href={url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex min-h-6 items-center gap-1 rounded bg-muted px-2 py-0.5 text-[11px] text-foreground hover:underline"
                    >
                      <span>
                        正文链接{row.inferredMrUrls.length > 1 ? ` ${idx + 1}` : ""}（待核对）
                      </span>
                      <ExternalLink className="size-2.5 shrink-0" />
                    </a>
                  ))}
                  {!hasVerified && !hasInferred && (
                    row.mentioned ? (
                      <span className="text-[11px] text-muted-foreground">
                        正文提及 · 无 MR 记录（请核对）
                      </span>
                    ) : (
                      <span className="text-[11px] text-muted-foreground">
                        未记录 MR（待确认是否涉及改动）
                      </span>
                    )
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {summary.unattributedUrls.length > 0 && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
          <span>正文提到的链接（未自动归属仓库）：</span>
          {summary.unattributedUrls.map((url, idx) => (
            <a
              key={url}
              href={url}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex min-h-6 items-center gap-1 rounded bg-info/10 px-2 py-0.5 text-[11px] text-info hover:underline"
            >
              链接 {idx + 1}
              <ExternalLink className="size-2.5 shrink-0" />
            </a>
          ))}
        </div>
      )}
    </div>
  );
};
