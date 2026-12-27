"use client";

import { useRouter } from "next/navigation";
import { Bug, X } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { insertIntoComposer } from "@/lib/composer-insert-bridge";

interface BugDraftBarProps {
  taskId: string;
  url?: string;
  domainLabel: string | null;
  draftTitle: string;
  note: string;
  onTitleChange: (value: string) => void;
  onNoteChange: (value: string) => void;
  onClose: () => void;
}

/** #12b：内联缺陷草稿条（推下视口而不是弹层覆盖原生视图） */
export const BugDraftBar = ({
  taskId,
  url,
  domainLabel,
  draftTitle,
  note,
  onTitleChange,
  onNoteChange,
  onClose,
}: BugDraftBarProps) => {
  const router = useRouter();
  const cleanUrl = url?.split("?")[0] ?? "";

  return (
    <div className="shrink-0 space-y-2 border-b bg-muted/25 px-3 py-2 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
          <Bug className="size-3.5 text-warning" />
          缺陷草稿
          {domainLabel && (
            <span className="font-mono text-[11px] font-normal text-muted-foreground">
              {domainLabel}
            </span>
          )}
        </span>
        <button
          type="button"
          aria-label="关闭缺陷草稿"
          onClick={onClose}
          className="cursor-pointer text-muted-foreground hover:text-foreground"
        >
          <X className="size-3.5" />
        </button>
      </div>
      <Input
        value={draftTitle}
        onChange={(e) => onTitleChange(e.target.value)}
        placeholder="缺陷标题"
        className="h-7 text-xs md:text-xs"
      />
      <textarea
        value={note}
        onChange={(e) => onNoteChange(e.target.value)}
        rows={2}
        placeholder="补充现象、复现步骤或已拾取元素说明…"
        className="w-full resize-none rounded-md border border-input bg-background px-2.5 py-1.5 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
      />
      <div className="flex items-center justify-end gap-1.5">
        <Button
          type="button"
          size="xs"
          variant="outline"
          onClick={() => {
            const payload = [
              `【缺陷草稿】${draftTitle.trim() || "未命名问题"}`,
              cleanUrl ? `页面：${cleanUrl}` : "",
              note.trim() ? `说明：\n${note.trim()}` : "",
            ]
              .filter(Boolean)
              .join("\n");
            if (insertIntoComposer(taskId, payload)) {
              toast.success("缺陷草稿已填入输入框");
              onClose();
            } else {
              toast.error("找不到当前任务输入框");
            }
          }}
        >
          填入对话
        </Button>
        <Button
          type="button"
          size="xs"
          onClick={() => {
            const draft = [cleanUrl ? `页面：${cleanUrl}` : "", note.trim()]
              .filter(Boolean)
              .join("\n\n");
            const q = new URLSearchParams({
              name: draftTitle.trim() || "页面缺陷",
              ...(draft ? { draft: draft.slice(0, 600) } : {}),
            });
            onClose();
            router.push(`/workitems/new?${q.toString()}`);
          }}
        >
          去建工作项
        </Button>
      </div>
    </div>
  );
};
