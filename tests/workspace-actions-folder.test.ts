import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const source = readFileSync(
  path.resolve(
    import.meta.dirname,
    // V0.7.x：任务文件夹入口从 WorkspaceActions 拆到 TaskUtilityActions
    "../src/components/tasks/task-utility-actions.tsx",
  ),
  "utf-8",
);

describe("任务文件夹入口", () => {
  // 「打开」的逻辑抽成了 useOpenTaskFolder（任务页按钮与对话页头图标共用，评审 r54 P2-1）：
  // 它收的参数就是 task.taskDirPath（去空白后叫 dirPath）；真实行为（POST 的 body、失败 toast、打开中不重复发）见 task-folder-button.test.ts
  it("通过系统 open-path API 打开 taskDirPath", () => {
    expect(source).toContain('fetch("/api/system/open-path"');
    expect(source).toContain("JSON.stringify({ path: dirPath })");
    // 任务页那一排按钮用的是 task.taskDirPath（不是别的字段）；TaskFolderIconButton 里也有一处同名调用，所以锚在解构 open: openTaskFolder 上
    expect(source).toMatch(/open: openTaskFolder[^}]*\}\s*=\s*useOpenTaskFolder\(task\.taskDirPath\)/);
    expect(source).toContain("onClick={() => void openTaskFolder()}");
  });

  it("按钮名保持任务文件夹，并用 tooltip 说明文件管理器行为", () => {
    // 结构化匹配（评审 r55 P3-6）：「任务文件夹」「在文件管理器打开」在注释 / toast / 图标按钮的 tooltip 里也出现，
    // 裸 toContain 删掉按钮本身也是绿的——这里锚在 JSX 结构上：Tooltip 的 content、以及 Button 末尾的文案
    expect(source).toMatch(/<Tooltip content="在文件管理器打开任务文件夹">\s*<Button/);
    expect(source).toMatch(/\)\}\s*任务文件夹\s*<\/Button>/);
    expect(source).not.toContain("taskDirAnchor");
    expect(source).not.toMatch(/getIdeAnchorProps\(task\.taskDirPath/);
  });
});
