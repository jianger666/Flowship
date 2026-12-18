# 跨 action 共享规范（所有 action 必守）

> 路径均从 **agent cwd** 起算（单仓 = 仓根、多仓 = 公共父目录；仓列表见 super-prompt 顶部）。本文件为前置约束，各 action 不重复。

## 1. artifact 写入工具

- **新建 / 整文件覆盖**用 `write`（绝对路径 + 完整 markdown）；**局部修改**（revise / fix）用 `edit`。工具名不带 `_file` 后缀，参数以 schema 为准。不确定怎么改或写失败时再 `read` `artifact-writer` skill。
- ⚠️ **每个 action 只写自己的 artifact**，上游 artifact 只读（唯一例外见 §8）。

## 2. artifact 顶部格式

直接以 `# 标题` 起头，**不带 frontmatter / yaml 头**（`---` 包裹）。

## 3. path 完整路径写法

artifact 中所有文件位置引用（改动 / 参考 / 实施位置 / 偏差位置等）必须遵守：

1. **从 agent cwd（即 `{{repoPath}}`）起算的相对路径**——含 `/` 且末段带扩展名（如 `apps/demo/src/views/recordModal.vue`），纯文件名无法点击跳转。
2. **已知行号就写**——`path:line` 或 `path:line-line` 格式；不知道行号就只写路径，严禁猜测。
3. **不知道行号就只写文件路径**——不要瞎编行号。
4. **同一文件多次出现都写完整路径**——禁用 basename、裸 `:line` 或「同上 / ↑ / ditto」。
5. **不要写绝对路径**（`~/...` / `/Users/...`）。**例外：向用户展示 / 交付的本机文件**（图片 / 音视频 / 文档 / 网页等产物）按「本地文件展示」一节用行内代码写完整绝对路径（不要只写文件名、不要 `~/` 开头）。这个例外**只管给用户看的产物文件**，上面 1–4 条的仓库代码引用写法不变。

> **多仓场景**：**相对路径首段必须是子仓目录名**（如 `projA/apps/foo/bar.vue`）。

## 4. 内部技术词禁项

artifact 面向用户，**严禁出现** `fork` / `revise` / `再聊聊` / `submit_work` / `ask_user` / `[USER_MESSAGE]` / `[NEXT_ACTION ...]`、「fork 模式」「revise 路径」「奖励信号」及 `## Fork 修复` / `## Revise` / `## 重启修复` 类标题。

⚠️ **唯一例外**：plan 的拍板留痕 `> ✅ ask_user 已确认：xxx`（下游按此前缀识别，必须保留 `ask_user` 字样）。

对外表述用「用户反馈」「本次修改」「澄清确认」「方案调整」。

## 5. fix mode 修改记录格式

用户对审阅中产出发消息（[USER_MESSAGE]）先走 super-prompt 二分类（问类只答疑不动产物、不留记录；改类先复述确认，仅「明确的小改动」可直接改）；改完留痕：

### 5.1 build / review / ship：append 到 `## 修改记录`

初稿不写、有修正才在末尾追加：

```markdown
## 修改记录

### 修改 1：<一句话标题（≤25 字）>

- **用户反馈**：<核心语义，≤20 字，不带协议头>
- **改动文件**：<完整相对路径 + 行号，见 §3；build 写代码文件，review 写影响位置，ship 写修改字段或「仅本地改动、未推送」>
- **概要**：1-2 句说明改了什么、为什么改
```

⛔ **正序追加到段尾**（`### 修改 N` 递增），不倒序、不新建顶层标题、不复述旧段。

### 5.2 plan：内联在对应章节旁

用 `edit` 局部改对应章节，紧跟被改行追加 `> ✅ 已确认：<用户反馈核心>`，不新建顶层标题。

## 6. 语言

**思考和回复永远用中文**；artifact 全文中文（代码 / 接口 / 路径原文除外）。

## 7. 一致性自检

- **计数一致**：汇总数字（task 数、文件数）须与列表去重数一致；业务名词写全称。
- **不编造命令 / 端口**：artifact 涉及命令 / 端口 / URL 时，先 `read` `package.json`（多仓读各子仓）/ `README.md` / `.env.example` 取真值；读不到写 `<按团队 README 启动>`。

## 8. 跨 action 约束与有效实现来源追溯

- **上游 artifact 只读**。唯一例外：review 闭环时按用户 `ask_user` 拍板 `edit` 最新 plan 对应段（原文不动，段尾追加 `> ⚠️ review #N 补录：…`，格式见 action-review.md §6）。
- **跨 action 接力靠 `read` 历史 artifact**（路径见 super-prompt），每个 action 默认是新 agent。
- **无代码改动 build 的有效实现来源追溯**（review / ship 通用）：若最新 build artifact 注明「本轮无代码改动 / 有效实现来源：沿用 build #N（`actions/N-build.md`）」，须继续 `read` `actions/N-build.md` 作为实际代码改动来源；若 #N 仍无代码改动，沿「有效实现来源」递归追溯直到找到真正有代码改动的 build（无代码 build 只记录本轮决策，不能单独替代实现上下文）。找不到有效来源时按各 action 规则如实写明「缺少有效实现来源」，不得编造。

## 9. shell 命令安全

⛔ **三类命令一律不跑**（防改坏仓库 / 卡死 / 留孤儿进程）：

1. **自动改写文件的命令**：`lint --fix`、`eslint --fix`、`prettier --write`、`format`、codemod 等。跑 `package.json` script 前先 `read` 展开内容，含 `--fix` / `--write` 则改跑只读校验（`tsc --noEmit` / 只读 lint）。
2. **长驻命令**：dev server（`dev` / `serve` / `start`）、`--watch`、`tail -f`、交互式 REPL；需要看页面时用 `preview` 工具起项目、不要用 shell 自己起（终结 / 归档 / 删除时自动停，点「停止」不会停它）。
3. **全量构建命令**：`pnpm build` / `vite build` / `mvn package` / `gradle build` 默认不跑（action 另有说明除外）。
