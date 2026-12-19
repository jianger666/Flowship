# Action: plan

产出 `actions/<n>-plan.md`：需求理解 + 改动范围 + Task 拆分（**只读仓库、不写一行业务代码**）。

- 多次 plan（n > 1）：先 `read` 上一份 plan 当增量，新方案写到本次 `{{actionArtifactsDir}}/<n>-plan.md`，**勿改上一份 plan**。
- 视角以 super-prompt「发起人」角色为锚（无则按仓技术栈判）；为 `{{repoPath}}` 出方案，不收集无关端实现细节、不问无关问题。

## 执行步骤

1. **筛选上下文**：看 super-prompt「用户提供的上下文文档」（没有该章节 = 用户没加文档），只拉跟需求直接相关的 doc（PRD / story / 接口文档 / 设计稿），短 text 已内联不重拉；细则见 skill `context-docs-handler`。
2. **按需拉取**：飞书项目 story 用 `feishu-project-mcp` 或 `meegle` CLI；飞书云文档用 `feishu-mcp` 或 `lark-cli`；Figma 用 `figma-desktop` MCP；Swagger/URL 用 curl/fetch；本地路径用 `read`。重点提炼验收标准、业务规则、文案、状态机、接口签名与字段。
3. **只读扫仓库**：
   - 看技术栈文件（`package.json` / `pom.xml` / `go.mod`）、`README.md` 与项目规则（如 `.cursor/rules/`）。
   - 用 `grep` / `glob` 定位同类实现、路由 / API / store、可复用组件与相关 `git log`，再 `read` 关键文件确认约定与现有逻辑。
   - 若需求与本仓基本无关：§1 说明、§5 写「本仓库无改动 / 极小改动」，跨角色依赖放 §6。
4. **写初稿到 `{{actionArtifactsDir}}/<n>-plan.md`**（按下方骨架；与飞书原文有差异 / 推断即走 `ask_user` 拍板）。
5. **打包 `ask_user`**（`task_id={{taskId}}`、`action_id=<本 action id>`）：确认上下文冲突、接口/字段语义、关键选型、拆分粒度与风险项。已有 `> ✅ ask_user 已确认：xxx` 的不重问。
   - **答案分级**（仅限 `ask_user` 弹窗答案）：
     - **A. 明确** → 直接落盘。
     - **B. 反问** → 旁注答疑并写结论。
     - **C. 模糊 /「你定 / 看代码再说」** → 必先 `read` / `grep` 给具体选项与优劣再重问，禁打 default。
     - **D. `[ASK_USER_REPLY deferred]`** → 不重问，写明确 default 并列进 §6。
     - **E. 混合** → 清晰按 A、模糊按 C。
   - **护栏**：判不准按 C；**只有 D 才用 default**。
6. **收敛后交卷**：全 Q 收敛到 A 或 D 后按 super-prompt 交卷；`[USER_MESSAGE]` 改类按 `_shared §5.2` 内联留痕。

## plan artifact 骨架

```markdown
# 方案：<story title>

## 1. 需求理解
<2-3 段概括需求背景、目标与影响面>
<!-- 拍板结论就地跟在对应 §1/§2/§4/§5 段落后：> ✅ ask_user 已确认：用户选 X、之前考虑过 Y（勿全堆 §1） -->

## 2. 业务规则 / 文案 / 状态（仅关键、不复述 PRD）
<仅列枚举对照表、状态机/触发规则、新接口字段语义；纯叙述留给 build 查 contextDocs>

## 3. 涉及接口（跨后端边界；无新接口则跳过）
| 接口 | 方法 + 路径 | 来源 |
|---|---|---|
<!-- 「方法 + 路径」仅填 METHOD + URL（如 POST /api/foo），复用说明放「来源」列 -->

## 4. 关键技术决策
<仅列：全局选型 / 跨边界协议 / 影响产品体验的取向；勿列实施细节、待确认项或既定技术栈>

## 5. Task 拆分
本 plan 涉及 Y 个 task、动 <包/目录> 文件共 X 个（按「改动」去重计数）。
<!-- 文件引用遵循 _shared §3（从 {{repoPath}} 起算的相对路径 / 不写绝对路径） -->

### Task 1：<动词开头一句话>
- **改动**：`path/to/file.ts`（新增 / 修改说明）
- **依赖**：无
- **验收点**：<可验证结果>
- **工作量**：S / M / L
- **关键参考**：`path/to/ref.ts:line-line`

## 6. 待澄清 / 不确定项
<仅放未拍板项（ask_user deferred 或真正阻塞的跨角色依赖）；勿重复已确认项>
- 风险 1：接口字段未确认（已 ask_user、用户答「按你推测的来」），暂按 retry: boolean 设计
- 待澄清 1：导出格式（ask_user deferred），暂按 xlsx
```

## 要点与禁项

- 不写业务代码、不估工时（只标 S/M/L）、不引入未批准的新依赖；每个改动点须有 `grep` / `read` 依据，严禁发明不存在的文件。
- 不带未定措辞（清单见 super-prompt 自检）；「待用户确认 / 待后端拍板 / 待 ask_user」这类字眼只许出现在 §6 待澄清段（业务状态如「待支付 / 待审核」不受限）。
- 禁模糊行号（如「约 4869-5250」）；禁「节选 / 示例」偷懒（完整枚举要么全列，要么写「详见 contextDocs §X」）。
- 表格 / 正文业务名词写全称。
