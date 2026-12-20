"use client";

/**
 * 全局快捷键统一注册（C 批次）：挂在 providers、全站只此一个 keydown 入口
 *（散落 listener 的例外：Cmd+B 在 app-shell 持有侧栏 state、Cmd+J 在任务页组件、
 * Cmd+K 在 SearchDialog（搜索 + 命令合一面板、providers 挂载）——它们绑定局部 state、
 * 暂不上收；新增全局键一律加在这）。
 *
 * - Cmd/Ctrl+N：新建对话（输入框聚焦时也生效——带修饰键、不影响打字）
 * 键位匹配纯逻辑在 lib/keyboard-shortcuts（可单测）。
 */

import { useEffect, useRef } from "react";
import { useRouter } from "next/navigation";

import { useNewChat } from "@/hooks/use-new-chat";
import { useTaskList } from "@/hooks/use-task-list";
import { createModHotkeyHandler } from "@/components/hotkey-handler";
import { isModCombo } from "@/lib/keyboard-shortcuts";

export const GlobalShortcuts = () => {
  const router = useRouter();
  const { upsertTask } = useTaskList();

  // Cmd+N 新建对话：与侧栏同一 hook（内部有 creating 防连点）
  const { createChat } = useNewChat((task) => {
    upsertTask(task);
    router.push(`/tasks/${task.id}`);
  });
  // ref 化：keydown listener 只注册一次、不随 createChat 引用变化重绑
  const createChatRef = useRef(createChat);
  createChatRef.current = createChat;

  useEffect(() => {
    // Cmd+N 带修饰键、输入框聚焦时也放行（不劫持普通打字）；长按 repeat 帧只吞默认行为、不重复新建；
    // 顶层存在模态对话框（含图片预览灯箱）或事件已被局部消费时不触发路由跳转
    const onKeyDown = createModHotkeyHandler(
      (e: KeyboardEvent) => {
        if (e.defaultPrevented) return false;
        if (
          typeof document !== "undefined" &&
          document.querySelector('[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]')
        ) {
          return false;
        }
        return isModCombo(e, "n");
      },
      () => void createChatRef.current(),
    );
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  return null;
};
