import Link from "next/link";
import { FileQuestion, Home } from "lucide-react";

import { buttonVariants } from "@/components/ui/button";

const NotFound = () => {
  return (
    <div className="flex h-full min-h-[320px] w-full items-center justify-center p-6">
      <div className="w-full max-w-md rounded-xl border border-border bg-card p-6 text-center text-card-foreground shadow-sm">
        <div className="mx-auto mb-3 flex h-10 w-10 items-center justify-center rounded-full bg-muted text-muted-foreground">
          <FileQuestion className="h-5 w-5" />
        </div>
        <h2 className="text-base font-semibold">页面不存在</h2>
        <p className="mt-1.5 text-sm text-muted-foreground">
          访问的地址不存在，或对应任务 / 会话已被删除。
        </p>
        <div className="mt-5">
          <Link href="/" className={buttonVariants({ size: "sm" })}>
            <Home className="mr-1.5 h-3.5 w-3.5" />
            返回首页
          </Link>
        </div>
      </div>
    </div>
  );
};

export default NotFound;
