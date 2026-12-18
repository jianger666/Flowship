/**
 * 全仓领域类型统一出口（barrel re-export）。
 *
 * 按领域拆分为四个子模块，保持 `@/lib/types` 100% 导入兼容：
 * - `./types/settings`：仓库、模型、提供方、设置项与桌面/浏览器配置
 * - `./types/task-models`：Action、Token 用量、MR、分支与工作区变更模型
 * - `./types/events`：上下文文档、事件流与产物修订快照
 * - `./types/task`：Task 容器、摘要与 MCP 健康状态
 */

export * from "./types/settings";
export * from "./types/task-models";
export * from "./types/events";
export * from "./types/task";
