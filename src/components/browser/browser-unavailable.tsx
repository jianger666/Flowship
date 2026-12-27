import Link from "next/link";
import { Globe } from "lucide-react";

import { buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * 「内置浏览器仅桌面端可用」：`window.__browser` 不存在时（网页版 `pnpm dev:web`、或旧壳）渲染它。
 * #12d 明确区分桌面端专有能力，并给出网页端可行的替代建议（粘贴链接/截图/改用外部浏览器）。
 */
export const BrowserUnavailable = ({ className }: { className?: string }) => (
  <div
    className={cn(
      "flex h-full min-h-0 w-full flex-col items-center justify-center gap-2.5 px-6 text-center text-muted-foreground",
      className,
    )}
  >
    <Globe className="size-6 text-muted-foreground" aria-hidden />
    <div className="text-sm font-medium text-foreground">内置浏览器仅桌面端可用</div>
    <p className="max-w-sm text-xs leading-relaxed">
      当前运行在网页端，无法嵌入真实浏览器或执行本机页面接管。如需网页排查，可直接在外部浏览器打开后将链接或截图粘贴到对话中；如需完整内置浏览器与页面拾取能力，请使用 Flowship 桌面应用。
    </p>
    <Link
      href="/settings?focus=prefs"
      className={cn(buttonVariants({ variant: "outline", size: "xs" }), "no-underline")}
    >
      查看链接打开方式设置
    </Link>
  </div>
);
