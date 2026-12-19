# Flowship AI 上下文架构重构与优化报告

> 生成日期：2026-12-19 ｜ 基线提交：`20a208e9 (tag: v1.11.2)` ｜ 计量方法：`tiktoken:o200k_base`（可复现基准：[prompt-context-bench.test.ts](file:///Users/chenlujiang/Documents/my/Flowship/tests/prompt-context-bench.test.ts)）
>
> **验证状态声明**：本报告中的全部 Token 数据、功能断言与审查结论均来自本地隔离环境下的自动化单元测试、静态检查、合成基准测量与 6 轮独立只读代码审查（`Gemini Helium (XHigh)`，最终 `VERDICT: CLEAN（0 个问题）`）。未进行真实付费模型调用、未操作正式应用或用户数据、未发送真实飞书消息、未执行真实 `git push` / 创建 MR / 提测、未打包 App、未提交 Git 或发版。

---

## 1. 优化前的整体架构和问题

优化前，Flowship 的 AI 上下文体系由三条相互独立的提示词与工具装配链路组成：

- **Chat 模式**：`chat-inject.ts` → `chat-runner.ts`（`buildInitialPrompt`）→ `agent-backend.ts` / `custom-agent-backend.ts` / `antigravity-agent-backend.ts`。
- **Task 正式流程**：`task-runner.ts` → `task-prompts.ts`（`buildSuperPromptWithBudget` + `prompts/_super.md` + `prompts/_shared.md` + `prompts/action-*.md`）。
- **Task 独立答疑 / 定时触发（one-shot）**：`task-question-inject.ts` → `task-runner.ts`（`startOneShotQuestion`）→ `oneshot-session-memory.ts`。

系统性审计（基于 [prompt-audit-chat-task.md](file:///Users/chenlujiang/Documents/my/Flowship/docs/prompt-audit-chat-task.md) 与当前源码独立复核）发现三类核心瓶颈：

1. **正确性与安全边界散落漂移（A1–A10）**：GitLab 可信主机与公司环境的安全回退文案在压缩/裁剪后退化或丢失只读约束；规则禁用名单在压缩路径存在重新复活风险；`awaiting_ack` 审阅态冷恢复语义失真；资料变更后冷恢复未校验已投递签名；保活协议与回合结束指令互斥冲突且 `steerPlan`（action 运行中插话）误拼保活段；Chat / one-shot 的仓角色与读写边界缺失；`worktree` 与 `dev`/`ship` 分支规则互相打架；工具可见性/授权/描述失配；重建历史切片丢失来源隔离且 `meta` 字段错位。
2. **结构性冗余与预算失效（B1–B5）**：`[NEXT_ACTION]` 与附件被双写；问改二分类过宽；100 KiB 预算裁剪缺乏渐进压缩（超 1 字节即同时压扁多段），且 `chat` / `one-shot` 均未完整纳入预算；技能目录超过数十个时线性爆炸甚至在 300 个技能压力下整段被裁光；模板变量替换误改自定义技能里的 `{{CUSTOM_FIELD}}`。
3. **工具定义常驻开销过高（双桥接 + 高级浏览器 ≈ 15k–17k Token）**：`flowship-tools.ts`、`browser/tools*.ts`、`desktop/tools.ts` 与 `cursor-subagent.ts` 的工具描述包含大量重复教程和防御性长句，且 pi 后端每次普通编码/对话请求都全量携带 35 个 `browser_*` 与 11 个 `desktop_*` 工具定义。

---

## 2. 本次采用的最终架构及设计原因

本次重构遵循“**单源事实（Single Source of Truth）+ 渐进加载 + 确定性程序守卫 + 发送成功后提交状态**”四项原则：

1. **统一上下文公共块**（[context-blocks.ts](file:///Users/chenlujiang/Documents/my/Flowship/src/lib/server/prompts/context-blocks.ts)）：收口 `BackendContextKind`（区分 `cursor` / `pi` / `antigravity`）、`GitlabAccessState` 结构化状态与 `buildGitlabSafetyFallback` / `buildGitlabAccessDirectiveFromState` / `inferGitlabAccessStateFromSection`、`buildCompanyEnvSafetyFallback`（含 `部分只读` 与受控脚本红线）、`BROWSER_SAFETY_SECTION`、`DESKTOP_SAFETY_SECTION`、`buildActionGitBoundaryBlock`、`resolveShipPushScriptPath`、`resolveShipConflictPlaybookPath`，消除跨入口文案漂移。
2. **渐进式预算裁剪与版本化签名**（[prompt-budget.ts](file:///Users/chenlujiang/Documents/my/Flowship/src/lib/server/prompt-budget.ts)、[context-docs-signature.ts](file:///Users/chenlujiang/Documents/my/Flowship/src/lib/context-docs-signature.ts)）：
   - 按 `L3 → L2 → L1` 逐段压缩、达标即停（不再超 1 字节同时压扁所有段）。
   - Chat 起手、Task 正式、one-shot 首轮与 `followPrompt` 全部纳入 `PROMPT_BUDGET_BYTES`（100 KiB）。
   - 引入 `CONTEXT_DOCS_TRUNCATED_PREFIX = "truncated:"`、`formatDeliveredContextDocsSig`、`matchesDeliveredContextDocsSig`：区分“从未成功投递（`""`）”“全量投递（`<rawSig>`）”与“按预算裁剪投递（`truncated:<rawSig>`）”，既不谎报全量投递，又避免 >100 KiB 文档未变更时冷恢复/热追问反复丢历史重建。
3. **动态能力加载（按后端差异化落地）**：
   - **pi 后端**（[dynamic-tool-loading.ts](file:///Users/chenlujiang/Documents/my/Flowship/src/lib/server/dynamic-tool-loading.ts)、[custom-agent-backend.ts](file:///Users/chenlujiang/Documents/my/Flowship/src/lib/server/custom-agent-backend.ts)）：默认仅暴露核心工具 + 轻量 `load_tool_group` 发现工具；命中高置信意图或由模型调用 `load_tool_group` 时，经 `session.setActiveToolsByName` 同轮激活对应工具组并同步返回对应安全边界；`resume` 自动从会话历史恢复已用组，未激活组仅注入 1 行提示；非属主受限轮硬拒。
   - **Cursor 后端**（[agent-backend.ts](file:///Users/chenlujiang/Documents/my/Flowship/src/lib/server/agent-backend.ts)）：利用 `@cursor/sdk` 1.0.37 的 `SendOptions.local.customTools` 通过 `wrapAgentWithLiveTools` Proxy（严格在 `subagent.attach(...)` 之前包装以保留 WeakMap 引用）按能力签名实时刷新工具表；发送失败（同步抛错或 reject）自动回滚 `lastSig`。
4. **Action 手册条件化与按需外提**：精简 `prompts/_super.md`、`prompts/_shared.md` 与 `action-{plan,build,review,ship,ship-update}.md`，将低频高体积的冲突解算细则拆至 [action-ship-conflict.md](file:///Users/chenlujiang/Documents/my/Flowship/prompts/action-ship-conflict.md)（仅 `has_conflicts: true` 且用户选 AI 解冲突时按需 `read`），同时通过全量单测保护全部高价值行为锚点。
5. **所有状态去重与签名后置提交**：`deliveredContextDocsSig`、`sentMediaReminder`、`lastKeepAliveKey`、`startSnapshot` 全部延后到发送成功后提交；Antigravity `onAgentIdResolved` 与 `initialSendSucceeded` 双条件门控。

---

## 3. 原审计报告中每个问题的处理结果

| 编号 | 级别 | 原审计问题 | 处理结果 | 关键代码位置 |
|---|---|---|---|---|
| **A1** | P0 | 超预算后 GitLab 指令可能指向错误主机 / 泄露凭据 | **已修复**：引入结构化 `GitlabAccessState` 与 `buildGitlabSafetyFallback`，全量/压缩/裁剪均绝不退回「host 见仓库 origin」；`resolveGitHostForPrompt` 返回 `status`；公司环境回退保留 `PG/Redis/XXL-Job/Nacos` 只读及 `部分只读` 与受控脚本红线 | `context-blocks.ts`、`trusted-git-host.ts`、`task-prompts.ts`、`chat-runner.ts` |
| **A2** | P1 | 禁用规则在 Task 压缩后重新进入上下文 | **已修复**：统一 `readAppRulesSnapshot` 扫描（忽略大小写 `.MDC`、真实过滤 `disabledRules`、空正文回退 `description`、截断超长首行）；单测真实写入 `config.json` 的 `disabledRules` 验证过滤有效 | `cursor-config.ts`、`task-prompts.ts`、`prompt-context-refactor-regressions.test.ts` |
| **A3** | P1 | `awaiting_ack` 审阅中的冷恢复误导成「继续完成提测」 | **已修复**：`buildResumeActionInstruction` 对 `wakeReason: "review"` 显式标注 `〈产出审阅中〉`、不自动再提测、新消息置顶 | `task-prompts.ts` |
| **A4** | P1 | 资料变更后恢复会话仍按旧内容回答 | **已修复**：新增持久化字段 `deliveredContextDocsSig`；切换 `sessionAgentId` 自动清空；`chat-inject` 冷恢复与热路径统一用 `matchesDeliveredContextDocsSig` 比对；`buildTaskUpdateHint` 检出 `reqId` / 仓属性 / 文档增改删且排除 owner note | `task.ts`、`task-fs-core.ts`、`task-fs.ts`、`context-docs-signature.ts`、`chat-runner.ts`、`chat-inject.ts` |
| **A5** | P1 | 回合收尾同时要求“结束”和“挂起”，等待协议有偏差 | **已修复**：`keepAliveSection` 与 `loop-wait/route.ts` 协议（`# loop-wait ...` / `[LOOP_MESSAGES]` / `[LOOP_TIMEOUT]` / `[LOOP_END]`）完全对齐；`chatTurnProtocolSection({ keepAlive })` 与结束语互斥；`keepAliveActive` 显式透传，移除文本启发式判断；`awaiting_ack` 审阅轮与 `steerPlan`（action `running`）均禁止保活 | `turn-discipline.ts`、`loop-wait/route.ts`、`task-question-inject.ts`、`task-runner.ts`、`chat-runner.ts` |
| **A6** | P1 | Chat 未说清只读/非 Git 仓，独立答疑缺写入边界 | **已修复**：`formatRepoSectionForPrompt` 区分单/多非 Git 目录（不再声称都是 git repo）；Chat / Task / One-shot 共用 `BROWSER_SAFETY_SECTION`、`DESKTOP_SAFETY_SECTION`；`validateSubmitMr` 与 `validateChatSubmitMr` 均显式拒绝 `nonGitRepoPaths` | `path-utils.ts`、`context-blocks.ts`、`submit-mr-guard.ts`、`chat-runner.ts`、`task-runner.ts` |
| **A7** | P1 | 分支禁令与动作手册冲突，提测脚本相对路径不可靠 | **已修复**：`buildActionGitBoundaryBlock` 显式覆盖 `worktree` / `direct` / `dev` 直推特例 / `ship __conflict` / `custom` / 只读 / 测试任务；`resolveShipPushScriptPath` 解析随包绝对路径；`action-ship.md` 与 `action-ship-update.md` 的 `noShipScript` 分支补全 `HEAD_SHA` 与对齐后的 `PROJECT_PATH` 解析 | `context-blocks.ts`、`prompts/action-ship.md`、`prompts/action-ship-update.md`、`scripts/ship-repo-push.sh` |
| **A8** | P1 | 可见工具、可执行工具与提示词不一致 | **已修复**：Chat `submit_mr` 补全 `callerStillValid` / 非属主拒 / `validateChatSubmitMr` / `assertTrustedGitHost` / `removeSourceBranch: false` / `tryClaimSideEffect` / `releaseSideEffect(mrClaim)`；`share_to_group` 明确 Chat 无 `notify_group_testers`；`preview` 的 `runningHint()` 按 `isBrowserBridgeAvailable()` 条件化；`desktop/tools.ts` 默认保留热开启 11 工具，Cursor 路径传 `controlOnlyWhenDisabled: true`；修复 `chat-runner.ts` `getMRMergeStatus` 与 `upsertChatMR` 返回 `null` 时的 `persisted: false` 警告 | `chat-runner.ts`、`flowship-tools.ts`、`desktop/tools.ts`、`preview-launch.ts` |
| **A9** | P1 | 独立答疑授权口径和跨轮工具切换互相干扰 | **已修复**：`oneshot-session-memory.ts` 记录 `scheduled` / `customActionRosterSig` / `contextDocsSig` / `hasBrowser` / `hasDesktop`；`followPrompt` 逐项差量更新并经过 `applyPromptBudget`，`scheduled ↔ normal` 切换时强制覆盖边界 | `oneshot-session-memory.ts`、`task-runner.ts` |
| **A10** | P1 | 重建历史和浏览器交还丢失消息来源 | **已修复**：`browser/handback.ts` 使用显式 `triggerSource: "browser_handback"`（不再冒充 `scheduledTrigger`）；`chat-history-inject.ts` 对齐 `group-route.ts` 真实 `meta`（`groupSender`、`groupSenderIsBot`、`groupNonOwnerTurn`、`correlatedAnswer` 字符串、`isOwner` 及 `absPath/relPath/filename` 附件对象），非属主历史包裹 `<historical_external_data>` 并剥除 `\p{Cf}` 与 ASCII 控制字符、转义闭合变体、单行化 `senderName`、附件内置；`group-route.ts` 仅在真实属主非引用/非外来轮写 `isOwner: true` | `browser/handback.ts`、`chat-inject.ts`、`task-question-inject.ts`、`chat-history-inject.ts`、`feishu-bridge/group-route.ts` |
| **B1** | P2 | Task 续用推进消息含两份动作头和附件 | **已修复**：`buildNextActionBody` 仅产正文，外层 `[NEXT_ACTION]` 头与 `[ATTACHED_IMAGES]` 由 `buildAgentMessage` 单次封装 | `task-prompts.ts`、`chat-pending.ts` |
| **B2** | P2 | 问句和改动要求分类过宽 | **已修复**：`_super.md` 与 one-shot 边界明确「纯疑问/否定/致谢只读不改」「明确小改动直接改、不弹复述」「其余先 `ask_user` 复述确认」 | `prompts/_super.md`、`task-runner.ts` |
| **B3** | P2 | 100 KiB 裁剪覆盖不全且超 1 字节同时压扁多段 | **已修复**：`applyPromptBudget` 改为按 tier 从低到高逐段渐进压缩、达标即停；新增 `promptBudgetCompressed` 落进 `run-perf-record.ts`；Chat / Task / one-shot 全链路接入预算 | `prompt-budget.ts`、`run-perf-record.ts`、`chat-runner.ts`、`task-runner.ts` |
| **B4** | P2 | 技能目录线性增长、压缩后可能找不回 | **已修复**：`skills.length > 20` 自动切换紧凑分组渲染，`renderSkillsCompressed` 严格小于全量且优先保留 `action`/`kbRoot`/`paths` 技能；300 个额外技能压力测试下全部保留索引不丢光 | `skills-loader.ts`、`task-prompts.ts` |
| **B5** | P2 | 自定义技能双花括号被平台改写 | **已修复**：`fillKnownTemplateVars` 仅替换已知平台变量，保留自定义技能中的未知 `{{CUSTOM_FIELD}}` | `task-prompts.ts` |

---

## 4. 本次额外发现的问题及修复结果

除了原审计报告的 15 项（A1–A10、B1–B5）之外，重构实施与 6 轮独立 `Gemini Helium (XHigh)` 反向审查中还独立发现并修复了以下真实缺陷：

1. **Antigravity 首包失败前提前落盘签名（R1 P1-1）**：`onAgentIdResolved` 仅在 `live.initialSendSucceeded` 为真后才写入 `deliveredContextDocsSig`，与 `agent.send` 成功返回分支双路径互斥、无提前提交风险。
2. **`PiRunAdapter` 缺失 `onDidChangeStatus` 导致失败/取消 run 被错记 `ok`（R1 P1-2）**：补齐 `status` 与 `onDidChangeStatus`（已 ended 时立即回放），对齐 `run-perf.ts` 终态判定；同时修复构造期 `getSessionStats()` 抛错时 `startTokens = null` 从 0 相减上报历史累计 token 的漏洞（R1 P2-4）。
3. **Cursor `wrapAgentWithLiveTools` 包装顺序破坏 WeakMap 与参数 arity（R1/修复期）**：改为在 `subagent.attach(...)` 之前包装 Proxy，并在 `sendOpts === undefined` 时保持 `origSend.call(target, prompt)` 单参数调用，且在同步抛错/reject 时按 `lastSig === sig` 守卫回滚。
4. **`<historical_external_data>` 标签逃逸与 `group-route` 字段错位（R1 P1-3、R2 P1-NEW-1、R2 P3-NEW-1、R3 P2-1/P2-2）**：剥除 `\p{Cf}` 与非 `\t`/`\n`/`\r` 的 ASCII 控制字符、转义全部闭合/开启变体；对齐 `groupSender` / `groupSenderIsBot` / `groupNonOwnerTurn` / `correlatedAnswer` 字符串与 `absPath`/`relPath`/`filename` 对象字段；`group-route.ts` 仅对真实属主非引用/非外来轮写 `isOwner: true`。
5. **`task-question-inject.ts` TDZ 与 `steerPlan` 保活冲突（验证期 + R2 P2-NEW-1）**：将 `const keepAliveOn` 移至 `ackAction` 声明之后修复 TDZ 引用；删除 `steerPlan` 中与 `MID_RUN_USER_MESSAGE_FOOTNOTE` 互斥的 `keepAliveSection` 拼接。
6. **`truncated:<sig>` 热路径裸 `===` 引发自我销毁式懒重启（R3 P2-3/P3-1、R4 P1-1）**：`chat-inject.ts:956` 统一复用 `matchesDeliveredContextDocsSig`，防止 `resumeChatSession` 后立刻被懒重启清空历史；`one-shot` `followPrompt` 同样经过 `applyPromptBudget` 并写 `truncated:<sig>`。
7. **`scripts/ship-repo-push.sh` 与 `prompts/action-ship*.md` SSH 端口解析 bug（R2 P3-NEW-2/P3-NEW-3）**：修复 `ssh://git@gitlab.corp.com:2222/group/repo.git` 残留 `2222/` 的 `sed` 正则，与 `src/lib/git-remote.ts` 对齐。
8. **`chat-runner.ts` 细节缺陷与测试假绿**：修复 `getMRMergeStatus` 参数、`releaseSideEffect(mrClaim)`、`taskActionHandler` 绑定到 `RunningChatRecord` 按引用卸载、`chat-queue-send-now.ts` 补 `shouldKeepAliveTurn` 导入、`antigravity-agent-backend.ts` `opts.input.*`、`run-perf.ts` 复用 `resolveToolResultStatus`、`prompt-context-refactor-regressions.test.ts` A2 假绿用例修复。

---

## 5. 完整修改文件清单

共 **70 个修改文件（`+2,719 / -1,831`）+ 5 个新增文件**（另有本报告 1 份文档）。

### 新增文件（5 个）
- [prompts/action-ship-conflict.md](file:///Users/chenlujiang/Documents/my/Flowship/prompts/action-ship-conflict.md)（按需加载的 AI 解冲突细则，3,754 B）
- [src/lib/server/prompts/context-blocks.ts](file:///Users/chenlujiang/Documents/my/Flowship/src/lib/server/prompts/context-blocks.ts)（统一安全与上下文公共块）
- [src/lib/server/dynamic-tool-loading.ts](file:///Users/chenlujiang/Documents/my/Flowship/src/lib/server/dynamic-tool-loading.ts)（pi 动态工具分组与 `load_tool_group`）
- [tests/prompt-context-bench.test.ts](file:///Users/chenlujiang/Documents/my/Flowship/tests/prompt-context-bench.test.ts)（`tiktoken:o200k_base` 可复现基准）
- [tests/prompt-context-refactor-regressions.test.ts](file:///Users/chenlujiang/Documents/my/Flowship/tests/prompt-context-refactor-regressions.test.ts)（24 项重构与审查回归测试）

### 修改文件（70 个）
- **提示词与脚本（9）**：`prompts/_shared.md`、`prompts/_super.md`、`prompts/action-build.md`、`prompts/action-plan.md`、`prompts/action-review.md`、`prompts/action-ship-update.md`、`prompts/action-ship.md`、`scripts/lib/assemble-server.mjs`、`scripts/ship-repo-push.sh`。
- **API 与共享库（5）**：`src/app/api/tasks/[id]/loop-wait/route.ts`、`src/lib/chat-history-inject.ts`、`src/lib/context-docs-signature.ts`、`src/lib/path-utils.ts`、`src/lib/types/task.ts`。
- **后端 / 会话 / 注入 / 预算 / 观测 / 技能 / 安全（27）**：`src/lib/server/agent-backend.ts`、`antigravity-agent-backend.ts`、`antigravity-mcp-bridge.ts`、`chat-inject.ts`、`chat-pending.ts`、`chat-queue-send-now.ts`、`chat-runner.ts`、`cursor-config.ts`、`cursor-subagent.ts`、`custom-agent-backend.ts`、`feishu-bridge/group-route.ts`、`flowship-tools.ts`、`oneshot-session-memory.ts`、`pi-coding-tools.ts`、`preview-launch.ts`、`prompt-budget.ts`、`run-perf-record.ts`、`run-perf.ts`、`skills-loader.ts`、`submit-mr-guard.ts`、`task-fs-core.ts`、`task-fs.ts`、`task-prompts.ts`、`task-question-inject.ts`、`task-runner.ts`、`tool-result-persist.ts`、`trusted-git-host.ts`、`turn-discipline.ts`。
  *(注：共 28 个，含上述 `turn-discipline.ts`。)*
- **浏览器与桌面工具（11）**：`src/lib/server/browser/handback.ts`、`tools-clipboard.ts`、`tools-debug.ts`、`tools-net-rules.ts`、`tools-perf.ts`、`tools-record.ts`、`tools-sources.ts`、`tools-touch.ts`、`tools.ts`、`src/lib/server/desktop/prompt.ts`、`src/lib/server/desktop/tools.ts`。
- **测试文件（17）**：`tests/action-dev-prompt-git.test.ts`、`browser-handback-deliver.test.ts`、`browser-tools-r1.test.ts`、`chat-inject-session-rebuilt.test.ts`、`chat-queue-send-now.test.ts`、`git-token-env.test.ts`、`playbook-conditionals.test.ts`、`preview-tool.test.ts`、`prompt-tool-names.test.ts`、`protocol-signals.test.ts`、`round17-batch18-fixes.test.ts`、`round9-batch10-fixes.test.ts`、`run-perf-record.test.ts`、`schedule-wiring-contract.test.ts`、`task-prompt-cursor-rules.test.ts`、`trusted-git-host-port.test.ts`、`trusted-git-host.test.ts`。

*(核计：9 + 5 + 28 + 11 + 17 = 70 个修改文件。)*

---

## 6. Chat 模式优化内容

- 起手 prompt 纳入 `PROMPT_BUDGET_BYTES`（100 KiB），与 Task 共用 `context-blocks.ts` 安全边界与回退文案。
- 回合协议收口为 `chatTurnProtocolSection({ keepAlive })`，消除与保活段的互斥冲突；`sentMediaReminder`、`lastKeepAliveKey`、`deliveredContextDocsSig` 仅在发送成功后提交。
- 历史切片（`chat-history-inject.ts`）按真实 `group-route` 字段区分属主、群成员、群机器人、定时触发、浏览器交还、关联群回执，外来内容包裹 `<historical_external_data>` 并防控制字符/标签变体逃逸。
- `chat` 模式 `submit_mr` 强化仓范围、只读仓、`nonGitRepoPaths`、可信主机与并发锁校验，且 `upsertChatMR` 返 `null` 时显式告知 `persisted: false`。
- 并行化 `loadCompanyEnvBriefSection()` 与技能/身份加载；`chat_web_single_repo` 正文 2,308 → 2,212 Token（-4.2%），`chat_web_keepalive` 2,810 → 2,573 Token（-8.4%）。

---

## 7. Task 模式优化内容

- `prompts/_super.md` 与 `prompts/_shared.md` 去重紧缩并保留全部核心协议锚点（`advance_next`、`preview`、外部动作、`先看是不是「点名要跑一个 action」`、二分类、`[TASK_UPDATED]`、`终结 / 归档 / 删除`）。
- 消除 `[NEXT_ACTION]` 与 `[ATTACHED_IMAGES]` 双份注入（`buildNextActionBody` + `buildAgentMessage`）。
- `task-runner.ts` one-shot 通道引入 `oneshot-session-memory.ts` 差量同步、`applyPromptBudget`（覆盖首轮与 `followPrompt`）、`keepAliveActive` 显式透传、以及 `scheduled ↔ normal` 边界强制覆盖。
- 复用 build（无附件）正文从 5,371 → 1,739 Token（-67.6%）；正式 Task 首次正文普遍下降 **24.8%～38.8%**（`dev` 因新增 A7 Git 允许范围保护块，整体仍下降 **5.5%～5.6%**）。

---

## 8. 各 Action 的优化内容

- **`plan`**（4,977 → 1,632 Token，**-67.2%**）：去除冗余模板说明，保留「没有该章节 = 用户没加文档」等核心语义。
- **`build`**（5,190 → 1,484 Token，**-71.4%**）：改为条件块（`isWorktree` / `isDirectRun` / `hasPlan` / `hasReview` / `hasPrevBuild`），保留 `git branch --show-current` 铁律与 `advance_next` 锚点。
- **`review`**（7,023 → 2,373 Token，**-66.2%**）：条件化 `hasPlan`，保留 §6 决策落地规范与 `不要自己进入下一 action`。
- **`ship`（完整版）**（6,364 → 2,735 Token，**-57.0%**）：条件化 `wk` / `hasMultiRepo` / `testersPending` / `testersAutoProbe` / `hasShipScript` / `noShipScript` / `hasFeishu`；将解冲突细则拆至按需读取的 `action-ship-conflict.md`；补齐 5 条红线计数与 SSH 端口安全 `PROJECT_PATH` 解析。
- **`ship-update`**（3,384 → 1,545 Token，**-54.3%**）：精简至完整版约一半；保留 `feishuTesterUserKeys 非空时`、`noShipScript` 的 `HEAD_SHA` 与 `PROJECT_PATH` 解析。
- **`dev`（direct / mr）**（direct 2,588 → 2,688，+3.9%；mr 2,802 → 2,901，+3.5%）：Git 命令块零改动，仅增加 A7「本轮 Git 允许范围」消除与通用 worktree 默认约束的冲突；整体 task 正文（含 super-prompt）仍分别降 **-5.6%** 与 **-5.5%**。

---

## 9. 工具定义专项优化结果

回答任务书 §18 的核心问题：**之前约 15,000～17,000 Token 的工具定义开销，优化后究竟还剩多少？**

- **静态压缩后（Cursor / 全量挂工具场景，`tiktoken:o200k_base`）**：
  - Chat 网页端（无桥接，10 工具）：4,974 → **2,595 Token**（**-47.8%**，desc 4,117 → 1,738）
  - Task 正式网页端（无桥接，14 工具）：6,254 → **3,145 Token**（**-49.7%**，desc 5,231 → 2,122）
  - One-shot 属主网页端（7 工具）：3,775 → **1,839 Token**（**-51.3%**，desc 3,213 → 1,277）
  - One-shot 定时网页端（3 工具）：1,823 → **934 Token**（**-48.8%**，desc 1,532 → 643）
  - Chat 桌面端双桥接+高级（56 工具）：15,439 → **10,684 Token**（**-30.8%**，desc 8,372 → 4,798，schema 7,371 → 6,190）
  - Task 正式桌面端双桥接+高级（60 工具）：16,719 → **11,234 Token**（**-32.8%**，desc 9,486 → 5,182，schema 7,562 → 6,381）
  - One-shot 属主双桥接+高级（53 工具）：14,240 → **9,928 Token**（**-30.3%**）
  - One-shot 定时双桥接+高级（49 工具）：12,288 → **9,023 Token**（**-26.6%**）
- **pi 后端动态能力加载后（未激活浏览器/桌面时）**：
  - 35 个 `browser_*`（共 **6,955 Token**）与 11 个 `desktop_*`（共 **1,138 Token**），合计 **8,093 Token** 从普通对话/编码轮次的活跃工具集合中移除，仅常驻轻量 `load_tool_group` 发现工具。因此 pi 常规编码轮次下 Task 正式会话的实际系统+子代理工具定义接近 **~3.1k Token + `load_tool_group`**（相对基线 16,719 Token 下降约 **80%**；*注：`load_tool_group` 本身约 150–200 Token，未单独纳入 `baseline/after` 静态对比脚本，见 §14*）。
- **为什么仍保留剩余 ~10.7k～11.2k Token（Cursor 全量双桥接场景）？**
  1. **强类型参数 Schema 是主要刚性构成**：优化后 `tools_task_formal_dual_adv` 总 11,234 Token 中，**Schema 占 6,381 Token（56.8%）**（仅 35 个浏览器工具的枚举/ref/选项就占绝大部分），不能随意删参数以免丧失工具能力。
  2. **高价值行为锚点不可压丢**：例如 `set_owner_note`（防口头收回未落盘、区分群属主与非属主）、`expect_group_reply`（防机器人互回成环、`open_id` 禁填显示名、同群 `NO_REPLY`）、`wait`（仅「立即发送」唤醒、不等于完成）、`advance_next`（外部动作明说才登记）、`preview`（终结/归档/删除才清理、点「停止」不停）、`browser_network_rules`（头值不会出现在任何输出里）、`browser_record`（`redacted-gap` / 用户可随时停）。
  3. **Cursor SDK 限制**：`SendOptions.local.customTools` 可按能力开关热刷新，但没有内置的“先隐藏 tool schema、模型调完再原轮展开”机制——因此在桌面双桥接开启且 `browserAdvancedTools` 开启时，Cursor 仍需携带全部 56/60 个工具（已通过关闭高级工具选项及本轮精简大幅压低常驻开销）。

### 单工具缩减 Top 15（基线 Total Token 降序）

| 工具 | 总 Token（前 → 后） | 变化 | 描述 Token（前 → 后） | 变化 |
|---|---:|---:|---:|---:|
| `expect_group_reply` | 887 → 347 | -60.9% | 799 → 263 | -67.1% |
| `advance_next` | 814 → 279 | -65.7% | 719 → 187 | -74.0% |
| `wait` | 680 → 254 | -62.6% | 633 → 211 | -66.7% |
| `browser_sources` | 646 → 371 | -42.6% | 113 → 42 | -62.8% |
| `schedule` | 594 → 240 | -59.6% | 503 → 153 | -69.6% |
| `browser_network_rules` | 588 → 386 | -34.4% | 182 → 109 | -40.1% |
| `browser_network` | 557 → 327 | -41.3% | 133 → 61 | -54.1% |
| `browser_emulate` | 553 → 513 | -7.2% | 96 → 56 | -41.7% |
| `set_owner_note` | 492 → 268 | -45.5% | 446 → 223 | -50.0% |
| `browser_save` | 482 → 323 | -33.0% | 106 → 53 | -50.0% |
| `browser_debug` | 477 → 303 | -36.5% | 110 → 41 | -62.7% |
| `preview` | 426 → 166 | -61.0% | 367 → 112 | -69.5% |
| `share_to_group` | 405 → 236 | -41.7% | 289 → 122 | -57.8% |
| `browser_screenshot` | 392 → 266 | -32.1% | 98 → 30 | -69.4% |
| `notify_group_testers` | 380 → 148 | -61.1% | 331 → 101 | -69.5% |

*(另有 `browser_touch` 376→235 [-37.5%]、`submit_mr` 353→266 [-24.6%]、`browser_record` 336→208 [-38.1%]。)*

---

## 10. Skills 和 MCP 优化结果

- **Skills 索引分级渲染**（`skills-loader.ts`、`task-prompts.ts`）：`skills.length > 20` 时自动切到紧凑分组格式，`renderSkillsCompressed` 严格小于全量且优先保留 `action` / `kbRoot` / `paths` 技能；整段裁剪占位优先列 `action` 技能名。
- **压力测试对比（额外注入 50 / 150 / 300 个技能）**：
  - Chat + 50 技能：8,058 → 3,349 Token（**-58.4%**）
  - Plan + 50 技能：17,267 → 8,690 Token（**-49.7%**）
  - Chat + 150 技能：19,558 → 3,749 Token（**-80.8%**）
  - Plan + 150 技能：24,909 → 9,090 Token（**-63.5%**）
  - Chat + 300 技能：**基线整段被丢光仅剩 1,370 Token** → 优化后 **4,349 Token（全量保留名称索引）**
  - Plan + 300 技能：11,854 → 9,690 Token（**-18.3%，全量保留名称索引**）
- **MCP 侧**：保持既有 `disabledMcpServers` / `filterHealthyMcp` 探活与 `antigravity-mcp-bridge.ts` 兼容修补，未改动 MCP 协议或凭据隔离逻辑。

---

## 11. 上下文生命周期优化结果

- **统一后置提交**：`deliveredContextDocsSig`、`sentMediaReminder`、`lastKeepAliveKey`、`startSnapshot` 全部在 `send` 成功后提交；`setTaskSessionAgentId` 切换会话 ID 时清旧 `deliveredContextDocsSig`。
- **Antigravity 双条件门控**：`onAgentIdResolved` 与 `initialSendSucceeded` 共同满足时才持久化 `deliveredContextDocsSig`，防止首包失败留下“空会话已同步文档”的假状态。
- **`truncated:<sig>` 三态区分**：未投递（`""` / `undefined`）、全量投递（`<rawSig>`）、按预算裁剪投递（`truncated:<rawSig>`）；全库 3 处消费点（`chat-inject.ts:810`、`chat-inject.ts:956`、`task-runner.ts:6225`）统一经 `matchesDeliveredContextDocsSig` 判定。
- **pi 动态组粘性与恢复**：`activatedGroups` 同一会话内粘性保持，`resumeCustomAgent` 从历史 `toolCall` 自动恢复已用组（受当前可用组约束）。
- **one-shot 记忆差量**：`oneshot-session-memory.ts` 追踪 `scheduled`、`customActionRosterSig`、`contextDocsSig`、`hasBrowser`、`hasDesktop`，变化时局部补发或覆盖边界。

---

## 12. Prompt Cache 和性能优化结果

- **稳定前缀保护**：工具与 `skills` 排序保持确定性；`activatedGroups` 粘性保持，避免同会话内反复改写工具列表击穿前缀缓存；高频变化字段（用户消息、差量文档、动态时间）继续后置。
- **并行加载**：`task-runner.ts` 将 `loadCompanyEnvBriefSection()` 与 `skillsPromise` / `identityPromise` 并行执行。
- **消除重复预算包装**：`pi-coding-tools.ts` 移除外层重复 `withModelBudget` 包装（`buildNativeToolAliasWrappers` 已包装）。
- **观测精度提升**：`run-perf-record.ts` 新增 `promptBudgetCompressed`（维持 `MAX_TOOL_KEYS = 24` 以保 `< 4KB` 记录预算）；`run-perf.ts` 复用 `resolveToolResultStatus`；`PiRunAdapter` 补齐 `onDidChangeStatus` 并在 `!this.startTokens` 时跳过误上报。
- *说明*：实际缓存命中 Token、TTFT、端到端耗时依赖真实 Provider 线上流量，本次未测量（见 §14 / §19）。

---

## 13. 不同 Provider 的兼容性分析

| Provider | 工具装配 / 动态加载策略 | 本次改动与兼容性 | 限制 / 未验证项 |
|---|---|---|---|
| **Cursor**（`@cursor/sdk` 1.0.37） | `SendOptions.local.customTools` 实时刷新（`wrapAgentWithLiveTools` 在 `subagent.attach` 之前包装）；`computerUse=false` 时仅留控制面 2 工具 | 全部静态精简、WeakMap 保真、错误回滚 `lastSig`、单参数 `send(prompt)` 均通过单测；原生 `task` 仍禁用 | SDK 无同轮工具懒展开 API，开启双桥接+高级浏览器时仍常驻 56/60 个工具 |
| **pi**（`@earendil-works/pi-*` 0.84.2） | `load_tool_group` + `session.setActiveToolsByName` 同轮激活，历史自动恢复已用组，非属主轮硬拒 | `preparePiDynamicTools` 去重共享；`PiRunAdapter` 实现 `status` + `onDidChangeStatus` + `startTokens` 保护；保留 `buildCustomTools` 签名 | 真实 LLM 是否在未命中正则时稳定先调 `load_tool_group` 尚未做真模型验收 |
| **Antigravity** | 独立的 `BackendContextKind = "antigravity"`，不混入 `pi` | 修复 `opts.input.callerToken` / `opts.input.systemToolNames`；`onAgentIdResolved` 与 `initialSendSucceeded` 双门控防提前落盘 | 未接入 `load_tool_group` 同轮动态刷新；真实 ACP 链路待真模型验证 |

---

## 14. 优化前后 Token 量化对照表

> 计量工具：`tiktoken:o200k_base`；基线/优化后原始 JSON 分别保存在会话 scratch 目录 `baseline.json` 与 `after.json`；可由 `PROMPT_BENCH_REQUIRE_TIKTOKEN=1 PROMPT_BENCH_OUT=<path> pnpm vitest run tests/prompt-context-bench.test.ts` 复现。

### 14.1 提示词正文对照

| 场景 | 优化前（Bytes / Token） | 优化后（Bytes / Token） | Token 变化 | 比例 |
|---|---:|---:|---:|---:|
| `chat_web_single_repo` | 8,335 B / 2,308 t | 7,976 B / 2,212 t | -96 | -4.2% |
| `chat_web_no_repo` | 8,445 B / 2,333 t | 8,086 B / 2,237 t | -96 | -4.1% |
| `chat_web_flowship_repo` | 9,485 B / 2,614 t | 9,126 B / 2,518 t | -96 | -3.7% |
| `chat_web_keepalive` | 10,175 B / 2,810 t | 9,243 B / 2,573 t | -237 | -8.4% |
| `chat_web_history_12` | 44,803 B / 8,444 t | 44,511 B / 8,367 t | -77 | -0.9% |
| `chat_dual_bridge_adv` | 14,525 B / 3,885 t | 14,166 B / 3,789 t | -96 | -2.5% |
| `task_plan` | 38,807 B / 11,517 t | 25,010 B / 7,553 t | -3,964 | -34.4% |
| `task_plan__playbook` | 16,598 B / 4,977 t | 5,115 B / 1,632 t | -3,345 | -67.2% |
| `task_build` | 39,931 B / 11,730 t | 24,691 B / 7,405 t | -4,325 | -36.9% |
| `task_build__playbook` | 17,719 B / 5,190 t | 4,793 B / 1,484 t | -3,706 | -71.4% |
| `task_review` | 45,729 B / 13,563 t | 27,513 B / 8,294 t | -5,269 | -38.8% |
| `task_review__playbook` | 23,514 B / 7,023 t | 7,612 B / 2,373 t | -4,650 | -66.2% |
| `task_review_dual_bridge_adv` | 51,919 B / 15,140 t | 33,703 B / 9,871 t | -5,269 | -34.8% |
| `task_ship_full` | 43,299 B / 12,905 t | 28,729 B / 8,657 t | -4,248 | -32.9% |
| `task_ship_full__playbook` | 21,090 B / 6,364 t | 8,834 B / 2,735 t | -3,629 | -57.0% |
| `task_ship_update` | 33,359 B / 9,925 t | 24,804 B / 7,467 t | -2,458 | -24.8% |
| `task_ship_update__playbook` | 11,150 B / 3,384 t | 4,909 B / 1,545 t | -1,839 | -54.3% |
| `task_dev_direct` | 31,323 B / 9,261 t | 29,382 B / 8,742 t | -519 | -5.6% |
| `task_dev_direct__playbook` | 8,640 B / 2,588 t | 9,013 B / 2,688 t | +100 | +3.9% |
| `task_dev_mr` | 31,831 B / 9,464 t | 29,877 B / 8,944 t | -520 | -5.5% |
| `task_dev_mr__playbook` | 9,205 B / 2,802 t | 9,565 B / 2,901 t | +99 | +3.5% |
| `task_reuse_build_no_att` | 18,409 B / 5,371 t | 5,726 B / 1,739 t | -3,632 | -67.6% |
| `task_reuse_build_with_att` | 18,993 B / 5,553 t | 6,310 B / 1,921 t | -3,632 | -65.4% |
| `task_resume_build` | 41,903 B / 12,327 t | 26,622 B / 7,994 t | -4,333 | -35.2% |
| `task_user_msg_normal` | 826 B / 202 t | 853 B / 207 t | +5 | +2.5% |
| `task_user_msg_midrun` | 944 B / 235 t | 944 B / 235 t | 0 | 0.0% |
| `task_user_msg_review_build` | 895 B / 235 t | 895 B / 235 t | 0 | 0.0% |
| `task_user_msg_review_ship` | 1,928 B / 514 t | 1,928 B / 514 t | 0 | 0.0% |
| `stress_chat_skills_50` | 32,565 B / 8,058 t | 13,121 B / 3,349 t | -4,709 | -58.4% |
| `stress_plan_skills_50` | 63,037 B / 17,267 t | 30,155 B / 8,690 t | -8,577 | -49.7% |
| `stress_chat_skills_150` | 81,165 B / 19,558 t | 14,371 B / 3,749 t | -15,809 | -80.8% |
| `stress_plan_skills_150` | 93,662 B / 24,909 t | 31,405 B / 9,090 t | -15,819 | -63.5% |
| `stress_chat_skills_300` | 5,003 B / 1,370 t *(丢光)* | 16,321 B / 4,349 t *(全量保留)* | +2,979 | +217.4% |
| `stress_plan_skills_300` | 39,541 B / 11,854 t | 33,355 B / 9,690 t | -2,164 | -18.3% |

### 14.2 工具定义集合对照（Desc / Schema 拆分）

| 场景 | 工具数 | 总 Token（前 → 后） | 比例 | Desc（前 → 后） | Schema（前 → 后） |
|---|---:|---:|---:|---:|---:|
| `tools_chat_none` | 10 | 4,974 → 2,595 | -47.8% | 4,117 → 1,738 | 912 → 912 |
| `tools_task_formal_none` | 14 | 6,254 → 3,145 | -49.7% | 5,231 → 2,122 | 1,103 → 1,103 |
| `tools_oneshot_owner_none` | 7 | 3,775 → 1,839 | -51.3% | 3,213 → 1,277 | 598 → 598 |
| `tools_oneshot_scheduled_none` | 3 | 1,823 → 934 | -48.8% | 1,532 → 643 | 307 → 307 |
| `tools_chat_dual_basic` | 51 | 13,075 → 9,238 | -29.3% | 7,667 → 4,461 | 5,686 → 5,055 |
| `tools_task_formal_dual_basic` | 55 | 14,355 → 9,788 | -31.8% | 8,781 → 4,845 | 5,877 → 5,246 |
| `tools_oneshot_owner_dual_basic` | 48 | 11,876 → 8,482 | -28.6% | 6,763 → 4,000 | 5,372 → 4,741 |
| `tools_oneshot_scheduled_dual_basic` | 44 | 9,924 → 7,577 | -23.6% | 5,082 → 3,366 | 5,081 → 4,450 |
| `tools_chat_dual_adv` | 56 | 15,439 → 10,684 | -30.8% | 8,372 → 4,798 | 7,371 → 6,190 |
| `tools_task_formal_dual_adv` | 60 | 16,719 → 11,234 | -32.8% | 9,486 → 5,182 | 7,562 → 6,381 |
| `tools_oneshot_owner_dual_adv` | 53 | 14,240 → 9,928 | -30.3% | 7,468 → 4,337 | 7,057 → 5,876 |
| `tools_oneshot_scheduled_dual_adv` | 49 | 12,288 → 9,023 | -26.6% | 5,787 → 3,703 | 6,766 → 5,585 |

### 14.3 首轮总输入合成参考 & 未测量指标

- **Task Review 双桥接+高级（首轮正文 + 工具定义）**：基线 15,140 + 16,719 = **31,859 Token** → 优化后 9,871 + 11,234 = **21,105 Token**（**-10,754 Token / -33.8%**）。
- **Chat 网页端单仓（首轮正文 + 工具定义）**：基线 2,308 + 4,974 = **7,282 Token** → 优化后 2,212 + 2,595 = **4,807 Token**（**-2,475 Token / -34.0%**）。
- **未测量指标**（需真实模型与线上任务）：真实模型下的主提示词+动态消息+工具调用返回内容总累计输入、实际 Cache Read/Write 命中 Token、实际计费 Token、工具调用次数、TTFT、任务总耗时、`load_tool_group` 运行时单次激活开销的真实分布。

*(说明：`chat_web_*` 首轮正文只降约 4% 而未盲目冲到 30%～50%，是因为按 §18「不牺牲质量强行达标」原则保留了安全边界、仓角色与关键工具行为锚点；完整首轮总输入因工具定义压缩已达 **-34.0%**。)*

---

## 15. AI 实际执行质量评估

- **正面保障**：全部关键行为锚点经原有契约测试严格守住（`owner-note`、`expect-group-reply`、`wait-tool`、`schedule-tool`、`advance-next-tool`、`advance-chain-wiring`、`ack-external-effect-note`、`preview-tool-wiring`、`browser-tools-r1`、`browser-e2-*`、`cursor-subagent-background*`、`action-dev-prompt-git`、`protocol-signals`、`playbook-conditionals`、`prompt-tool-names`），没有因为精简而牺牲防呆规则或授权红线。
- **尚未验证的真实模型行为**：见 §19。

---

## 16. 所有测试及检查结果

- **静态类型检查**：`pnpm typecheck`（`tsc --noEmit`）→ **EXIT 0（0 errors）**（第 5 轮审查前完成；第 6 轮仅改动测试文件 `tests/chat-inject-session-rebuilt.test.ts` 的 2 行 mock 复位与断言，并通过 `eslint` + `vitest`）。
- **ESLint**：`pnpm lint` → **EXIT 0（0 errors，9 warnings 全在未改动文件中；本次全部改动文件 0 errors / 0 warnings）**；另 `pnpm exec eslint tests/chat-inject-session-rebuilt.test.ts` → **EXIT 0（0 errors / 0 warnings）**。
- **专项回归与受影响测试**：
  - 前批 44 个受影响/核心测试文件：36/44 直接通过，剩余 8 个修复后全部复跑通过（含 15 个文件 **557/557 passed**）。
  - R2/R3/R4/R5 修复后复跑：12 个文件（除 1 处测试 fixture 改为 45 篇真实触发裁剪后 **24/24 passed**）、8 个文件 **170/170 passed**、7 个文件 **106/106 passed**、`tests/chat-inject-session-rebuilt.test.ts` **11/11 passed**。
  - 基准测试 `tests/prompt-context-bench.test.ts`（`tiktoken:o200k_base`）：**1/1 passed**。
- **全量 Vitest 中 4 个无关预存失败（未修改其源码，仅如实记录）**：
  - `tests/browser-app-origin.test.ts`（1 项）
  - `tests/browser-local-html-server.test.ts`（1 项）
  - `tests/browser-picker.test.ts`（6 项）
  - `tests/icon-button-aria-label-contract.test.ts`（1 项）
  - *(注：以上 4 个文件的对应源码均不在 `git status` 修改列表中，本次未触碰；建议后续单独建单排查。)*
- **6 轮独立 `Gemini Helium (XHigh)` 反向审查记录**：
  - R1：`ISSUES_FOUND (P0=0, P1=7, P2=7, P3=4)` → 全部修复
  - R2：`ISSUES_FOUND (P0=0, P1=1, P2=2, P3=3)` → 全部修复
  - R3：`ISSUES_FOUND (P0=0, P1=0, P2=3, P3=1)` → 全部修复
  - R4：`ISSUES_FOUND (P0=0, P1=1, P2=0, P3=1)` → 全部修复
  - R5：`ISSUES_FOUND (P0=0, P1=0, P2=0, P3=1)` → 全部修复
  - R6：**`VERDICT: CLEAN（0 个问题）`**

---

## 17. 没有实施的优化及其原因

1. **未删减浏览器工具 JSON Schema 的核心枚举/参数**：`browser_*` 的 `parameters` 仍占约 5.2k Token，但删除参数会直接破坏工具可用性与类型安全；`browser-tools-r1.test.ts` 与 `non-owner-all-tools-denied.test.ts` 也锁定了 26 个 R1 工具名单与 `RECORD_EXPORT_FORMATS` 含 `"gif"`。
2. **未在 Cursor 后端实现同轮延迟展开工具**：`@cursor/sdk` 1.0.37 不支持模型调用工具后在同一轮次内动态扩展工具 schema，仅能通过 `SendOptions.local.customTools` 做跨轮能力热刷新。
3. **未强行将 `chat_web_single_repo` 正文压至 -30%**：Chat 基础提示词仅 2,212 Token，继续削减需牺牲仓角色、安全边界或回合规则，得不偿失。
4. **未改动 `MAX_TOOL_KEYS = 24`**：`tests/run-perf-record.test.ts:98` 明确将其钉在 24 以保 `< 4KB` 记录预算。
5. **未把 `networkBodyRead: false` 写入 `BROWSER_SETTINGS_FAIL_CLOSED`**：`tests/browser-bridge-settings.test.ts` 锁定 5 项迁移开关一致性不变量（`tools.ts:1172` 导出 HAR 处仍有显式运行时检查）。
6. **保留 `buildSessionContextDigest` / `diffContextDocs` 导出工具函数**：作为后续演进上下文差量同步的基础设施（已在回归测试中覆盖），当前未在全部热路径强制替换既有逻辑。

---

## 18. 仍然存在的风险和限制

- **4 个预存无关测试失败**（见 §16），未在本重构中修复。
- **`networkBodyRead` 冷启动读盘失败回退**：受 `BROWSER_SETTINGS_FAIL_CLOSED` 5 项一致性测试约束，该开关未放入 fail-closed 常量表；若需改变，应同步更新迁移清单与 `tests/browser-bridge-settings.test.ts`。
- **历史已落盘的飞书群属主事件**：因旧事件不含 `isOwner: true`，重构后仍按 fail-closed 视作非属主（安全方向保守，不会提权，但历史属主群发言会包裹 `<historical_external_data>`）。
- **pi 延迟加载首轮多一次工具往返**：若首条消息未命中 `detectPreActivatedGroups` 关键词且模型确实要操作浏览器/桌面，需多一次 `load_tool_group` 调用。

---

## 19. 未经过真实模型验证的行为

以下行为**尚未**使用真实 LLM 进行端到端实测，需后续在测试环境（非正式包、非正式数据）人工抽检：

1. 真实模型（Cursor / pi / Antigravity）在精简后的 `prompts/*.md` 与工具描述下，对复杂多仓 `ship`、`ship-update`、AI 解冲突按需 `read action-ship-conflict.md` 的遵循度。
2. pi 模型在未命中预激活关键词时，是否能稳定根据 1 行提示先调用 `load_tool_group` 再调用 `browser_*` / `desktop_*`。
3. 实际多轮任务中的 Prompt Cache 命中率、总计费 Token、工具调用次数变化及 TTFT / 总耗时。
4. `keepAlive` 开启与关闭切换、以及 `awaiting_ack` / `steerPlan` 交错场景下真实模型的收尾表现。
5. 超过 100 KiB `contextDocs` 场景下，模型看到 `truncated:<sig>` 占位索引后按需回读文档的准确度。
6. 真实 Windows 环境（PowerShell 5.1 / Git Bash）下的提示词渲染、GitLab `$env:` 引用与提测脚本路径表现。

---

## 20. 后续维护方式及新增提示词、工具时的规范

1. **新增安全边界或可信主机逻辑**：一律收口到 [context-blocks.ts](file:///Users/chenlujiang/Documents/my/Flowship/src/lib/server/prompts/context-blocks.ts)，禁止在 `task-prompts.ts` / `chat-runner.ts` / `task-runner.ts` 各自手写第二份回退文案。
2. **新增或修改 `contextDocs` 签名比对点**：一律调用 `matchesDeliveredContextDocsSig` 与 `formatDeliveredContextDocsSig`，禁止对 `deliveredContextDocsSig` 做裸 `===`。
3. **新增或压缩工具描述**：
   - 先运行现有行为锚点测试；遵守“删教程不删契约”原则（参数语义、禁令、失败自修复、去重口径必须保留）。
   - `browser_*` 新增工具需注意 `browser-tools-r1.test.ts` 的 `≤ 2` 句约束与 `dynamic-tool-loading.ts` 的分组归属（`browser` / `browser_advanced` / `desktop`）。
4. **修改 `prompts/*.md` 或条件块**：同步验证 `tests/playbook-conditionals.test.ts`、`tests/protocol-signals.test.ts`、`tests/prompt-tool-names.test.ts` 与 `tests/advance-chain-wiring.test.ts`。
5. **每次较大改动后重跑基准**：
   ```bash
   PROMPT_BENCH_REQUIRE_TIKTOKEN=1 PROMPT_BENCH_OUT=/tmp/prompt-bench.json \
     pnpm vitest run tests/prompt-context-bench.test.ts
   ```
6. **避免把状态在 `send` 成功前提交**：凡是影响下一轮去重、恢复或重建判断的字段，均须等待 `send` 成功返回且实例仍 current 后再写入内存或磁盘。

---

## 21. 必要的兼容和回退说明

- **向后兼容**：
  - `buildSuperPromptWithBudget`、`buildInitialPrompt`、`buildCustomTools`、`buildSdkCustomTools` 均保持既有必填参数签名不变（扩展字段均通过末尾可选对象 `extraOpts` 注入）。
  - 旧任务 `meta.json` 若缺少 `deliveredContextDocsSig`：无签文档（`currentDocsSig === "[]"`）照常 `resume`；有签文档则跳过旧 resume 重建一次并补写签名。
  - 旧版 `user_reply.meta` 仍兼容 `senderName` / `feishuUserName` / `isBot` / `groupNonOwner` 与 `{ path, name }` 附件对象键。
  - `prompts/action-ship-conflict.md` 与 `scripts/ship-repo-push.sh` 均已随 `scripts/lib/assemble-server.mjs` 的目录拷贝逻辑纳入打包产物。
- **回退方式**：本次所有改动均为**未提交的工作区变更**（未执行 Git commit、未打包、未发版）。如需整批回退或按模块回退，可直接基于 `git diff` / `git checkout -- <path>` 恢复到基线 `20a208e9 (tag: v1.11.2)`，并移除 5 个新增文件；如需局部回退动态工具加载，可在 `custom-agent-backend.ts` 中旁路 `preparePiDynamicTools`；如需局部关闭 `truncated:<sig>`，仅需在 `context-docs-signature.ts` 调整 `formatDeliveredContextDocsSig`。
