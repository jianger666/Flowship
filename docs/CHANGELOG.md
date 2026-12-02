# ai-flow CHANGELOG

本文件记录 ai-flow 所有 V0.x 版本的演进细节、按时间倒序（最新在最上面）。

## 这文件为什么存在

`docs/HANDOFF.md` 主要负责「最小接力上下文 + 当前架构快照 + 最近 1-2 个子版本」、不再吞下所有历史。每次新做完一个子版本后、改动细节追加到本文件顶部；超过 2 个子版本后由 HANDOFF.md「最近演进」段迁移过来（2026-11-30 起不再迁：HANDOFF 里最老的段直接删、原文在 git 历史里；本文件只按发版补录精简条目）。

## 写入规则

1. 新子版本完成后、**先在 HANDOFF.md「最近演进」段写一遍**（用户接力直接看 HANDOFF）
2. 等下一个 / 下下个子版本完成时、把 HANDOFF.md 里**最老的那段**迁移到本文件顶部（保持 HANDOFF.md「最近演进」始终只留 2 个子版本）——**2026-11-30 起改为直接从 HANDOFF.md 删掉、不再迁移**（那些修复记录太细，原文在 git 历史里）
3. 本文件**只追加、不修改既有内容**——历史是事实、不要改写
4. 本文件内子版本顺序：**时间倒序**（新在上）；同子版本内部正序（小步迭代有逻辑链、不反过来）

---

<!-- v1.9.8 ~ v1.9.50 于 2026-11-13 据 git log（各版本 tag 之间的提交）+ `src/lib/whats-new.ts` 补录；日期取该版本「更新说明」提交的日期；只写提交说明 / whats-new / 代码里能证实的内容 -->

### v1.9.50（2026-11-13）任务页记住分栏收起态

- **分栏收起态记忆**：新增 `lib/task-split-memory`，每个任务上次被收起的是产物栏还是事件流栏记在 localStorage（`flowship.task-split-collapsed`），切走再回来保持收起；两栏都展开是默认值，上限 100 条，坏 JSON / 存储不可用当没记过。对话页暂时没有。
- **只在用户动作里写**：分栏按钮 / 浏览器放大及还原 / 拖分隔条 / 用户动作造成的展开才写；窗口太窄时库自己折叠、切任务复位都不写；恢复在 `useLayoutEffect` 里做，首帧前收起不闪。
- **例外**：事件流要收起但有待回答的提问时不收；记着「产物栏收起 + 浏览器标签」时只放回标签、不替用户展开。
- 附：真库 e2e 脚本 `r17-task-split-restore` 与 harness、`docs/BROWSER-AUTOMATION.md` 说明。

### v1.9.49（2026-11-12）浏览器闪退防护 / 头部紧凑与预览胶囊 / 会话页统计与清理缓存 / 去掉已合入·放弃

- **内置浏览器闪退防护**：对带请求体且不能确认同源的请求，`block` / `fail` / `mock` 不再发 Fetch 终结命令（Chromium 释放后使用会让整个应用闪退），改为就地拒绝。
- **任务页**：浏览器可见时头部收成一行、点「任务详情」展开；左栏记住每个任务停在「浏览器」标签；预览按钮改状态胶囊，启动时清理上次遗留的预览进程（指纹 + 工作区校验、硬期限、总时限）。
- **会话管理页**：磁盘统计改后台量（超时 / 失败明确提示、可重新统计）；新增「清理缓存」（放掉已归档会话缓存 + 删无引用对话文件，保留没记录提供方的老任务）。
- **去掉「已合入 / 放弃」按钮与 `/finalize` 路由**，终结统一走归档，归档时释放会话缓存。
- 发版链：门禁（Linux 单测）与 build-release（`pnpm build` 路由类型校验）各红过一次，补了两个修复提交（`fd70aa0e` / `0945c367`），tag 最终落在 `0945c367`。

### v1.9.48（2026-11-11）浏览器麦克风摄像头 / 密码框可填 / 没推进任务也能建定时 / 网址转链接 / 模拟适配

- **内置浏览器**：麦克风 / 摄像头走询问授权、扬声器选择放行；设备模拟视图适配（缩小适应 / 居中收窄、模拟条独占一行）；本地 HTML 的 `file://` 引用翻译；密码 / 验证码框写入侧不再拒绝。
- **没推进过的任务也能建定时**：属主「一次性 agent」挂上 `schedule` / `wait`（受限答疑与非属主不变）。
- **网址代码块转可点链接**：内容恰好是单个 http(s) 网址的围栏 / 行内代码渲染成链接，流式不闪（`src/lib/remark-url-code-link.ts`）。
- 其它：Cursor 路径 `explore` 子代理白名单加 `webSearch` / `webFetch`；群里 `expect_group_reply` 命中后在群里 @ 最初提问的人回结论；任务页头部分栏按钮合一。
- 发版链：门禁红过一次（计时断言在 Linux 共享 runner 上抖动），补两个只改测试的提交（`55d6e02b` / `d356a756`）。

### v1.9.47（2026-11-10）浏览器闪退热修 / 浏览器放大 / 事件流栏折叠 / 侧栏可拖拽

- **修内置浏览器闪退**：`Target.setAutoAttach` 加 filter 只自动附加 iframe，不再对 worker / service worker 会话 `detachFromTarget`（页面带 Web Worker，如 baidu.com，会让主进程 SIGSEGV）；补 `tab.mjs` 单测与真 Electron 回归 `r8-worker-no-detach`。
- **聊天页浏览器栏**：可拖到更宽（记住 25–90%）、放大盖住对话 / 还原。
- **任务页事件流栏可折叠**（头部「事件流栏」按钮）；浏览器标签「放大」= 折叠事件流，关闭 / 切回产物自动还原。
- **全局侧栏可拖拽调宽**（200–480，过窄收起，双击复位，键盘 ← → Home End Enter）；浏览器放大 / 事件流折叠遮住答题卡时，新提问出现自动还原被遮住的栏。

### v1.9.46（2026-11-10）内置浏览器 / 链接与本地 HTML 默认内置打开 / 图片复制 / 本机文件写绝对路径 / 任务分支核对

- **内置浏览器（AI 与用户共用）**：AI 可打开 / 点击 / 输入 / 截图 / 读内容 / 多标签 / 网络与性能 / 调试；用户可操作并「交还给 AI」；task 页产物栏与 chat 右侧分栏；共用持久登录态；设置页「内置浏览器」开关组与清除登录数据。
- **链接默认内置打开**：http(s) 链接与本地 `.html` 默认在内置浏览器打开（设置可改回系统浏览器）；授权 / 登录类链接走系统浏览器，本机 / 局域网开发页走内置；本地 HTML 经 token 域名静态服务（过宽目录 / 敏感名拦截、连接数与超时上限）。
- **图片预览加「复制图片」**（按钮 + 右键，位图 / SVG）；提示词要求向用户展示 / 交付的本机文件一律写完整绝对路径。
- **任务发消息前核对分支**：隔离 / 测试任务硬切回，原仓直跑附漂移提醒；修 chat「1 条排队中」点开却是「队列已空」的幽灵占位。

### v1.9.45（2026-11-06）群回复流式 / 回复引用 / 文件预览升级与轻量编辑 / AI 按原话自动推进

- **飞书回复 / 引用**：回复或引用某条消息再 @ 机器人，被引用的那条交给 agent（群聊 + 私聊）。
- **群回复流式**：改成流式卡片，撤掉回复协议（NO_REPLY 首行哨兵 + 真人自动 @ 提问人），任务级流式开关 + 全局「流式回复」开关；去掉「群问答」标签页；卡片宽度自适应；去掉群旁路速率闸与私聊卡片流熔断（改封顶间隔重试）。
- **文件预览整体升级** + 文本轻量编辑（范围白名单、原子写、mtime 冲突检测）。
- **`advance_next`**：AI 按用户原话登记自动推进（原话落地凭据、连续 ≤3 步、一次性 + 快照比对；定时备忘不算授权）；提测 / 联调交卷后再改东西不再默认「改完又提测」。
- 其它：播放器续播提示手动拖动即收；Windows「在文件管理器中显示」改用 verbatim 参数。

### v1.9.44（2026-11-04）群里非宿主消息并入同一个会话 / 受理群内其他机器人 / 群问答进事件流

- **非宿主消息并入同一会话**：需求群里非任务所有者 @ 机器人，有活会话时并入属主同一个任务会话、逐条各跑一轮；同时来的进待送达队列（`group_other`，上限 5 条、每人 2 条）；没有活会话仍走只读答疑旁路，不唤醒 / 新起全权限 agent。
- **「限制群里非宿主成员（只答疑、不改代码）」**（设置 → 连接 → 飞书集成，默认开）：Flowship 系统工具服务端硬拒（只放行 `wait`）；pi 后端该轮收窄到 read / grep / glob；Cursor 后端没有硬闸、只靠提示词；关 = 与属主同权。
- **受理群内其他机器人的 @**（设置项，默认开）：机器人消息始终按只答疑处理、不自动 @ 对方、系统回执静默。
- **群问答**：做完的旁路答疑轮次以内联卡出现在事件流里，不必切「群问答」标签页。

### v1.9.43（2026-11-04）任务排队可编辑 / 立即发送 / 日常任务可用需求群 / 播放控制居中

- **任务排队对齐对话**：与对话模式共用一份排队面板，排队消息可行内编辑、可「立即发送」插队（先打断当前一轮），去掉入队成功 toast；立即发送窗口内其余排队条进暂存区（held），服务端对暂存条兜底拒绝。
- **日常任务可用需求群**：没有飞书链接的日常任务也能绑定 / 自动创建 / 分享到需求群（群名用任务标题、只拉本人，群关联只存任务本地）；「分享到需求群」只对 task 形态放开，chat 形态不变；提测 @ 测试人员仍需工作项。
- 播放器第一排改三栏对称：播放控制真居中，倍速在左、音量在右。

### v1.9.42（2026-11-03）播放窗窄窗口 / 全屏自动收控件 / 时间段播到终点暂停 / AI 知道怎么展示音视频

- **播放器第二轮**：窄窗口不再把控制区挤出窗外（时间挪到进度条两端、音量滑块容器查询）；全屏下鼠标静止 3 秒自动收起控件，动鼠标或按键唤回。
- **去掉** A-B 区间循环、大窗（theater）、进度条缓冲段；`#t=起,止` 改为从起点播到终点就暂停（不再循环）。
- **提示词内置本地音视频展示**：新增 `media-display-prompt`（单一来源），注入 chat 起手 prompt 与任务 super prompt。

### v1.9.41（2026-11-03）音视频播放器 / 图片复制

- **音视频播放器**：事件流里点音视频路径或消息末尾的媒体卡片，在全局悬浮播放窗里播放（一个常驻 `<video>`）；倍速 / 逐帧 / A-B 循环 / 音频波形 / 悬停缩略图 / 字幕 sidecar（srt→vtt）/ 画中画 / 全屏 / 对比组 / 系统媒体键 / 记住位置与窗口 / 文件被重新生成时提示重载。
- 引用写法用 W3C Media Fragments（`path#t=12.4,15`）；服务端 `/api/local-media` 支持 Range / ETag / 304 / If-Range，路径守卫（绝对路径、非 UNC、扩展名白名单，realpath 前后各查一次）；CSP 增加 `media-src 'self'`（Report-Only）。
- 图片灯箱大图右键「复制图片」（canvas 重编码 PNG 写剪贴板）。

### v1.9.40（2026-11-02）更安全 / 外链默认不加载 / 群答疑默认开 / 聊天任务更稳 / Windows

- **安全**：工具输出全文落盘与读取时脱敏并迁移旧文件；MCP（含 `~/.cursor/mcp.json`）凭据纳入事件与回群脱敏；markdown 远程图片点击才加载、mermaid 源码预扫拦外联；`open-path` 可执行扩展名补齐；附件路径拦 UNC；pi `delete` 限定 workspace。
- **需求群答疑**：非属主真人 @ 机器人默认走受限只读答疑（无按群开关），机器人发件人仍拒；只读工具白名单，起 agent 前重读任务并核对换绑。
- **Windows**：server 优雅停止（stdin EOF + `taskkill` 自杀整树兜底）、git `core.longpaths`、rename 重试加长。
- **稳定性**：聊天收尾窗口排队、shell 输出实时快照、boot recovery 按 id 重试、MCP 建连超时、MCP OAuth 换地址作废旧记录、保存可取消、⌘ 快捷键与 ⌘B 统一处理等；工程：`release.yml` tag 过滤与 guard job，测试私有 tmp 根与 HOME 隔离。

### v1.9.39（2026-10-31）团队库更安全 / 密钥检查更全面 / 「打开」文件更稳妥 / 子代理更干净 / 预览和导入

- **团队库**：「仅创建人可覆盖」不再能被仅大小写不同的名字绕过；上传前密钥扫描认得 UTF-16 / 夹 NUL 的文本，并补上注释行、全角冒号、`curl -u` / `--password=` / `Authorization: Basic` / `_authToken` 等写法。
- **「打开」文件**：macOS / Linux 先读盘，带可执行位的文件和指向可执行程序的软链降级为在文件管理器中显示。
- **子代理**：同一个 tool call 返回多条结果时事件流只出一张卡；同一会话运行期间同一次子代理调用被重复派发时不再起第二个。
- **预览 / 导入**：预览输出带 ANSI 转义时照样探到访问地址；从 Cursor 导入技能时展开软链并设体量上限（20 万条 / 2 GiB，超限整个技能导入失败）；wk 门禁在 Windows 上默认的 python 命令名。（提交说明：R14 第二轮，批次 S1 / S2 / B7-2 / B7-3，25 个文件）

### v1.9.38（2026-10-30）长时间开着更稳 / 聊天和任务更顺 / 改动面板 / 飞书 / 团队库

- **R14 全面修改**一次合入（批次 B1–B7-1、X3、X3b、X5，341 个文件、+67105 / −1510）：稳定性（chat 会话跑完及时回收等）、磁盘（对话页 / 任务页低磁盘红条、下载更新前先查剩余空间）、重试去重、飞书、团队库、弹窗（超高滚动、底部按钮吸底）。
- 提交说明标注：壳层（`electron-app/`）崩溃自动重启 / 磁盘告警 / DMG 下载校验只过单测、未真机验证。
- 发版链：首次推 tag 后 verify 在 Linux 上红了两次（计时 helper 的真实时钟用例、`ownership-r29-chatside` ⑥ 的时序假设），都只改测试（`cca7be6a` / `4d2bdb58`）；verify 红时不 build、不建 draft release。

### v1.9.37（2026-10-23）聊天「改动」挪到标题栏 / 提问时间线更显眼

- **聊天的「改动」入口**从输入框上方工具行挪到标题栏右上角（`TaskChangesPanel` 新增 `size` 属性，task 页不变）。
- **提问时间线更显眼**：顶上加图标，刻度 2px→3px、非当前刻度加深（过 WCAG 1.4.11 非文本对比度）；chat 形态把手贴居中内容列左缘外侧，悬停面板左侧放得下（≥292px）就向左开、不盖正文。
- 起因：用户看了 v1.9.36 实际效果后的反馈（提交说明）；whats-new 文案已经用户确认。

### v1.9.36（2026-10-23）聊天也有改动 / 改动面板升级 / 提问时间线 / 若干「怎么没了 / 怎么跳了」修复

- **改动面板高级化**（任务 / 聊天共用）：范围（整条分支 / 仅未提交 / 单个提交）、手动换对比基线、忽略空白、统一 / 分栏、词级高亮、展开上下文、文件树 / 筛选 / 已查看进度、变更块小地图、选区「引用到对话」；只读 git，不写对象库 / index / ref。
- **聊天模式也有「改动」**：对象 = 工作目录所在仓；`changes` / `changes/file` / `changes/commits` 三个只读路由同时服务 task 与 chat。
- **事件流左侧「提问时间线」**：`GET /api/tasks/[id]/outline` 增量扫 `events.jsonl`，点击跳转 / 往前加载。
- **全仓 Review 修复**：front matter 不再执行 `---js`、切回正在回复的对话只看到后半截、task 模式 Stop 先落盘、send-now 不丢其余排队条、切 effort 后「99+ 新内容」等。
- 发版链：首跑 Linux CI 红 2 条，随 tag 修掉；顺带修「忽略空白」时清单丢「只改了空白」文件（新版 git，`-w` 只给 `--numstat`）。

### v1.9.35（2026-10-22）出错提示按类 / 托盘 MR 收件箱轮询 / @ 与 / 菜单 / 产物栏折叠 / 待回答提示

- **第二～十二轮外部评审修复**：错误按类给中文标题与建议、`@` `/` 菜单触发规则与键盘滚动、产物栏可折叠、事件流最小宽度、待回答头部提示、自动重连预算、会话重建提示、UNC 路径拒收。
- **MR 收件箱**：托盘 / 最小化后每 10 分钟隔拍扫描（轮询器抽成 `mr-inbox-poller.ts`）。
- **发版链**：`release.yml` 新增 server 真启动冒烟（`scripts/smoke-boot-server.mjs`）；依赖 next 15.5.28、`@modelcontextprotocol/sdk` 1.31；首次 tag 的 Linux CI 红（`EnvironmentTeardownError`）只改测试修复。
- 提交说明标注：UI 部分未经浏览器 / Windows / 输入法 / 打包版实测。

### v1.9.34（2026-10-19）定时任务 / 后台运行中转圈 / 子代理任务条与抽屉 / 群机器人消息 markdown

- **定时任务 `schedule`**：AI 可给自己设「到点叫我」（N 分钟后 / 周期可限次数）；应用没开或睡眠时错过的不补发、标「已错过」；顶栏「定时任务」入口（`src/app/schedules/page.tsx`）+ 会话定时条，会话归档 / 删除时它的定时一起取消。
- **后台运行中转圈**：命令转后台、子代理后台干活时，事件流卡片与侧栏任务列表一直转圈，真正结束才算完成。
- 子代理任务条整条可点开详情；群机器人消息按 markdown 渲染；`schedule` 校验 `callerToken`（提交说明：含 review 修复）。

### v1.9.33（2026-10-17）子代理详情与后台条 / wait 工具 / 事件流更顺滑且落底 / diff 语法高亮 / 飞书发群失败可见

- **子代理详情**：事件流子代理卡与聊天框上方的条可点开，看任务书 + 子代理自己的工作过程（记录器落盘、轮询、历史回看）；聊天框上方「子代理在后台工作」提示条。
- **`wait` 工具**：显示等什么 / 已等多久，可「跳过等待」；提示词补 wait 段。
- **事件流**：折叠过渡、吐字定稿不重挂、点横幅不弹回；切换对话 / 任务一律落在最后一条（撤掉滚动位置记忆）；改动面板 diff 带语法高亮（超大 diff 退回红绿）。
- 飞书需求群发送失败统一在事件流里留可读说明；删除只读 shell 守卫整段（无调用方，v1.9.32 时顺延过一次；含 `sql-readonly-guard.ts` 的 TS 拷贝，旁路读守卫保留）。

### v1.9.32（2026-10-16）群机器人答疑 v2 / 群里排队 / 立即发送与后台子任务 / 编辑消息与依赖预装 / Windows 安装自愈

- **群协作 v2**：移除互 @ 熔断；task 模式运行中的属主输入 / 群消息 / 托办回执改入队、空闲后串行重放；答疑 roster / 回复协议（NO_REPLY / `@名字` 真 @ / `[[需属主确认]]`）/ 入向卡片净化；群答疑只发最终段。
- **chat**：steer 窗口与后台子代理（`resume` / `run_in_background`）、编辑消息重发（edit-rewind）；worktree 依赖预装（`worktree-deps`）。
- **安全与稳健性加固**：事件流 / 落盘密钥脱敏、git 令牌只放行可信 host、Office 预览 zip 防护与 HTML 净化、`pg-exec` 只读 SQL 守卫、team-library 密钥扫描与删除鉴权、CSP Report-Only + `/api/csp-report`、xlsx 换 SheetJS 0.20.3。
- **发版链 / 安装器**：新增 `ci.yml` 作 `release.yml` 的前置门禁，`update-manifest` 覆盖 Windows exe，壳端验签 / 重试收口；Windows 安装器旧安装自愈 + 安装前才确认 App 已退出；提示词「复述分流 + review 补录格式」。
- 提交说明标注：只有契约 / 文本测试，没有在真实 Windows 上跑过安装器；首跑 Linux CI 红 4 条，只改测试修掉。

### v1.9.31（2026-10-13）任务页「代码改动」预览

- **任务页顶栏「改动」按钮**：展示任务相对线上分支（merge-base）改了哪些文件、每个文件的 diff（新增 / 修改 / 删除 / 重命名；未跟踪文件合成 diff；二进制 / 超大 / 符号链接降级展示）。
- 运行中自动轮询刷新（面板打开 4s / 关闭 10s，页面不可见时暂停）；直接在原仓库里干活的任务也能看，显示当前分支的整体改动。
- 服务端 git 读层：`execFile`（不经 shell）、`GIT_OPTIONAL_LOCKS=0`、`--literal-pathspecs`、ref 名白名单；新增 `tests/task-changes.integration.test.ts`。

### v1.9.30（2026-10-13）事件流 v2 / 取消与翻页修复 / Windows 更新与安装加固

- **事件流 v2**：视觉重构（chat 与任务事件流长得一样）、出错那一轮高亮带重试、往回翻历史（earlier-events）、点停止后最多 30 秒强制收尾（`run-wait` 取消逃生口）；子代理（自定义 provider 与 Cursor 两条路径）可指定模型 / effort。
- **Windows 更新 / 安装**：修静默更新门禁死锁（`.silent-update-ok` 标记每次安装都写）；自动更新在 `%TEMP%` 所在盘剩余 <800MB 时安装前 Abort、旧版本原样保留；手动安装低空间先问一句；`installer.log` 与启动诊断；首启宽限标记按版本记。
- **Windows 启动 / 取证**：首次启动并行预读（`boot-prefetch`）、启动诊断时间线、环境探针（杀软清单探测按需跑）；NSIS 安装阶段计时 + 旧卸载器 TEMP 同盘提速（提交说明里的实测 `uninstSec` 30→16）。
- **全项目审查修复**：`ask-reply` / `advance` 热路径不再全量读 `events.jsonl`；vitest hermetic 环境（数据目录隔离到临时目录）；分支选择器置灰被其他工作树占用的分支。
- 提交说明标注：Windows 真机验证 0 次、NSIS 只验证到可编译。

### v1.9.29（2026-10-10）吐字流畅 / 思考实时展示 / 回车到开口的等待提示 / 回合收尾去重放

- **吐字更连贯**：SDK 的 `run_events` 落盘（整文件读 + 整文件重写）换成进程内 `MemoryRunEvents`，旧文件归档进 `.quarantine`（留 5 份）；提交说明里的真实 SDK A/B：吐字 4.8 → 29.8 条/秒。回滚开关 `FLOWSHIP_SDK_RUN_EVENTS=file`。
- **思考实时展示**：新增纯内存 SSE 帧 `thinking_delta`（不落盘，服务端 250ms 节流），前端合成一条 `meta.live` 的 thinking 事件并入工作过程组。
- **回车 → AI 开口的等待**：「发送中…」并入准备阶段，冷路径推真实阶段（「正在恢复对话…」→「正在发送…」）；回合收尾后到达的 thinking / assistant 当重放丢弃，3 秒仍未收尾时显示「回复已完成 正在保存会话…」。
- 提交说明标注：思考实时行 / 准备阶段行 / 收尾提示未做 UI 实机验收；重复回复的样本太小、不能据此说已解决。

### v1.9.28（2026-10-09）提速（fast store / 预热 / 流式限频高亮）/ GC 自愈 / SDK 1.0.37 / 删除 worker 子系统

- **大会话发消息 / 切回更快**：SDK checkpoints 换成带偏移索引的 `FastCheckpoints`（`fast-checkpoint-store.ts`，单写者）；提交说明里本机 `sendChatMessage` 慢阶段 54–90s → 6–8s。回滚开关 `FLOWSHIP_SDK_STORE=sdk`。
- **预热**：窗口聚焦 / 输入框聚焦时预热会话（`task-warmup`），MCP 探活改 stale-while-revalidate；流式代码块高亮限频（窗口到期整块补色）。
- **稳定性**：GC 前对 `run_events.ndjson` 自愈（坏记录进 `.quarantine`）；同一 MCP server 并发 token 续期合并为一次（single-flight）；`@cursor/sdk` ^1.0.31 → ^1.0.37。
- **行为变更**：按 token 累计量自动换会话的水位默认关闭（`FLOWSHIP_TOKEN_WATERMARK=1` 才开）；**删除 worker 隔离子系统**（31 个文件 / −4285 行，理由：OOM 已由 GC 根治、从未真机验收、与 FastCheckpoints 单写者架构冲突）。
- 观测：`perf-journal` / `run-perf-record` / `loop-lag`、前端 `/api/perf/ui`、`scripts/perf-report.mjs`；防后台节流实验开关 `FLOWSHIP_PREVENT_APP_NAP=1`（默认关）。

### v1.9.27（2026-10-08）发送链路优化 / 模型显示纠偏 / 自动换新会话提示

- **发送链路**：输入条秒清 + 乐观占位（`lib/optimistic-submit`，chat / task 共用），占位文案收成「发送中」单态；ownership 抽到无环叶子模块 `task-op.ts`（根因：`task-worktrees` 动态 import `task-stream` 循环，导致 `snapshotTaskOp is not a function` 500）。
- **速度水位 50w**（内存 200w 保命线不动），轮换频率记 `rotation.log`。
- **修**：唤醒写回模型时同步改提供方戳，说话条不再回退显示成 `task.model`（实际在跑的模型一直没变，只是显示错）；`task-stream` 共享 state 全字段兜底，`task-op` 先触达不再留残缺空壳。
- worker 握手 4s + 坏 worker 摘除（`FLOWSHIP_WORKER_ISOLATION` 门后，默认 dormant；该子系统 v1.9.28 整体删除）。

### v1.9.26（2026-09-24）task 模式发送预处理分节计时

- 取证：task 模式发送预处理分节计时（`tailEvents` / `drain` / `deliver` / `persist` / `resume`），拼进 `question-timing` 行，慢节 >3s warn；提交说明：行为零改动（起因是 question 路由 56s 卡顿，`clientGap=8ms` 洗清前端）。

### v1.9.25（2026-09-24）启动过程折叠 / 群里视频可收 / 发送预处理耗时取证

- **启动链 info 收进「启动过程」折叠组**：唤醒 / 已唤醒 / 准备工作区 / 启动 agent / MCP 跳过 5 类纯过程 info 进组（每次发消息 6 行变 1 行）；10 个发射点带 `meta.subkind` 机器字段，组内有警告时组头挂 ⚠️。
- **飞书群聊视频消息可收**：封面进 images、视频本体进 attachments；≤50MB 保持封面 + 完整附件，超限用 ffprobe + ffmpeg 抽 4 帧并删原文件，ffmpeg 缺失 / 抽帧失败退化成封面 + 说明；bridge 图片 / 封面下载转完即删。
- **发送预处理耗时取证**：重型 `await` 分节计时 + 出口汇总行（进 `main.log`、事件流零噪音、行为零改动）。
- CI：`jiti` 升为 dev 直接依赖（fault 注入步骤在干净安装下 exit 127）。

### v1.9.24（2026-09-23）修复更新后启动闪退

- 修复主进程 ESM 误带 TS 类型导致启动报错闪退（提交说明仅此一条，whats-new：「修复应用更新后启动时闪退报错的问题」）。

### v1.9.23（2026-09-23）worker 进程隔离 v3.1（默认关闭）

- **worker 进程隔离 v3.1**（flag 默认关、零回归）：mem-governance v3.1 纯契约、worker manager / ipc / entry、副作用 WAL（`intent-log`）、`agent-backend` 咽喉 flag 分叉 + boot 恢复钩子、实验 A/B 脚手架与故障注入、`sdk-gate` CI 门。whats-new：「长任务防崩的底层准备已就绪，默认关闭不影响现有行为」。
- 注：该子系统 v1.9.28 整体删除（见 v1.9.28）。

### v1.9.22（2026-09-22）Windows 更新保命 / 首次启动不再超时 / 内存治理防御

- **Windows 稳定性三件套**：更新链不再传 `/D=`（以注册表路径为准）、新安装器标记门禁 + 半截安装不落标记、更新墓碑（无声消失变可见失败）、更新路径安装器零 `taskkill`、差分包下线；启动就绪探针换 `/api/readyz`、重活搬出启动窗口、首次启动 150s + 活着就续等；飞书 CLI / meegle 覆盖安装前优雅停常驻 consumer，装完重拉。
- **内存治理防御**：task / chat 的 TTL 2h→12min，超期 `Agent.resume` 接回；run 内水位触发自动压缩续接（上限 3 次 / 500 格）；崩溃取证报告落数据目录、保留最近 5 份。提交说明对外口径：已缓解、未修复，待实验 A/B 背书。
- 提交说明标注：Windows 真机验证待发版前做。

### v1.9.21（2026-09-18）需求群关联改存任务本地

- 任务新增本地字段 `feishuGroupChatId` / `feishuGroupName`：自动创建 / 手动绑定 / 重建 / 取消关联只读写本任务，不再改飞书项目上的群；工作项 `group_type` 只读回落，`bindWorkitemGroup` 停用（写协议留档）。
- 群回流扫描与摘要带本地字段；设置弹窗加「取消关联」；分享接口顺带回最新 task。

### v1.9.20（2026-09-18）需求群手动换绑 / 设置弹窗 / task 对话失败重试

- **任务头「需求群」改为设置弹窗**：当前绑定可视（群名 / 群 ID / 四态）+ 「自动创建」与「粘贴群 ID 绑定已有群」双模式；新增 `requirement-group/bind` 接口，三道校验（群存在 / 本人在群 / bind 覆盖）并清群反查缓存。
- **task 详情页错误卡接上「重试」**，与 chat 同语义：原文 + 附图原样再发。

### v1.9.19（2026-09-17）群问答 tab / 机器人互答 / 群里托办要数据 / 推进候选

- **群问答 tab**（按轮次配对、列表 + 详情、主流程默认隐藏；该 tab v1.9.45 去掉）+ **群问答排队**（忙时攒入队、done / 终态 / 新消息 draining）。
- **机器人互答转官方功能**：回答真 @ 提问人、发起方静默一轮结束；出问登记简化为两门（sender + 窗口）；熔断指数退避 10→20→40… 封顶 2h，有登记目标豁免计数。另有「群机器人互 @ 成环」防护（回群不 @ 机器人）、剥飞书原生 `<at>` 标签（`ou_` 残留不再进 prompt）；群里托办要数据（whats-new：@ 同事 / 另一台机器人要数据，回来自动送进任务）。
- **推进双通道对称**：多义候选列出让用户挑、按钮去重、老卡 fallback 键、失败归因分流；推进选择卡同卡跑完可再点。
- 该版含十余轮 review 修复提交（熔断按发送人分组、回执统一不 @ 机器人、配对记账等）。

### v1.9.18（2026-09-14）群旁路能查能跑、三条红线

- **非属主群旁路最终形态 honor-system**：两端默认全开 + 提示词三红线（不改任何文件；部署 / 发布 / 上线和线上分支先找任务所有者；其余放行），不接执行层白名单；提示词压到两行。
- 过程：同日先后试过「三红线 + git 只读进白名单」「能跑不能发」两版，最后收敛为 honor-system；另有 review 跟进（merge 工具 parked 注记 / `execute` 兜错 / npm 动词取首个非 flag）。

### v1.9.17（2026-09-14）输入条防挤爆 / 提供方全名 / 群旁路只读加固

- **输入条**：窄面板下提供方 / 模型 / 思考档不再叠在一起（短标签阈值收敛、pill 最大宽下调、`flex-1` 自适应）；提供方 trigger 常驻全名 tooltip。
- **群非属主旁路只读加固**（提交说明）：执行层门禁——只读 shell 白名单（`pg-exec` SELECT / 本地查看，默认拒绝）、read 凭据守卫 + 目录钳制、grep / glob 基址钳制；旁路不同步 `company-env.json`，改走脱敏声明。随后 v1.9.18 改为 honor-system（不接执行层白名单），只读 shell 守卫此后成了无调用方的潜伏代码，v1.9.33 删除。

### v1.9.16（2026-09-14）推进输入条换提供方 / 归档清工作区 / 工具输出落盘

- **推进弹窗和输入条都能直接换模型提供方**（`use-provider-switch`），顶栏入口摘了；切家后模型不串。
- **归档任务**会停掉 agent 并清理隔离工作区，分支保留在原仓库，取消归档下次推进自动重建。
- **工具输出过长落盘**：模型能按路径分页读全文，事件流里也能看完整输出（`tool-output-budget`）。

### v1.9.15（2026-09-11）工作台记忆 / 输入条草稿 / 提供方放宽 / Windows 更新加固

- **视图记忆**：对话和工作台来回切回到上次离开的样子（`view-memory`），任务详情页标题前加返回；输入框里打了一半的字、贴的图和附件切走再回来还在，发送后才清。
- **提供方放宽**：任务等审阅时也能换模型提供方（会丢精细上下文，文件都在）。
- **Windows 更新**：装在 D 盘等自定义目录更新不再清空目录（`win-install-dir`）；更新包变小、装得更快（whats-new）。

### v1.9.14（2026-09-10）会话模型口径收敛 / 说话条粘住选中

- **会话模型口径收敛**：输入条显示的模型和实际跑的对齐（显示什么就跑什么）。
- **说话条手动选的模型会记住**（`talk-model-override`），不用每发一条重选；中途换提供方不串模型。

### v1.9.13（2026-09-10）会话中途换提供方 / 会话管理占用按筛选统计

- **会话中途可切提供方**：chat 与任务空闲时手动切（一家欠费可切另一家接着干，聊天记录和文件都在）。
- **会话管理页**顶上的占用数字跟着筛选走，不再各状态都显示同一个总数；排队条收口、主题按钮提示。

### v1.9.12（2026-09-09）侧边栏折叠归档 / 会话管理页 / 排队可编辑 / 飞书权限指引

- **侧边栏**仓库分组可折叠，任务可归档可删除，归档点开即恢复。
- **新增会话管理页**（`src/app/sessions/page.tsx`）：会话和存储占用一张表，筛状态 / 类型，彻底删除要二次确认。
- **AI 回复时发的消息排队显示**：可编辑、删除或立即发送（新增 `chat-queue` 路由）。
- **飞书桥接权限检查更准**，缺权限时告知去哪开通。

### v1.9.11（2026-09-07）轮换防过矫 / 输入框耗时打点 / Windows 含空格目录静默更新

- **会话轮换防过矫**：改用增量水位 + 堆双条件（`session-rotate`）；输入框耗时打点。whats-new：任务用久变胖、发消息越来越卡的问题，输入框几十秒降到 1 秒内。
- **Windows 含空格安装目录静默更新双保险**（`win-install-dir` + `installer.nsh`）：装到含空格路径（如 E 盘）点更新装不上的问题。

### v1.9.10（2026-09-04）@cursor/sdk 升到 1.0.31

- 依赖升级：`@cursor/sdk` 升到 1.0.31（只改 `package.json` + `pnpm-lock.yaml`；该版 whats-new 没有条目）。

### v1.9.9（2026-09-04）胖任务 OOM 根治

- **SDK store 自动瘦身**（`sdk-store-gc`）：启动时清理无用会话缓存；同一任务聊太长自动换新会话续上（事件流一条灰线）；内存吃紧时推进提示稍后重试、不整个应用崩掉。
- 提交标题：SDK store 自动瘦身 ＋ task 轮换 ＋ 内存门；改动涉及 `sdk-store-gc.ts`（新）、`task-runner`、`ask-reply` 路由、`task-question-inject`。

### v1.9.8（2026-09-04）长对话稳定性 / 提问跨挂载认领 / wk 门禁修复

- **OOM 峰值降低**：新增 `getTaskMeta` 只读 meta、不 parse `events.jsonl`，`task-runner` 40+ 处 `getTask` 切轻量；super-prompt 分级预算裁剪（`prompt-budget`，L0 永不碰 … L3 先砍，超了 fail-open）；工具回包进模型预算（`tool-output-budget`，32KB / 64KB）。
- **提问跨挂载认领**：`task-store` 的 `pendingQuestionSends` + composer 跨挂载认领，修顶栏切换时重复发送；whats-new：切换任务再回来，正在发的提问接着显示发送中。
- **wk 门禁修复**（`wk-gate.ts`）：配了 Hub 的仓库级 preflight 超时预算给足（45s）；首次跑 `repo-design` 先建仓库侧空目录，避免 pull 前就 `repo-path does not exist`。
- 另：`docs: v1.9.7 更新弹窗文案 + 发版流程记入 AGENTS.md`（`bb8de036`）。

### v1.9.7（2026-09-03）对话遥控器 / 通用@ / 提测收尾 / OOM 轮换

- **对话遥控器 `/chats` + `/model`**：手机（机器人单聊）看电脑的聊天、切对话、新对话、换模型、搜。直接打字仍续聊当前对话（p2p 原路由不动）；遥控器只给“当前对话指针”配 UI。模型候选 = 默认 1 个 + 星标最多 2 个（设置页现成）+ 【全部模型】（现拉，有在途去重）；新对话默认跟随当前仓库；列表默认只看活跃 + 归档开关；搜只搜标题/仓库/模型（关键词 50 字截断，附件优先、flag 留给下一条纯文本）。卡片 value 只带参数、点击时重算，不做终态 patch；伪造回调有 parse 白名单 + 候选白名单两道（`checkPanelModelId` / `isAllowedPanelRepo`，fail-closed）；`takeAwaitingChatSearch` 热路径先无锁 peek。入口另有 `/help` 面板两颗按钮；聊天框 `/` 指令菜单要去开放平台控制台手动配。
- **通用 `at: string[]`**：`share_to_group` 加名字/邮箱直 @，卡片正文前拼 `<at email>` 并推送；精确匹配才 @（角色成员 + 注册表现查，打包一次 `user search` 兜底），每次现查不落表；换不出/重名进回执 `at.unresolved`，`artifact` 无正文与 `post` 走 mentions 都回 `unsupported`，不静默吞。超长正文先拼标签再截断（@ 签在最前不断）。
- **提测链路收尾**：`post + open_id` 降级链删除，只认邮箱（没邮箱进 missed）；MR 按钮 4→10（通用卡 `LINK_BUTTON_MAX` 同步 6→10），超的进正文（提测全列、播报拼进 md 文件）；发送失败退坑可重调一次（成功/超时仍占位防双 @，回 `skipped_duplicate` 说明已发出）。`prompts/action-ship.md` 与 HANDOFF 口径已对齐卡片。
- **〔订正 · 2026-12，追加；上一条原文不改〕「回 `skipped_duplicate` 说明已发出」说大了**：占位还在 = 卡片已发出，**或**结果不明（超时 / 回执丢了），**不等于一定已发出**——agent 与属主都按「可能已发出，先去群里看」处理。退占位的判据也随之改成「卡片有没有可能已落群」：超时**之后**才抛的错，确定没发出的（发卡片之前就失败 / 被飞书明确拒收）照常退占位、可重调，结果不明的不退——「发卡片之前」也包括默认发卡路径里的「建卡实体」那一步（只产出 card_id、不往群里落消息），「明确拒收」包括飞书对请求体的 230025（消息体超长）；发消息那一步的失败仍按结果不明。
- **〔订正 · 2026-12，追加；上一条原文不改〕提测占位：「飞书机器人未登录」要看证据来源**：发消息那一步超时 / 回执丢了、而随后才查出本机凭据失效的，错误码仍是 `lark_not_authed`（用户照样看到「去授权」），但占位不再退——结果不明、可能已落群，重调会双 @；只有错误本身明说没登录 / 带权限违规字段的才算明确拒收、可退占位重调。代价：真·未登录但措辞认不出时，授权后重调会被防重占位挡一次（占位是进程内的、没有 TTL，重启或手动 @ 解除）。
- **需求群卡片清理**：去掉「查看工作项」按钮（群里人都知道是哪个需求）；`storyUrl` 参数保留但忽略（废弃注释），无生产调用者、`post` 形态标 deprecated 留作储备。
- **OOM 根治（chat 链）**：会话 input 累计水位 200 万触发轮换（复用懒重启分支，不新增路径；老任务用 total 估算、转一次自愈）；Electron 壳 server 默认 `--max-old-space-size=4096`（已有手工值不动）。缺口：只保 chat，`task-runner` 长 build 暂不轮换；换 SDK 大版本时重校水位口径（input 含/不含 cache 漂移）。**〔v1.9.28 起该水位默认关闭，见「SDK 本地存储与会话规模治理」〕**
- **UI**：`FeatureBranchesField` 新建/编辑两处分支行抽共用（`min-w-0` 防长名顶穿）。

### v1.9.6（2026-09-02）提测群 @ 测试 / 群答疑 markdown / 解绑仓库 / SLS / 测试切分支

- **提测群 @ 测试**：工作项评论 @ 测试仍不推飞书通知。ship 写完评论后 agent 调 `notify_group_testers`，只认邮箱发提测通知卡（MR 按钮 + 卡片 `<at email>` 真 @，会推提及；没邮箱的进 missed 名单、不@）。没绑群、本机 bot 不在群、换不出人、MR 有冲突：工具返回 `skipped_*`，不报错、不弹「加机器人」、不阻塞交卷。不是交卷后系统偷发——和飞书评论同一拍、事件流里能看见这次工具调用。
- **群答疑 markdown**：项目群里 @ 机器人问完，回群走飞书 `post` + `md`（CommonMark / GFM）。以前走纯文本 `--text`，`**粗体**` / `` `代码` `` / 列表会原样显示。短状态回执仍用纯文本。
- **环境配置加 SLS**：设置页环境配置在 ELK 下面加 SLS（endpoint / project / AccessKey），跟 ELK 同款多实例。凭据只进 company-env.json，不进 prompt。Logstore 不配，查询时再 List。ELK 的 Data View 表单已去掉（本仓没有查询脚本读它）；旧配置读盘仍保留该字段。
- **任务可解绑仓库**：编辑任务可以取消已绑仓库（至少留 1 个）。解绑不删 feature 分支、不关 MR。服务端整份替换 `repoPaths`：剪掉 5 张 per-repo map，独立按仓剪 `gitBranches`，清会话后下一个 Action 起新 agent。拆隔离工作区按解绑前的仓短名定位；只读 / 非 git 仓不拆。运行中改仓返回 409。
- **测试任务切被测分支**：`prepareTestingTaskBranches` 在 checkout 失败 / 超时后复位工作区；Maven `target/` 等未跟踪编译产物不挡推进；git 明细写进事件流。checkout 超时从 15s 提到 60s。

### v1.9.5（2026-08-31）压缩过程行 / 上下文窗口纠偏 / Cursor SDK 1.0.30

- **压缩过程行**：自定义 pi 的 `compaction_start/end` 与 Cursor SDK 的 `summary-started/summary/summary-completed` 走同一套 info（「正在压缩上下文…」→「已压缩上下文」）。压缩不是回合结束，不 flush 正在流的回复。Cursor 只在 SDK 真吐 summary 事件时出过程行，不再按 token 掉档伪造。
- **自定义模型窗口**：`contextWindow` 从 models.dev `limit.context` 读（Spark 是 1M），不再写死 128k；非法值（0 / 负数）丢弃。同 id 多来源窗口补位，防 huggingface 纯文本条盖掉官方窗口。
- **分支框收口**：Combobox 默认不许手填（`allowCustom=false`），仓库 / 环境分支只认列表；需要手填的调用方显式打开。Picker 外层 `min-w-0`，长名字不撑破表单。
- **事件流行宽**：待办 / 子代理卡补回 `min-w-0 max-w-full`，长标题不横向撑视口。
- **`@cursor/sdk` 1.0.26 → 1.0.30**。本地 `cwd` 仍是字符串，不受 1.0.27「去掉 cwd 数组」影响。
- **随本版发出（1.9.4 tag 之后已合未发）**：系统工具改 SDK customTools + 提问同一轮 curl 等答案；侧栏对话粘性序；新会话接续最近 12 轮正文。

### v1.9.4（2026-08-27）WK 激活 / Windows 更新对齐 mac / 本版更新弹窗 / 空对话复用

- **启动「激活项目」**：需求任务 + Hub 已配 + 未填 REQ-ID 时可勾选，填语义编码 / 需求方 / 技术 Owner / 上线日，服务端查重再 `activate`，编号回写任务。Token 不进客户端。
- **Windows 自更新**：点右上角确认一次后下载完直接 `quitAndInstall`，去掉第二次系统框；`autoInstallOnAppQuit=false`，关应用不再静默卸装。
- **本版更新**：升完版第一次打开弹 3～5 条人话（`src/lib/whats-new.ts`）；设置页版本号旁可再打开。首次安装只记账不弹。
- **空对话草稿复用**：chat 没发过消息时，再点新建 / Cmd+N / 切仓再开都回到那条空草稿，不堆空窗口。
- **唤醒后输入条误开**：失败后再说「请继续」，question 接口曾在写成 running 前就 200 带回失败快照，详情页不锁输入、再发被 409。现等到 running 落盘再返回；过期 done 不得盖回失败态。
- **答题卡提交**：成功后用接口返回的 task 立刻收卡（不单等 SSE）；超过 30s 只切「投递中」、不 abort 在飞请求。模型提问后仍按正常流程自己结束本轮，再 send 答案。
- **疑似卡住**：按事件流末条 / 流式输出是否超过 5 分钟没动来判，不再用 `task.updatedAt`（列表节流字段、客户端 append 事件也不 bump），避免 AI 一直在写代码却误报卡住。有未答提问（`findPendingAskEvent`）不亮——提问后 `runStatus` 仍是 running，那是在等你。
- **系统工具改 SDK customTools**：`ask_user` / `submit_work` 等走 `local.customTools`（合成名 `custom-user-tools`），与 pi 共用 `flowship-tools.ts`。用户 MCP 仍 `mcpServers`。oneshot / 群答疑不传 `callerToken`、不挂这些工具。HTTP `/api/mcp/chat-tool` 与 `chat-mcp.ts` 已删。
- **自定义模型识图**：pi 不再一律 `input: ["text"]`。按 models.dev 的 `attachment` / `modalities.input` 标图像能力（同 id 多来源 OR，防 huggingface 纯文本条盖掉官方多模态）；`glm-5.3-flash` 这类才能把 `read` 到的图送进请求。目录没命中仍当纯文本。Cursor SDK 路径不改。
- **ask_user 同一轮等答案**：提问成功后工具立刻返回一条前台 `curl`（`/api/tasks/:id/ask-wait`）。curl 挂上则用户答案写进 stdout、本轮继续；没挂上仍走原来的 `send`。答题卡可点时 curl 往往还没挂上：秒答先压在槽里等 curl（约 15s），挂上立刻写入同一轮；超时才 send，避免「上一轮尚未结束」+ 410 再唤醒新 agent。提问后不 `run.cancel()`、也不把 `runStatus` 切成 awaiting_user——等答案靠 curl 阻塞。底部输入条在未答提问期间仍可打字回车（不换成停止键），等同隐式跳过这张卡：跳过正文写进同一轮 curl，不 send、不入队。自定义模型这条 shell 超时抬到 24h。等答案那条 curl 不进事件流（落盘可审计）：显示过滤收口在 `isHiddenFromEventStream`（muted / 跳过过期标记 / ask-wait shell / 回合内工具 error / chat boot 噪声）。`submit_work` 仍非阻塞，不复活 `wait-ack` / `wait_for_user`。24h 硬超时未答：写作废标记 `askExpired`，答题卡收成一行「已过期」（可展开看原题），悬浮条 / 侧栏待回答熄灭；再提交 toast「这组提问已过期，请在下方继续」。
- **偏好收口**：菜单栏图标 / 开机自启动 / 插电防休眠进设置→偏好；删掉假的「Agent shell 提速」；Windows 仍可切 Git Bash。
- **task 提示词去重**：交卷协议只留 `_super.md`「核心机制」+ 关键规则一句指针；各 action playbook 收尾改成「按 super 交卷」。
- **启动表单 Form/Field**：disabled / invalid 下钻，缺项红字写在标题右侧。
- **侧栏对话序**：按仓库分组保留；组间 / 组内改为粘性序，不再跟 agent 流式 `updatedAt` 对跳。新建或用户发送才把该对话（及其仓组）顶到上面；转圈 / 相对时间仍原地更新。工作台时间桶不变。
- **chat 新会话接续历史**：resume 失败 / 懒重启 / 空闲回收后起新会话时，把最近至多 12 轮 `user_reply` / `assistant_message` 正文写入起手 prompt（约 12k 字符封顶），标明「接续不是新开」。resume 成功不加。自定义 pi 对缺失 / 空会话文件改为抛错，避免静默空会话只带当前句。

### v1.9.3（2026-08-26）流式吐字丝滑化

- **流式合帧**：服务端 `assistant_delta` 按 70ms / 240B 合帧；客户端 rAF 合帧 + 自适应平滑追赶。ChatView 与任务详情页共用 `use-smooth-streaming`。

### v1.9.2（2026-08-26）停止后立即发送续接原会话 / 自定义提供方协议自动路由 / Skills 多源管理

- **停止 / 立即发送不再丢会话**：chat 停止或 run 收尾中立刻再发消息，原实现强清落盘锚点降级全新会话、上下文全丢。现 cancelled 收尾保留锚点（`keepPersisted`），发送侧带 startToken 租约 `Agent.resume` 续接原会话；resume 成功 → 202 续发，确定性失败才清锚降级新会话，终态不重放；停止等待 5s 超时兜底。
- **自定义提供方协议 auto 档**：「协议」默认改为自动——按 models.dev 目录该模型条目的 npm 字段推断 openai-completions / openai-responses / anthropic-messages，不用手工猜；目录拉取失败回落手动档。路由索引 URL 小写归一（数据源大小写漂移不漏命中）；base URL 推导收敛到 `customSdkBaseUrlForFace` 单点。
- **Skills 多源管理收口**：来源扩成 app 自管 / 飞书 CLI / 全局标准（`~/.agents/skills`）/ 项目标准（`<repo>/.agents/skills`），四个可管理源都能在设置页开关与删除；「我的」按来源分组、同名多副本并列展示（如 lark-cli 升级换安装目录留下的历史副本）、同名一关全关；运行时注入仍按优先级去重（自管 > 平台 > 飞书 CLI > 全局 > 项目 > 团队），agent 不吃重复内容。
- **答题卡投递中态**：提交超时解锁后重试命中服务端 `ask_in_flight`（409）时，答题卡转只读「投递中」、90s 兜底解锁、SSE 终态自动收起——防同轮重复提问。
- **滚动抖动根治 + 探针退役**：根因是 Streamdown 代码块 `content-visibility:auto` 的估算尺寸和 Virtuoso 条目测量互相打架（DevTools 钩到 `scrollBy(±132)` 死循环）；对虚拟滚动容器内的代码块关闭 cv、非虚拟化视图保留省渲染收益；取证用 scroll-probe（API / 模块 / 诊断收录段）删除。

### v1.9.1（2026-08-21）交卷收尾 / 系统通知对齐话说完 / Windows 自更新快捷方式

- **交卷收尾槽位**：写完产物先 `submit_work`，回执后再说 1–3 句业务结论。write 后事件流挂「处理中…」，完成后自动收起。系统通知等到这一轮 consume 结束（不再交卷当下就弹）。
- **中途 503 不误重连**：pi 内部重试成功后，settle 只认最后一条 assistant。
- **停止后立刻重发**：cancelled / error / idle 也先等 runner 摘掉再唤醒。
- **事件流本地图空格路径**：destination 包进 `<>` 再走 `/api/local-image`。
- **Windows 自更新**：升级时 `taskkill` 不带 `/T`（避免把刚派生的安装器杀掉），但仍杀 `Flowship.exe` 清隐形 server；装完强制重建桌面 / 开始菜单快捷方式；`quitAndInstall` 把 `/D=` 钉在当前安装目录。已经点升级后快捷方式「找不到应用」的同事：到 GitHub Release 下载本版 exe 手动装一次（数据在 `fe-ai-flow`，不会丢）。

### v1.9.0（2026-08-21）自定义 HTTP 提供方

- **窗口自己的后端**：设置页可新增多条自定义提供方；`settings.provider` 只影响新建。老任务没有 `task.provider` 的继续走 Cursor，不会被设置页默认劫持。旧单槽 `customProvider` 读盘迁成 `cp_legacy`。chat / 推进 / 答题走同一套 `agent-backend`（cursor = SDK，自定义 = pi）。
- **选择器**：提供方+模型并排；星标按提供方最多 2 个；思考档自定义统一 `thinking`。
- **其它**：`pg-exec.mjs` 查库（有 PG 配置才进 brief）；飞书桥接占用改注意态；pi shell 超时按秒；SDK `rg` 注入 PATH；回合内工具失败不再当红框崩溃。
- **升级**：未配自定义的老用户行为与 v1.8.2 相同。Cursor JSONL store 口径沿用 v1.8.2。

### 2026-08-19 自定义 provider 默认模型不再回退 Cursor

- **为什么**：设置页切到自定义后，默认模型仍显示 `composer-2.5`。那是 Cursor 的 id，自定义端点认不得。根因是 `defaultModelForProvider` 在 custom 未配时回退 `settings.defaultModel`。
- **改了什么**：custom 只读该条 `defaultModel`，未配就是空（设置页「选择模型」、窗口里没选则 toast「请选择模型」）。切 provider 立刻清掉上一侧模型列表。新用户「开始使用」第一项改成「模型」（凭据 + 默认模型都要齐），深链 `?focus=model`；已就绪过的老用户仍走 sticky、不回清单。
- **故意不动**：不自动点选自定义列表第一项（OpenAI 兼容列表很长、第一项不一定能用）。Cursor 默认模型仍是空起步，不写死 composer-2.5。

### 2026-08-19 SDK store 躲开用户级 SQLite WAL（`unable to open database file`）

- **为什么**：同事长 run 收尾报 `[internal] unable to open database file`。这是 Cursor SDK 默认 SQLite store（`~/.cursor` 下 WAL）被杀毒 / OneDrive 拦掉，不是 Flowship 自己的库。官方规避是换 JSONL store。
- **改了什么**：`Agent.create` / `resume` / `prompt` 经 `agent-backend` 统一挂 `dataRoot/sdk-agent-store` 的 `JsonlLocalAgentStore`（不写用户主目录）。同事当前安装包还没这层时，用一次性 Windows 检修脚本（仓库根目录 `发给同事-Windows-SDK-store检修/`，发完可删）。`.ps1` 必须 UTF-8 BOM + 不要中文标点贴着英文引号，否则 WinPS 5 按 GBK 读会把引号吃掉、整份解析失败。
- **故意不动**：自定义 provider（pi）不走 Cursor store；不在 instrumentation 里 `Cursor.configure`（那个 bundle 不能碰 `@cursor/sdk`）。

### 2026-08-18 `next dev` 一律 Turbopack + 根布局卸 Markdown

- **为什么**：webpack `next dev` 进程常驻 9–11GB，16GB 机器 GC + swap，导航 / 刷新会卡到 60s。不要同时养两套开发打包器。
- **改了什么**：所有 `next dev` 入口加 `--turbo`（`dev:web` + `pnpm start` / `dev-open.mjs`）；`next.config.mjs` 配 `turbopack.root`（与 tracing root 同口径，消掉 webpack-only 警告）。本地文件预览正文（Streamdown / Shiki）改 `next/dynamic`。`::highlight()` 不能进 `globals.css`（Next 15.5 Lightning CSS 解析失败），改由 layout 注入 `search-highlight-css.ts`。`instrumentation` 拆出 `instrumentation-node.ts`，避免 turbo 把 `process.on` / `node:*` 编进 Edge。
- **故意不动**：`next build` 仍走 webpack（正式桌面包 / 发版链吃的是这份产物，运行时不再过打包器）。

### 2026-08-18 ask_user 收尾对齐 Cursor SDK（去掉空完成硬限制）

- **为什么**：Composer 2.5 调 `ask_user` 后 prompt 硬性禁止提问后再说话。Cursor 宿主看到空完成会注入 `Please continue. Respond to the user or make tool calls.`，模型把这当续跑信号、同一轮再问一次——答题卡不消失但答案已经送进 AI。
- **改了什么**：prompt / 工具返回（`askSubmittedText`、`ask_user` description、`flowship-tools`、`prompts/_super.md`）去掉「提问后不许输出」这类硬限制；中性告知答题卡已经是给用户看的提问、提问后再说会被静音（用户看不见）、说不说都行；仍要求结束本轮、别等 / 别轮询、别再调本工具重复提问。答案仍以 `[ASK_USER_REPLY]` 新消息送达。
- **故意不加**同轮第二次 `ask_user` 硬闸（pending / takenAsks 拒绝）——那种闸是补丁，这次顺着 SDK 改 prompt 即可。
- **mute 实现不动**：`askSeen` 后 thinking / 正文 / 工具 muted 不广播，保持原样。

### 2026-08-19 SDK store 改挂 JSONL，避开 Windows WAL 打不开（v1.8.2）

- **为什么**：同事 Windows 长 run 收尾报 `[internal] unable to open database file`。Cursor SDK 默认把 agent store 写成用户级 SQLite（`~/.cursor` 下 `store.db-wal` / `store.db-shm`），杀毒实时扫描或 OneDrive 重定向家目录时，run 收尾重开 WAL 会 `SQLITE_CANTOPEN`（官方 2026-07-28 已确认）。
- **改了什么**：四个 `Agent.create` / `resume` / `prompt` 入口改走 `cursor-sdk-agent`，统一挂 `dataRoot/sdk-agent-store` 的 `JsonlLocalAgentStore`。Flowship 自己的会话恢复仍读 `events.jsonl` / artifact，不依赖这份 SDK store。
- **升级影响**：app 重启后内存 agent 本来就会丢；旧 `sessionAgentId` 在 `~/.cursor` SQLite 里，新代码在 JSONL 里 resume 失败会清锚点、按事件流起新会话。第一次续聊可能闪「正在恢复会话…」、多花一点 token。中途 run 会被重启打断（发版本来就要重启）。
- **故意不加**：本机杀毒 / OneDrive 检修脚本（Windows 同事双击 PowerShell 因编码解析失败，这条路放弃）。
- **门禁**：typecheck / lint / `tests/sdk-agent-store.test.ts`。

### 2026-08-15 交卷答案上屏 + 滚动跟随修抖动 + wk 门禁 Delivery Hub 拉取（v1.8.1）

- **交卷收尾语义调整**：`submit_work` 交卷后模型的回答（结论 / 答案）**照常上屏、不再静音**；固定收尾「已完成，产出已更新，请审阅。」改在 run 自然结束时、答案之后补发（此前交卷后正文静音、收尾即刻弹出、用户看不到交卷后的补充说明）。提问（ask_user）仍保持「答题卡即收尾、之后消音」。
- **滚动跟随修抖动**：跟随判定优先级改为「用户上滚意图 > 几何贴底」——只要主动上滚（不管滚多远）就离开跟随、滚回底部才恢复，修掉流式内容增长把用户拽回底部导致的滚动条上下抖动（scroll-follow.ts）。
- **wk 门禁 Delivery Hub 拉取**：区分「没配 Delivery Hub（本地没有 = 真没有）」与「配了 Hub（本地没有 = 远端会拉）」两种提示；配了 Hub 且本地缺 `requirements/<REQ-ID>` 目录时建空目录放行、preflight 的 baseline pull 自动从远端拉回方案再校验，不再一律诱导改编号（wk-gate.ts）。
- **GitLab host 推导排除脚本仓**：`resolveEffectiveGitHost` 新增 `excludeRepoPaths`，脚本仓（不 ship / 不提 MR、origin 常挂别的实例）不参与多实例 fail-fast 推导（gitlab-host.ts）。
- **门禁**：typecheck / lint 通过。

### 2026-08-05 交卷/提问收尾收敛 + 任务详情头部重构 + 每仓分支切换（v1.7.1）

- **交卷/提问收尾协议收敛**：`submit_work` 成功即刻由平台补发固定收尾「已完成，产出已更新，请审阅。」（AI 播报形态、内容统一、不泄露 submit_work 等内部术语）；交卷 / 提问成功后的模型输出（thinking / 正文 / 工具）照常落盘但带 `meta.muted` 标记、**不 SSE 广播**——审计保留、UI 不渲染，同时修掉上版「消音事件广播 → 前端每 chunk 重渲事件流 → 滚动抖动」的回归；删除「Action 产出完成、等待 ack」info 里程碑（状态流转 / 群播报不依赖它）；prompt 与工具返回文案同步：收到宿主 `Please continue` 提醒直接结束、不重问不调查。
- **任务详情头部重构**：头部收敛为「标题 / 操作行 + 任务级入口行 + 按仓项目卡片」；上下文文档改名任务上下文、MCP servers 改名 MCP；需求群 / 任务文件夹并入任务级入口行（ghost 按钮、竖分隔线区分弹窗触发与执行型按钮）；未分批按钮不再展示（半兼容、数据保留）；单仓 / 多仓统一短名展示。
- **每仓分支展示 + 切换**：项目卡片内分支 chip（图标 + 等宽名、tooltip 只显示分支名），点击弹层切换并带警告「切到非任务相关分支可能会有一些未知问题」；worktree 未就绪时弹层只提示、禁切（后端 POST 兜底 400）；分支下拉提成统一 `BranchSwitcher`（chat=select / task=chip 两种形态）。
- **产物区 / 操作区打磨**：产物文件名并入 ArtifactPanel toolbar（去掉独立行、11px 弱化、hover 看全名）；timeline chip 与主操作按钮去掉冗余 tooltip（保留纯图标按钮的提示）；拖拽分隔柄修掉点击后沿全高细条出现的浏览器默认黑 outline；预览 tooltip 只显示启动命令。
- **门禁**：typecheck / lint 干净；vitest 全量通过（依赖本地端口 / 子进程的用例在沙箱外复跑通过）；standalone test 包构建通过。

### 2026-08-03 v1.7.0：栏内搜索、文件打开体验与测试角色工作流

- **栏内搜索**：产物区和事件流支持 `Cmd/Ctrl+F`、命中高亮、上下条定位与关闭；事件流只检索 AI 回复，聊天模式改为不占内容高度的悬浮入口。
- **本地文件交互**：HTML 默认交给浏览器，带行号的代码交给配置的 IDE，文档继续在 Flowship 预览；右键或产物链接旁的更多菜单可切换打开方式、定位文件和复制路径；「任务文件夹」改用 macOS Finder / Windows Explorer 打开。
- **测试角色工作流**：设置页与建任务页移除 worktree 概念；需求任务可按仓选择或手填被测业务分支，也可先留空编写分析和测试用例、之后在任务内补齐。每个 Action 启动前确定性校验并检出已配置分支，脏工作区会阻止自动切换，实际提交写入任务分支信息。
- **兼容与修复**：REQ-ID 对测试角色隐藏、其它角色统一命名；修复 Combobox 触发器被 Tooltip 吞掉交互、导致业务分支下拉点击无响应的问题；仓库与更新地址正式切换为 `jianger666/Flowship`，保留既有 appId、userData 与安装包名保证升级兼容。
- **门禁**：typecheck、lint、全量测试与 standalone test 包构建通过；依赖本地监听端口 / 子进程的用例在沙箱外复跑通过。

### 2026-08-03 GitHub 仓库正式改名 Flowship

- GitHub 仓库从 `jianger666/fe-ai-flow` 改为 `jianger666/Flowship`；执行时公开版本已到 v1.6.2，早于改名保护线的 v1.1.14 已经过多个版本窗口。
- 壳内 latest release / manifest / dmg 三条地址、`electron-builder.yml` 的 `publish.repo`、README 下载链接与本地 origin 同步切到新仓库。
- 更新兼容底线不动：`appId=com.jianger.fe-ai-flow`、userData `fe-ai-flow` / `fe-ai-flow-test`、安装包 `fe-ai-flow-*` 永久保留；旧客户端通过 GitHub 旧仓库名重定向续更，禁止重新创建名为 `fe-ai-flow` 的仓库覆盖重定向。

### 2026-07-28 团队 wk 流程门禁 + 交付中心配置 + REQ-ID 可编辑（v1.6.0）

> HANDOFF「最近演进」有精简版（干了什么 + 口径 + 欠账）。本段是过程档案：双模型交叉 review 的逐条结论、
> 哪些成立哪些被证伪、以及为什么这么修。

#### 做了什么

- **门禁执行**（`wk-gate.ts`）：九个 `wk:*` 指令壳（共享库 `skills/common/wk-<x>/` 派生的 team action）在 Flowship 里跑时，由流程节点强制调官方脚本——推进前 `wk-context-init.py` + `doc-quality-gate.py --command`（非 0 硬拦）、收尾 `--stage`（并进 `postCheck`）、过了才 `wk-delivery-sync.py`。指令映射表（scope / 要不要带 biz-path / repo-path）在 `wk-command.ts`、对齐官方 `gates/runner.py` 的 `COMMANDS` / `COMMAND_SCOPE`。
- **配置接入**（`wk-config.ts` + 设置页「团队 wk 流程」节）：文档仓路径 + 交付中心地址 + 两个开关写回 `~/.wk/config.yaml`，**键级合并**保住同事手写的键与注释；交付中心可达性探针挑了 `GET /internal/harness/artifact-state`（官方接口里唯一「GET + 无副作用 + 免鉴权」的那个）。
- **REQ-ID 可编辑**：新建表单预填链接派生值、详情页编辑弹窗也能改；门禁按「文档仓有没有 `requirements/<REQ-ID>` 目录」决定跑不跑，填错了只会跳过、不会炸。

#### 双模型交叉 review（两份报告合并去重）

- **被证伪的一条 P0（脚本路径）**：报告怀疑 `wkScriptsDir()` 指错、该用 `knowledge/scripts/`。实地查真实镜像后确认**代码是对的**——七个门禁脚本在 `knowledge/skills/global/wk-harness/scripts/`，`knowledge/scripts/` 放的是知识库维护脚本（`kb_refresh.sh` / `pull_*_repos.sh`）。要改的是文档：`team-library.ts` 头注释与 HANDOFF 的目录树把两者写反了，本批订正（这也是「grep 没命中 ≠ 现象不存在」的反向版：报告读着注释就下了结论）。
- **P0-1 团队库版本差异，每次推进刷假告警**（另一份报告说「`wk-context-init.py` 根本不存在」，实测是版本差异：正式实例的旧镜像没有、测试实例 07-27 同步后有）。链路：脚本不在盘 → python 退 2 → `runWkScript` 判 `failed` → `formatWkGateFailure` 拿到的输出既没有 `FAIL:` 也没有 `- ` 明细、落到「原样当明细」兜底分支 → **每次 wk 推进都往事件流写一条**「wk 上下文初始化未完成 + Python: can't open file …」，verdict 被拉成 warn，「通过时不写事件」的设计当场失效。修法两层：① `planWkGate` 对 `wk-context-init.py` 跟 `doc-quality-gate.py` 一样做 `fileExists` 探测，缺了**整步静默跳过**（对老版本团队库这是正常缺席、不是异常，所以连 warn 都不打）；② `runWkScript` 补兜底——`exitCode === 2 && /can't open file/` 归成 `unavailable` 且带 `reason: "no-script"`，避免同类问题再以「门禁失败」的面目出现。注意 `no-python` 与 `no-script` 必须分开：前者短路（第二个脚本必然也起不来）、后者不能短路（doc-quality-gate 多半还在），文案也不一样。
- **P0-2 编辑任务改飞书链接会把旧 REQ-ID 误锁成手填值**：弹窗打开时 `setReqId(resolveReqId(t))` 显示的是**旧链接**的派生值，改链接时草稿不跟随，保存时却用「当前草稿 ≠ 新链接派生值」判手填 → 用户只改了链接没动编号，`REQ-<旧 story>` 被当成显式 `reqId` 落盘、此后永远压过新链接（门禁跟着指到一个不存在的目录）。修法：判定收敛成 `req-id.ts` 的 `reqIdPatchValue`（新建表单与编辑弹窗共用），入参带 `touched`——「库里本来就有手填值」或「用户在本次编辑里动过输入框」才算手填；弹窗补一条 follow effect，未手改时跟着链接重算（与新建表单同款）。
- **测试基建的教训**：`tests/wk-gate.test.ts` 把 `node:child_process` 整个 mock 成「无脑成功」、只断言「参数里出现了脚本名」，所以脚本在不在盘上一条用例都拦不住。改成 **mock 认真实文件系统**：脚本不存在就照抄真 python 的形态（退 2 + stderr `can't open file`）。新断言逐条先对旧实现跑过、确认会红才算数——旧实现下这批红成 `expected 'warn' to be 'pass'` / `expected [{ kind: 'info' }] to deeply equal []` / `expected 'blocked' to be 'warn'`，正好是线上那三个症状。
- **P1 五条**：① 后置门禁最坏 60s（阶段门禁 20s + 交付同步 40s 串行）挂在 action 从 running 翻 awaiting_ack 的必经路径上、与「绝不阻塞主流程」冲突 → 本地 fs 校验类压到 10s、交付同步压到 20s（脚本自身 `--timeout 15s`），最坏 30s；再往下就得把交付同步改成不阻塞状态翻转（记账在 HANDOFF 欠账）。② 降级提示写的是 info、而事件流把普通 info 压成一行居中 truncate 灰字，「去设置页配」「去能力页同步」这类行动指引根本看不见 → 门禁的 info 带 `meta.notice`、走默认展开的可见形态（复用 `awaitingAck` 那条既有分流）。③ 错误卡正文缺 `whitespace-pre-wrap`，门禁的多行明细被压成一团；同时推进失败的 toast 把整段塞进去又臭又长 → 卡片保留换行、toast 只留首行 +「详情见事件流」。④ `no-req-dir` 把「首次跑 `wk:biz-analyze`、目录本来就还没建」和「编号填错了」用同一句话说，还诱导用户去改编号 → 按 command 分文案。⑤ 半截 hub 配置（同事手写 `require_*: true` 却没 `base_url`）在设置页显示为「开着且 disabled」，用户没有任何办法关掉它，而官方 baseline 脚本遇到这种配置直接 FAIL 挡死 `wk:*` → 改成「没地址时只禁开、不禁关」，关一下就会走 PUT 的归一把这三个键从文件里清掉。
- **P1 另两条**：交付中心地址格式非法时只设了 probe 状态、草稿不回滚（留着非法草稿的话，之后拨开关会把「当前草稿 + 这次改的字段」整份存下去）→ 跟文档仓那条对齐：toast 报错 + 草稿退回落盘真值。文档记账（本条）。
- **P2 顺手清掉**：新建任务 API 对非法 REQ-ID 静默丢弃、编辑 API 却返 400 → 统一 400（一边报错一边静默的话，用户只在其中一个入口能发现自己填错）；`formatWkGateFailure` 加可选「下一步」行（结论与明细都是脚本打的英文，硬拦语境补一句中文指引）；`evaluateWkAdvanceGate` 的外层 catch 会把 skip 提示连同写事件的异常一起吞掉 → 写事件统一走带自己 try 的 `notify`。
- **P2 记账不做**：后置门禁降级时 `postCheck.passed` 仍为 true，而 postCheck 详情只在 `passed=false` 时渲染 → 用户看不到「这次门禁其实没跑」。要修得给 postCheck 加 warn 态（不只是布尔）+ UI 加黄条，超出本轮修复范围。
- **门禁**：typecheck / lint 0 warning / vitest 全绿。

### 2026-07-27 需求群协作 + 受限答疑协议 + 输入体系重构（v1.6.0）

> 跨多轮多子代理的一整批。HANDOFF「当前架构快照」有稳定形态描述（需求群协作 / 受限答疑旁路）、
> 「最近演进」有精简版；群协作的完整设计与实测数据见 `docs/feishu-group-collab.md`。
> 本段是过程档案：怎么一步步收敛到那个形态的。

#### 需求群协作（一～五期一口气交付）

- **产品**（用户拍板四点全做、loop 模式一口气交付）：前后端测试各自的 Flowship 任务关联同一飞书项目工作项——任意角色一键把产物 / 疑问分享到「需求群」；首个分享者触发建群（幂等、meegle `group_type` bind 绑定工作项），后来者直发；群里 @ 机器人提问回灌任务、ask 答题卡发群跨角色作答、属主本人群内「推进」、action 完成自动播报。
- **权限边界（lark-cli bot 实测）**：bot 建群 ✓、建群时带人（≤50）/ bot（≤5）✓、bot 发消息 ✓；事后拉人 / 拉 bot、me_join、用户身份发消息、解散群全部缺 scope 不可用（公司不给审批）——方案完全建立在免审能力上。每人各自的飞书自建 app（bot 事件只到属主本机、@ 谁的 bot 路由到谁）。
- **接入形态：自动注册表 + 首次手动引导兜底**（手工 `members.json` 那版已删、改成零操作自动登记）：建群时按**工作项角色成员邮箱**去团队库共享的注册表反查 open_id / bot app_id，一次把人和他们各自的 bot 都带进群。邮箱是 meegle 与本机唯一同源的键——user_key / lark_user_id / union_id 都换不出自建 app 可用的 open_id（换算实测表见设计文档）。注册用户零操作：用到群协作时后台把「本机 email + open_id + bot app_id」写进团队库**数据分支 `members`** 的 `group-members.json`（幂等、静默失败、走 git plumbing 绝不动主克隆 HEAD）。⚠️ **运维前提：`members` 分支不能开保护**——main 受保护、developer 直推被拒，注册会永远失败（失败即静默退回「只拉发起人本人」的老行为）。没命中的同事首次分享 → 409 `bot_not_in_group` → `BotAddGuideDialog`（机器人**准确名** + 复制 + 三步指引 + 「已添加，重试发送」原样重发）。
- **落地主链**：`feishu-group.ts`（ensureRequirementGroup 幂等建群 + bind、双建收敛、卡片带「来自 XX」署名）+ `POST /api/tasks/[id]/share-to-group`（结构化错误 code、409 botLabel 透传）+ MCP `share_to_group` + UI 两入口（产物面板确认 dialog / 正文选中段直发）+ bridge 群消息分支（三层 @ 过滤、群 ↔ 任务反查 10min 正缓存 / 60s 负缓存）+ `task-question-inject`（question 路由 400 行状态机抽薄壳、群 / p2p / UI 复用）+ ask-inject 扩任务模式 + `settings.groupCollab` + 播报挂 action 完成唯一收口。
- **用户实测修复批**：① 分享第二次点击必挂「field validation failed」——根因 `listChatBotAppIds` 用了非法 `member_id_type=app_id` 且接口缺 scope，「事前检测 bot 在群」免审权限下不可行 → 整段删掉、改**事后判定**（发送失败按 230002 一族错误码映射 `bot_not_in_group`）；② 群内「推进」不带名默认顺推直接开跑改代码——用户拍板「每个人的 action 和顺序都不一样、必须能选」→ 改回 **action 选择卡**（数据源 = 推进弹窗同款、server 复算 `advance-options.ts`；pickId 占坑防同卡重复点击），「推进 <名字>」直推保留并扩到自定义 label / skill 名模糊匹配。

#### 七轮双模型交叉 review（同一族问题的五次投影 → 三次协议级收敛）

- **第一轮（fable-5、0 P0 / 3 P1 / 9 P2）**：群回复登记改 token 条件恢复（对齐 conditional-unset 铁律）；拍安全侧——**非属主群消息强制 question-only**；flush / 播报共享防重表（先占再发关死双卡窗口）、跨链答题同步摘走单投、autoBroadcast 只发已有群（不隐式建群）。
- **第二轮（P0×2 + P1×12）**：**P0-A 「只答疑」曾是假的**——`restrictToQuestion` 只剪了 ackContext 与 resume，有活会话时消息直接 `agent.send` 进属主全权限 agent → 改成一律不复用活会话；同族第二处：**chat 型任务没有受限通道 → 非属主普通文本直接拒**。**P0-B task 事件流把运行中的工具全渲染成「已中断」**（详情页漏传 `isRunning` → `runActive` 恒 false）→ 补传 + 改必填 prop + 源码契约测试盯住所有调用点。P1 十二条含：群昵称统一 `sanitizeGroupMemberName`（防伪造「任务所有者」抬头）、bind 抛错不再丢已建的群、群答题卡校验点击来源 chat、bot 身份不可用时设置页出红灯、skill 上限收进 `MAX_SKILL_REFS` 单一源、group-outbound 开关加 8s 缓存、播报给 ensure-share 加 `allowCreate:false` 治 TOCTOU、finalize 只扫事件流尾窗。
- **第三轮（P0×2 + P1×5，两份报告指向同一处：上一轮的修复没闭环）**：**P0-1 一次性答疑 agent 在活会话在场时静默让位 = 假 running + 消息黑洞**（交卷后会话是刻意保留的，而那恰是产物刚播报进群、同事最可能回话的窗口）；**P0-2 「受限答疑」agent 实际能改代码**（V0.13.x 把一次性 agent 放开成「小改动直接动手」，群非属主复用同一入口）。这两条催生了下一轮的架构级收敛。
- **第四轮（P0×3）→ 架构级收敛①：受限答疑与 task 运行状态机解耦**（三条 P0 同一根因——把「群里非属主的一句话」当成了这个 task 的一次 action run）：新增 `restricted-question.ts`，**不写 runStatus / 不占 runningTasks / 不进 agentSessions / 不动 action**；顶栏停止键那条核弹路径由此自然波及不到（`isStopButtonVisible` 抽成单一源）；收口收敛成幂等 `settle(ok, errorText?)`；prompt 换 `buildReadonlyUserMessage`（不再复用属主版那段「…修改要求才动手改…」自相矛盾的尾巴）；终态叫停 `cancelRestrictedQuestions` + 群侧串行闸 `hasRestrictedQuestionInFlight` 共用 task-stream 轻量表。
- **第四轮共识 P1 → 架构级收敛②：回群登记 token 化投递协议**（同族第三次冒头：登记是 task 级单格、没有「在等哪一轮 run」的身份）：登记绑 `runTag`（owner = null 单格 / restricted = 自己的 token、多条并存），攒回答与 flush **只认 `origin === runTag` 的那一路**；事件侧 `event / assistant_delta / done` 三种帧加可选 `origin`（只在 envelope、不落盘），旁路 run **永远**带 origin；新增纯 UI 帧 `restricted_run` 修「旁路工具块被渲染成已中断」。
- **第五轮（P1×2 + P2×4）→ 收口判据从「turn 结束」改成「action 落终态」**（同族第四次投影）：**P1-A 群内推进遇 `ask_user` → 群里收到假「产物」卡、真产物永久发不进群**（`done` 是 turn 级语义、artifact 还没写就被当成跑完，还顺手占死防重坑）→ advance 登记只在 action 落终态时 take，`running`（含等 ask 答案）原样挂着；终态无 artifact 按**文本**回旁白、绝不冒充产物卡；actionId 未补记时继续等、不退回 `task.currentActionId` 顶包。**P1-B chat 型任务 202 排队仍挂着登记** → 排队即摘、只回受理回执。P2 含：群答题卡点按钮答完也登记回群、旁路在飞的拒信独立文案、`hasGroupAdvanceReplyFor` 去掉 `!e.actionId` 宽判。
- **第六轮（P1×2）→ 架构级收敛③：推进登记的保活策略成文**（同族第五次投影：前几轮收敛了「谁能收走登记」，但「谁能**清掉**它」还散在几条清理链里）：**P1-1 死墙钟 TTL 会摘掉仍在跑的推进登记**（群里推进 → agent 中途 `ask_user` → 人隔夜才答，这段纯等待期一条事件都没有）→ 改成**租约 + 到期收口协议**（prune 对 advance 只把租约往后推一个巡检间隔、判定推给出向钩子 `reviewExpiredGroupAdvance`）；**P1-2 容量上限的裸 `shift()` 会挤掉在飞的推进** → 只丢非 advance 的最老那条。顺带 advance 收口的「peek → await → take」改按 **token** 摘。清理链口径统一成一张表，写进 `group-shared` 文件头与设计文档。
- **第七轮（终审）判可交付，列三条不挡交付的小口子 → 本轮清掉**：
  1. `restoreGroupReply` 是清理链口径表**外**的第四个改表点——放回 `previous` 时有 `Date.now() <= prev.expiresAt` 闸，能丢掉一条租约已过期的在飞 advance。改成 `advance` **无条件放回**（过期交给到期收口协议接手），并把这一行补进口径表（`group-shared` 文件头 + 设计文档两处同款）。
  2. **advance 覆盖 advance 仍是静默丢**：可达剧本不极端——advance#1 停在 `running` 等 `ask_user` 时 `runStatus` 已是 `awaiting_user`，`checkTaskAdvanceable` 与 `advanceTask` 都放行。顶掉本身是对的（群里要的是最新那轮），补的是回执：`group-route` 在 `advanceTask` **成功之后**给上一轮的发起人 @ 一句「上一轮推进已被新一轮取代…」（启动失败会 `restoreGroupReply` 原样放回、那就没被取代，所以绝不能提前发）；「推进结果回群」关掉时不发，与到期回执同口径。
  3. **到期回执没看桥接总开关**：钩子由 `hasGroupReplies` 那句同步预筛里的 prune 触发，而预筛排在 `handleGroupOutboundEvent` 的开关判定**之前** → `reviewExpiredGroupAdvance` 自己补一次 `isBridgeEnabledCached()`，判不过什么都不做（登记留着、不静默摘）。
- **遗留未做**（记账在此、不属于本批小修范围）：App 里答完群答题卡后，群里那张卡不置态（看着仍像待答）——p2p 卡片是同一个毛病（终态 patch 只发生在「从这张卡答」的分支里），要做得改 card-map 的键（`taskId+askId → cardId`）并在 ask 收口点统一 patch 两处卡片。

#### 输入体系重构：四处输入收敛成一套

- **起因**（用户原话）：「推进里的输入框应该和事件流上面的输入框交互保持一致，比如可以 /skill、也能引入文件」+「尽可能地提出公共的东西……chat 和 task 其实可以一样吧」+「答题卡回答框也一并升级」。
- **三层分层**（单一来源、以后加输入能力只改内核）：`rich-input.tsx` = 输入内核（Lexical + skill/file token + `/` skill 菜单 + `@` 文件菜单 + 图附件 + 目录 picker + 提交快捷键 + Esc Esc 清空 + ↑ 历史、三个 slot 给外壳插东西）／`conversation-composer.tsx` = 会话壳（原 `composer.tsx` 改名：拖柄高度记忆 / 未绑仓提示 / 排队条 / 工作目录行 / 发送键 / 停止键，chat 输入岛与 task 事件流输入条本就共用这一层、差异走 props）／`use-rich-input.ts` = 状态层（草稿 + slash + 图 + 路径附件 + 聚焦句柄 + `payload()` 四件套 + `reset()` + `bind`）。
- **四处接入**：event-stream（chat 输入岛）/ task-talk-composer（跟 AI 说）→ 会话壳；advance-dialog（推进指令、固定 4 行高）/ ask-user-inline（答题卡每题回答框、固定 3 行高）→ 只用内核。
- **后端贯通 `/skill`**（`@文件` 本就以原文内联进正文）：advance 链路 `POST /advance` 收 `skills` → `parseAndValidateSkills` → `AdvanceTaskInput.skillRefs` → `buildSkillDirective` → 拼进 `[NEXT_ACTION]` 载荷（续接 / 新 agent 两条路径都覆盖），**不进 `action.userInstruction`**（否则每条 action 历史都重复一段指引）；ask-reply 链路事件气泡仍存用户原答案、送 agent 的是 `skillDirective + replyText`（送达 / 唤醒 / 僵尸兜底三条路径同口径）。
- 顺带：`buildInputHistory` 挪到 `lib/composer-history.ts` + 新增 `buildActionInstructionHistory`（推进弹窗 ↑ 翻历次 action 指令）；`useSlashSkills` 加 `consumePending` 开关（同页第二个输入框不许抢跨页 pending skill handoff）；`view-memory` 草稿 scope 收成 `DraftScope` 联合类型。

#### 其它

- **团队库源仓迁移**：`wukong/wk-knowledgebase` → `wukong/wk-harness-platform`（旧路径 404）、默认分支走 `git ls-remote --symref` 探测（当前 `release/1.0`、**不是 main**，探不到才回退配置值）；`MIRROR_EXCLUDED_TOP_DIRS` 加 `harness-delivery-hub/`（交付平台服务端项目、1.2M / 176 文件 / 0 个 skill）；**`knowledge/` 整棵豁免敏感扫描**——机器镜像不是用户手写内容，高熵规则对 py 标识符 / XML 属性值 / 文档示例 URL 满屏误报会把镜像永久卡死，扫描只保留在真正的风险面（用户上传自管 skill）。
- **UI 修理**：事件流工具态（运行中的工具不再被 `coerceStaleRunningTools` 判成「已中断」）、停止键可见性单一源、滚动条布局抖动全局治理（`scrollbar-gutter: stable` 挂 `.overflow-y-auto` / `.overflow-auto` 工具类、新增滚动容器自动带治理）、选区浮动按钮抽公共件（`ui/selection-float.tsx`：产物「分享到群」与事件流「引用」共用一份定位 / 样式 / 防塌陷）。
- **门禁**：typecheck / lint 0 warning / vitest 全绿；并发与协议类新断言**逐条先对旧实现跑过、确认会红**才算数。用例总数以本地 / CI 实跑为准——不在文档里写死数字（写死必漂移）。

### 2026-07-24 日常任务 + 能力页分组 + 公司环境配置（company-env）（随 v1.5.0 发）

- **日常任务轻量模式**（源起用户「排查类 action 不对应任何飞书需求」）：新建表单顶部「需求任务 / 日常任务」二选 chip（看板预填入口不显示、恒需求）；日常任务 = 无 storyUrl——**不建 worktree 不建/切分支**（`resolveTaskIsolateWorktree` 强制原仓模式）、标题选填（`buildDefaultDailyTaskTitle`「日常 · 仓短名 · MM-DD HH:mm」）、列表/详情「日常」Badge、推进弹窗只显自定义组（wk/内置流程强依赖需求号进不来 = 风险源头消失）、prompt 注入轻量态声明（改文件可以、commit/push/建分支先问用户）；需求任务链接恢复必填（显式二分后无模糊态）。
- **能力页 action 分组**：列表按组分区（通用 / 团队 · wk 流程按 order / 自定义），嵌套 Reorder——组头拖拽换整组序 + 组内行拖拽照旧；组头「默认折叠」Switch（推进弹窗里生效）；拖组时全组瞬时收起（200ms 过渡曾致换位判定拿漂移坐标、「第一下拖不过去」——收起瞬时/恢复平滑/换位 150ms 三段不对称处理）；推进弹窗组头精致化（组语义图标 Zap/Users/Sparkles + 数量 badge + chevron 旋转 + grid-rows 高度动画）。
- **公司环境配置（company-env）全套**（源起把后端同事排查方法论做成共享 action、其工具 WuyaFlow 的数据源模型）：`settings.companyEnv`（服务器/PG/日志路径模板/XXL-Job/Nacos/ELK/HTTP API）——设置页「连接」尾部折叠小节表单（收起态状态摘要、PasswordInput 小眼睛、逐条列表替代 textarea）+ 导入/导出/预览模板（json 发同事一键导入）；**SDK local 无 env 透传** → 每次 Agent.create 前原子写 `<dataRoot>/company-env.json`（0600、`writePrivateFileAtomic`）、skill 脚本从固定路径读、密码不进 prompt/对话；**环境能力常驻声明**（`buildCompanyEnvBrief`、chat+task 注入「已配置哪些子系统、怎么用、禁止打印密码」）；HTTP API 认证三选（无/固定 Header/登录换 token）+ 自由 note（给 AI 的用法说明）；PG/XXL/Nacos「只读」Switch（默认开、声明里带 SELECT-only 等软约束）。
- **排查 skill 上共享库**：`skills/backend/service-trace-debug`（action-hub cacaee8）——同事五段式排查方法论（场景词宽搜代码→日志三段式 ls/宽搜/精读→只读查库→规则与时间线对齐→结构化输出、强制区分 Bug vs 按设计）+ 反模式清单 + 凭据铁律（禁 cat company-env.json、脚本进程内读、PGPASSWORD 进程内传）+ `read-log.sh`/`query-db.sh` 封装（零内置兜底、全部从配置读）。
- **修理**：上传/导入等 6 处「label 包 Checkbox 点行无效」收敛为 `CheckboxRow` 公共组件（base-ui checkbox 非原生 input、label 联动不生效——CDP 实测定位）；共享市场**增量新 skill 默认不装**（首次接入全装保留、`isFirstInit` 拆分）；团队库上传/镜像**敏感信息扫描闸**（五类模式、占位符豁免、命中阻断 + force 出口、snippet 脱敏）；导入失败必弹提示；feishu-bridge 两条 flaky 根治（测试隔离 + mock 真网、确认非生产去重窗口）。
- 记录：用户同事自建了同类工具 WuyaFlow（Windows、数据源模型可借鉴：stageKeywords 阶段默认指令、grill-me 高压澄清 skill）。

### 2026-07-23 自动更新体验重构（状态机 + 页面进度 + 端口占用/重复点击回归修复、随 v1.4.1 发）

- **背景（用户手机反馈三连）**：mac 点「新版本」没下载进度条、再点必弹「自动更新失败」、每次升级重启必弹「端口被占用」。排查结论：全是 `45eb485`（mac 延迟替换）回归——下载前移到发现新版时后台暂存（点徽标时已无下载可看、进度本来也只画在 Dock）、`installUpdateNow`/`applyStagedUpdate` 无安装互斥（二次点击吃空已被 rename 消费的暂存必炸）、「立即更新」走 `app.relaunch()+app.exit(0)` 而 **`app.exit` 不触发 `before-quit`**（唯一杀 server 的钩子被绕过 → 旧 server 孤儿占 8876 → 新实例必弹端口占用）。
- **主进程更新状态机**（`main.js` `updateState`：idle/available/downloading/ready/installing + percent/error、win/mac 统一语义）：`webContents.send("update-state")` 实时推 + `get-update-state` IPC 全量拉、替代旧 executeJavaScript 注入 `__appUpdateVersion`（时序竞态、带不了进度）。mac dmg 下载循环按整数百分点节流推进度；staging single-flight wrapper 统一置 ready / 失败回 available（installInFlight 持锁中跳过 ready、防闪帧）。
- **端口占用修复**：`applyStagedUpdate` relaunch 分支 exit 前 `await stopServer()`；win `before-quit` 改同步 `execFileSync taskkill /T /F`（连进程树、5s timeout 兜底）——`kill("SIGKILL")` 只杀单进程、SDK agent 孙进程留着继续占端口。
- **重复点击修复**：`installUpdateNow` 加 `installInFlight` 互斥、UpdateBadge downloading/installing 态 disabled；win `promptWinInstall` 抽出（「稍后」后再点徽标直接重弹确认、不重复下载）+ 自身单飞（downloadUpdate resolve 后锁已释放、弹窗还开着时二次进入会叠双弹窗）。
- **win 静默安装**：`quitAndInstall(true, true)`（`oneClick:false` 下不传 isSilent 会弹完整 NSIS 向导、与 electron-builder.yml「自更新走 /S」注释不符的存量 bug）；**不在 quitAndInstall 前杀 server**（蓝军 P0：`install()` 失败不退出时 app 变没后端的僵尸）、靠 before-quit 树杀；`error` 事件 installing 态回滚 quitting=false + phase→ready。
- **前端**：`update-badge.tsx` 纯状态驱动（「新版本 vX / 下载中 x% / 重启更新 vX / 更新中…」、ready 与 available 分文案 confirm）、先订阅 onState 再 getState（防旧快照倒退进度）；preload `__appUpdater` 桥扩展 install/getState/onState（install 替代 `app-update://` 伪协议、will-navigate 拦截保留兜底）；`window.__appUpdater`/`__appVersion` 全局类型收敛到 `src/lib/app-updater.ts`。手动「检查更新」mac 打包环境也触发后台暂存（对齐轮询）。
- 蓝军 review 两轮 + 终审「可合入」：一轮 1 P0（win 提前杀 server）+ 4 P1；二轮 4 P1（改盘/停服顺序、win installing 短路、quitting 回滚守卫、installing 期 staging 门闩）+ 验收揪出「旧 server 迟到 exit 误杀新 server」竞态 → `startServer` 世代守卫（exit/error handler `serverProc !== proc` 时只记日志）+ `stopServer` SIGKILL 后短等 1s 回收、`applyStagedUpdate` 失败恢复按 `hadRunningServer` 拉回 server。轮询/手动检查在 downloading/installing 中不打断状态机（下载 A 时发布 B 下轮自愈）。门禁 typecheck / lint / 1413 测试全绿。**win 真机未验**（mac 开发机）——发版后需 win 同事验证：静默安装不弹向导、升级重启无端口弹窗、任务栏+徽标进度。

### 2026-07-23 首包可靠性 + REQ-ID 无感注入 + 收尾修理批（随 v1.4.0 发）

> 详细内容见当日 HANDOFF 快照（迁移时保留原文于 git 历史 a0f0dc6）；要点：sdk-deadline 超时保护（create/resume 180s、send 120s、late 收尸）、假死 run 主动中止（instanceId CAS）、「session 关闭只能由当前持有者执行」协议收敛、发送后进度 info、依赖拷贝不挡首包（skipDepClone/deferDepClone）、REQ-ID 派生注入（story 号优先/REQ-TASK 兜底）、共享库 wk 壳 order 流程序 + placeholder 精简、事件流本地图片 rehype 改写、完整输出 callId 换行修复、ask_user 提问即收尾、停止键下移合并、SDK 1.0.24。

### 2026-07-22 团队库（组共享库 + 知识库镜像 + 市场模型）（随 v1.4.0 发）

- **背景**：用户下周部门分享、定位转向「推进式 AI 工作方式」；部门领导已有一套 harness（wk-knowledgebase：43 工程知识档案 + 53 个 Codex skill + wk:* 指令流 + python 门禁），Flowship 定位其「驾驶舱」。当天一整天与用户多轮拍板迭代出最终形态（详见 HANDOFF「当前架构快照 → 团队库」节）。
- **落地主链**：`team-library.ts`（clone/sync/上传/镜像/安装卸载、全局仓锁）+ `team-skill-states.ts`（安装态单一 owner 存储）+ skills-loader 第四源「team」（kbRoot 注入）+ custom-action-fs 派生共享 action（`team:<skill名>` 虚拟 def、写入口防护）+ 能力页 Skills 区双栏重构（5 项来源导航 + chip 分类过滤 + 搜索 + 市场行）+ 上传/安装 dialog 产品化（角色分类默认 userRole）。
- **当天关键拍板**（时序）：整库挂载替代单 skill 拉取（KB_ROOT 断链问题）→ 共享库对用户无感（地址内置、启动自动 sync）→ 知识库镜像解决同事无权限 → 上传被保护分支拒自动降级开 MR → 双库合一仓（action-hub：skills/ 角色分组 + knowledge/ 镜像）→ 开关模型三迭代（单总开关 → 双开关 → 市场安装/卸载 + 仅团队规范保留总开关）→ 内置/飞书 CLI 去开关（必备只读、disabledSkills 缩域到自管）→ 共享 action 派生化（消灭双份状态）→ **全量默认安装**（用户不动 = 全都有、对齐 Codex 心智、实测 ≈1.5 万 tokens 可接受）。
- **蓝军 review 一轮 12 项修复**：git 报错 token 脱敏（redactGitText）、认证改 inline credential helper + env（token 不进命令行/config/FETCH_HEAD）、settings 写穿防护、全局仓锁互斥、push 拒绝分类收窄、镜像大 push postBuffer 等。
- **收尾三件**（UI/展示）：共享来源的卸载按钮统一 PackageMinus（垃圾桶只给自建删除）；派生 team action 行加只读查看（`team-action-view-dialog.tsx`、Action 列表与安装 dialog 共用）；team skill / 派生 action 显示创建人（`team-skill-authors.ts`——共享库 git 历史首次引入 SKILL.md 的 author、HEAD 级 globalThis 缓存一次全量扫描）。
- **P0 实测教训**：team skill 禁用名单曾写进 settings.disabledSkills——client 设置保存链整写 config 把 server 追加的名单冲掉（两 writer 抢一字段）→ 收敛为独立存储 skill-states.json 单一 owner（呼应 07-19 所有权协议）。
- 远端仓：`frontend/infra/ai-flow-action-hub`（全组 63 人成员）；已推 9 个 wk:* action 壳（skills/common/）+ 知识库全量镜像（knowledge/、5.2M）。分享飞书文档：`docs/sharing-20260723.md`（含 Demo 脚本、延期至下周）。

### 2026-07-21 chat 消息流大重构（回复优先）+ 压缩改挂 SDK + 飞书完成通知（随 v1.4.0 发）

- **chat 信息架构重构（`docs/CHAT-REDESIGN.md`）**：事件流从「run log 平铺」改「回复优先、过程按需」——turn 内 thinking / 工具 / 中间旁白收进「工作过程」折叠组（`chat-turns.ts` 纯函数分组 + `work-group.tsx`；running 自动展开、完成自动收起、手动优先），正文（turn 末段 assistant）全宽平铺 15px；running 时 Composer 上方粘性 shimmer 状态行（`deriveActiveStatus` + `active-status-line.tsx`）；info 细线化。分页 prepend 差值与 items 共用 `buildStreamItems` 管线（跨页组合并不跳滚动）。task(log) 形态零变化。
- **砍自建上下文压缩、改挂 SDK 自带 summarization**：turn-ended usage 是 turn 内累计（官方确认不能当上下文大小、单 turn 实测 554 万 tokens）→ 26 万阈值频繁误触发。自动/手动 compact 全删（净 -1250 行）；`createSdkSummaryDeltaPublisher` 监听 `summary-completed` 落「SDK 已自动压缩」info。
- **工具事件双写去重 + 子代理卡重做**：SDK 对长 args 工具（task/edit）双发 running → 同 callId 只落盘一条 + 渲染层去重兜底；task args 短字段前置 + 截断 2000（model 徽标不再被吃）；子代理卡升级紫轨渐变迷你卡、产出 markdown 渲染。
- **飞书桥完成通知**：流式卡 finalize 后耗时 >30s 追发短文本（✅/🙋/❌）触发飞书推送——解决「切走后答完了不知道」（通知时机长在开始不在完成）。
- 教训入 rules：并行子代理任务书必须禁 git stash/checkout（本批事故：子代理 stash 骚操作弄丢并行改动、靠上下文重建）。

### 2026-07-19 并发收敛重构（chat 打磨验收链完结、未发版）

- **背景**：chat 打磨批次的验收由外部 AI 连审 21 轮、每轮 4-12 个并发/竞态 P1——根因是任务启动/接管、消息受理、删除证据、client 状态各自没有单一 owner 状态机、局部补丁组合爆炸。用户拍板停止打补丁、做收敛重构。
- **落地**：见 HANDOFF「当前架构快照 → 并发所有权与消息投递协议」一节（7 层协议：TaskOpHandle / MessageOperation aggregate / 共享 wire schema / 删除三态 / client 三轴格 join / watch 双计数 + established epoch / failpoint 测试法）。
- **验收**：终轮生产链探针全部反转、蓝军证伪通过；门禁 typecheck / lint 0 warning / 全量 113 文件 1019 项测试全绿 / build。review 过程文档已清理、注释已脱敏（轮次编号全部改为自解释描述）。

### 2026-07-17 v1.1.20 发版：agent-shell 三轮外审加固（跨 bundle 状态 + 预检前置 + PATH 顺序）

- **背景**：v1.1.19 的 Git Bash 候选修复经外部 AI（GPT-5.6）三轮代码复审、修掉 2 个 P1 + 1 个 P2；复审对照原始证据逐条核过（`docs/windows-slow-rca-2026-07-17.md` 含置信度修订）。
- **P1 跨 bundle 状态共享**：`ORIGINAL_SHELL`/`injectedBinDir` 原是 module-local，production build 里 instrumentation 与 settings route 是两份模块实例（复审用 `pnpm build` 实证）→ 关开关时 settings 实例把「已注入的 Git Bash」当原始值恢复、PATH 清理 noop。修：三样状态（originalShell+captured 布尔 / injectedBinDir / applyChain）合进 `__feAiFlowAgentShellStateV1__` 单一 globalThis 对象；原始 SHELL 首次 sync 时捕获一次、永不覆盖。配双模块实例回归测试（vi.resetModules + 两次动态 import、修复前红修复后绿）。
- **P1 预检前置**：旧序「注入 PATH+SHELL → await where 校验（5s 超时）→ 失败回滚」在校验窗口把临时环境暴露给并发创建的 agent。修：①绝对路径自检 → ②候选 PATH（不写 process.env、含模拟卸旧段）带候选 env 跑 `where bash` 链校验（SDK 同款 `/git.*bash/i`、防 WSL bash 抢位）→ ③全过才 `commitShellEnv` 同步一次性提交（无 await 夹缝）；任一预检失败环境从未被本次改动。apply 经 globalThis promise 链串行（启动 fire-and-forget 与设置 PUT 不交错）。
- **P2 PATH 顺序**：`includes` 判断改「首段判断」——目标 bin 在 PATH 后部时在首位新增一段（不动用户原有段）、只有真正新增才记 `injectedBinDir`、移除只删第一个匹配段；`pathSegmentEquals` 统一 Windows 语义比较（大小写不敏感 + 尾斜杠归一）。
- 全量 42 文件 468 测试全绿 + `pnpm build` 过；**Windows 真机 SDK smoke 仍未做**（mac mock 不能替代）——发版后需一台中招同事机器验证：开开关 → main.log shell 有 `phase=done status=success`、无 `Can't find Bash`。

### 2026-07-17 v1.1.19 发版：Windows Git Bash 卡死热修 + 全仓审查修复批

- **Windows「Agent shell 用 Git Bash」把 shell 彻底弄挂（v1.1.18 引入的线上事故、多个同事中招）**：v1.1.18 只写了 `process.env.SHELL`，但 SDK（1.0.23）选壳器和执行器是**两套独立逻辑**——选壳器 `vt()` 读 SHELL 命中 git-bash 就选 Bash 执行器（✅ 生效），但 Bash 执行器 `Ue()` 在 win32 下**根本不读 SHELL**、只在 `PATH` 里 `where bash` 找路径像 git-bash 的 bash。用户机器 PATH 只有 `Git\cmd`（装 Git 默认只加这个、里面没 bash.exe）→ 每条 shell 抛 `Can't find Bash` → 在 SDK async generator 里逃逸成 unhandledRejection（被 instrumentation 兜底进程不退）→ 工具调用永不结束 → agent 反复「shell 不可用/卡住」。诊断包 main.log 实锤：`SHELL → Git Bash` 后每条 `[perf-tool] tool=shell phase=start` 都无 `phase=done`、紧跟 `Error: Can't find Bash`；read/glob 正常。修法（`agent-shell.ts`）：开关开且探到 bash.exe 时**除写 SHELL 外把 `Git\bin` 前置注入 PATH**（让执行器 `where bash` 命中）+ 注入后跑 `bash -c echo __shell_ok__` **自检**、失败回滚 SHELL+PATH 退回 PowerShell（防「UI 说优化了、实际全挂」的假成功）；关开关/探测失败/自检失败按 `injectedBinDir` 精确卸载注入段、不碰 PATH 其它段；换 Git 安装路径先卸旧再注新。抽 `injectGitBashBinToPath`/`removeInjectedGitBashBinFromPath`/`verifyGitBashRunnable`/`syncAgentShellEnv` 可单测。
- **全仓代码审查修复批（安全 / 竞态 / 数据一致性）**：11 个子代理全仓审查后修的一批实锤问题——
  - **Electron 壳安全**：`will-navigate` 用严格 `new URL` 校验（protocol+hostname+port）替换 `startsWith(BASE_URL)`（防 `127.0.0.1:8876@evil` 等前缀绕过带 preload 进外部页）；去掉主窗 `data:` 放行；`window.open` 的 `openExternal` 补协议白名单（与 IPC 同源）；`await cleanupUpdateLeftovers` 消除与 update-pending marker 的启动竞态。
  - **运行时停止链**：`stopTaskAgent`/`finalizeTask` 收尾清粘性 `pendingStopRequests`（否则误杀下轮 oneshot 答疑）；chat `closeChatSession` 加 agentId 门控（对齐 task 侧、防切模型强清后旧 run 误关新会话）；`sendChatMessage` 校验后立即占 `runActive`（关 TOCTOU 并发双发）；停止孤儿 reap 改传 `getTaskWorkRepoPaths`（隔离 worktree 任务原先漏杀）。
  - **数据落盘**：`deleteTask` 持 `withTaskLock` + `appendEventLine` 去掉无条件 mkdir（防删后被并发写「复活」）；`writePrivateFileAtomic` 抽 `renameWithRetry` 补 Windows EPERM 重试；settings PUT 走 globalThis 写链串行 RMW（防并发丢更新）；mr-inbox-seen/ignored 写链挂 globalThis；`update-pending` 读 marker 只 ENOENT 放行、其它错误 fail-closed；custom-action ACTION.md 原子写。
  - **集成层**：`submit-mr-guard` remote 读不到改 fail-closed（防越权提 MR）；`git-remote` 正确解析 `ssh://`（带端口）；`closeOpenMR` 区分「确认没开」与查询失败（防解冲突后旧 MR 双开）；GitLab fetch 统一 30s 超时；meegle 身份缓存随登录/登出失效。
  - **API 路由**：chat-reply 改「确定送达后再落 user_reply」（409 不再假「已发送」）；skills POST 类型守卫；question 缺凭据 400 前不做 snapshot；watch-task SSE 挂 `req.signal` 清理 + `sentEventIds` 上限；local-image realpath 后再验扩展名。
  - **前端**：任务详情页切 id 竞态（routeIdRef 守卫、迟到 fetch/SSE 不覆盖当前任务）；事件上拉分页迟到回调串任务；mr-inbox refresh/setSeen 补 res.ok；MCP 开关连点串行化 + loading 用 LoadingState 不显假空态；一批 min-w-0 / 顶栏胶囊 `bg-selected` / edit-task-dialog `disablePointerDismissal` / 定时器卸载清理。
  - **共享 lib**：md-revision 三处（词级修订补 blockMarks、fingerprint 纳入 url/depth/ordered、相邻 list 插 HTML 注释分隔防块错位）；批次进度计入 `awaiting_ack`；path-utils UNC 双引号；local-store 浅拷贝/回滚/校验；`ACTION_LABEL` 双源收敛到 types.ts。
  - **action 闸门**：review/build 必备段正则改 `#{2,3}` 标题锚定（原被总评 bullet 架空）；checkDev 直推路径也读 artifact 验非空。
  - **shell 环境**：`hasShellBoost` 改匹配守卫本体（原只认 env 名子串、误判「已优化」）；login PATH 合并用 pinnedPrefixes 保 tools/bin 置顶；agent-shell 探测负缓存开关旁路。

### 2026-07-16 v1.1.18 发版：Windows「Agent shell 用 Git Bash」开关

- **背景**：同事 Windows 上 agent shell 持续挂死/输出为空（SDK PowerShell 执行器官方已认 bug、v1.1.16 调研段）。SDK 选壳逻辑优先读 `process.env.SHELL`、指向 git-bash 即改走 Bash 执行器（bundle 源码实锤）——做成设置页开关免每人手动配环境变量。**⚠️ 本版只写 SHELL 未补 PATH、引发 v1.1.19 热修的线上事故**（详见 HANDOFF v1.1.19 段）。
- **实现**（`agent-shell.ts`）：三层探测 `detectGitBashPath`（注册表 GitForWindows InstallPath → `where git.exe` + `deriveBashFromGitExe` 纯函数推导（cmd/bin/mingw64 三布局）→ 常规路径兜底、60s 缓存、子进程 5s 超时）；`applyAgentShellPreference` 按 settings 写/恢复 `process.env.SHELL`（模块加载时快照原值、关闭恢复、幂等）；调用点 = 启动 instrumentation + settings PUT 落盘后（拨开关即生效不用重启）。
- **设置链路**：`FeAiFlowSettings.agentShellGitBash`（默认 false）全链路；设置页偏好卡新 SettingRow**仅 win32 渲染**（探测到显示路径、没探测到开关 disabled +「未检测到 Git Bash」）；拨完刷新「当前 Agent shell」展示形成闭环。`saveFieldValue` 顺带改为返回 Promise<boolean>（调用方可等落盘后刷新）。

### 2026-07-16 v1.1.17 发版：后置检查 artifact 读取竞态修复

- **交卷/落盘竞态误报**（用户实测：ship 后置检查红条 ENOENT、但文件几百 ms 后就在、UI 正文正常）：事件流实锤 agent 把「最后一次写 artifact」和「submit_work 交卷」**同一秒并行发**（Cursor agent 支持同批并行工具调用、模型偶尔把收尾动作并发）——后置检查在 submit_work 到达瞬间读 artifact、写盘还在飞行中。修法：`action-checks.ts` 新增 `readArtifactWithRetry`（ENOENT 短退避 0.5/1/2/4s、最多等 ~7.5s；其它错误不重试照旧报）、plan/review/ship/custom/build 五处 artifact 读取全换——与 UI 侧 artifact 面板既有退避重试对齐。不走「prompt 教模型别并行发」路线（靠模型自觉不如 server 确定性兜底）。

### 2026-07-16 v1.1.16 发版：mac GUI PATH 补全 + Windows 慢 P0（埋点 + PowerShell 提速）+ 修复批

> Windows「执行过程慢」调研见 `docs/cursor-sdk-windows-performance-investigation-2026-07-16.md`（GPT-5.6 初查、主线对 SDK 1.0.23 bundle 逐条核实：Windows 默认 PowerShell 执行器、每条命令冷启动 + 不带 -NoProfile 全量重跑 Profile + 状态 dump 逐环境变量 Add-Content 的 IO 风暴、5s close 兜底、CURSOR_AGENT=1 注入实锤）。强制 Git Bash（设 SHELL 可切）留待埋点数据支撑后再议。

- **mac GUI 启动 PATH 补全**（`login-shell-path.ts`、用户实测 v1.1.15 预览 `yarn: command not found` 根因）：Dock / 自更新重启拉起的 app 继承 launchd 精简 PATH（无 nvm/homebrew/yarn）——启动时异步跑登录 shell（`$SHELL -ilc` + marker 夹取）拿真实 PATH 合并进 `process.env.PATH`（去重保序、失败/超时 10s 保持原值）；tools/bin 注入保持立即执行不等探测（review 揪出的竞态）。仅 darwin（Windows GUI 本来继承完整用户环境）。
- **SDK run 性能埋点**（`run-perf.ts`、Windows 慢定责用）：消费 SDK 1.0.23 `onDelta/onStep`——tool started/completed 壁钟耗时 + shell `executionTime`、thinking 间隙/时长、step 耗时、turn token 用量（含 cache 读写）、run id / requestId；MCP 工具归一 `mcp:<server>:<tool>`；只记元数据不记内容；全部 9 个 `agent.send` 调用点接入（task 首轮/续接/交卷追问/ask 回复/问一问/重连 + chat 首轮/续聊/重连、各带 runKind）、回调全包 try/catch 零控制流改动。
- **Agent shell 提速补 PowerShell**（`shell-boost.ts`）：Windows 探测/注入扩展到 PowerShell Profile 4 路径（5.1 / 7+ / 各自 OneDrive 变体、守卫 `if ($env:CURSOR_AGENT -eq "1") { return }`）+ 补 `.bash_profile`（mac/win、login shell 可能不 source .bashrc）；设置页显示「当前 Agent shell：PowerShell/Git Bash/zsh/bash」（`detectAgentShellKind` 复刻 SDK 选壳逻辑简版）；「无需优化」误导文案改中性「未检测到 shell 配置文件、无可注入项」。
- **收件箱「全部已读」**：头部按钮（有未读才显示、完整面板才出、不弹确认）；`/api/mr-inbox/seen` 支持批量 `{ urls, seen }`（`setMrInboxSeenMany` 一次读写盘）、URL 归一抽 `normalizeInboxSeenUrl` 单一源。
- **修复批（用户实测）**：
  - **划除死胡同**：等待回复态（awaiting_user）划除 awaiting_ack action 被 409「请先停止」、但该态顶栏没有停止按钮——/stop 收尾逻辑抽共享 `stop-task.ts:stopTaskAgent`、划除时自动停止收尾（关会话/清 ask/标 cancelled/回 idle、事件文案区分「划除时自动停止」）；agent 真在跑（running）仍 409。
  - **小恐龙吞系统快捷键**：全局键盘监听只看 `e.key`、Cmd+W 的 `w` 命中跳跃键被 preventDefault——带修饰键（Cmd/Ctrl/Alt）组合一律放行（Windows Ctrl 系同理）。
  - **meegle 安装位置写进 prompt**：agent shell PATH 被登录壳/沙箱重置时 `meegle` 报 command not found、agent 会去 app bundle 瞎翻——`buildGitlabAccessDirective` 注入真实绝对路径（`<dataRoot>/tools/bin`）+「找不到就用绝对路径」（task + chat 两链路共用）。

### 2026-07-16 v1.1.15 发版：改bug 流程 v2 + 待回归合并按钮 + 按仓多预览位 + 修复批

> 方案备忘见 `docs/proposal-fix-bug-flow-2026-07-16.md`（收件箱完整页 / 飞书全景页 / glab CLI 留到下一轮）。

- **改bug skill v2**（`preset-skill-fix-bug.ts`）：新流程 = 疑问门（拉详情先自查、有疑问 `ask_user`）→ 复现 / 最小修复 / 自检 → 验收门（`ask_user` 请用户确认、有问题循环改）→ 收尾问「要不要建 MR + 流转 RESOLVED」（要则 push → `submit_mr` 到测试分支 → MR 链接只评论 **bug 工作项** → 流转；不要只写 artifact）。旧出厂原文保留为 `LEGACY_V1`：启动时磁盘内容 trim 精确相等才一次性升级（用户改过不动、幂等、`preset-actions.maybeUpgradeFixBugSkillContent`）；`chat-mcp.ts` submit_mr describe 同步对齐（ship / 改bug 提测 → 测试分支、不探 origin/HEAD）。
- **待回归 bug+MR 一体（合并按钮）**：扫描器待回归组逐 bug 拉评论抠最新 MR（`pickLatestMrUrlFromComments`、复用 `extractMrUrlsFromText`）、有 gitToken 补 GitLab 详情（merged/closed 当无关联）；行内 MR 状态 chip（与待测组共用 `MrStatusChip`）+「打开 MR」常驻 + 可合时「合并」按钮（与通过/不通过相邻、语义独立、confirm 二次确认）；合并成功待测组整条剔除、bug 行只剥 MR 字段（合并≠回归通过、`stripBugMrFields` 共享单一源）；新增「近期变更补丁」`recentMutations`（10 分钟 TTL）——防扫描 in-flight 期间的合并 / 流转被完成后的整表写回覆盖复活。
- **按仓多预览位**（`preview-manager.ts`）：单 slot → `Map<repoPath, slot>`——不同仓可同时各跑一个 dev server、同仓仍单位（再起顶掉、toast 提示）；pidfile 数组化（旧单对象格式兼容读、按仓杀残留、exit 回调清理进全局串行队列防读改写交错）；`/api/preview` GET 返 `slots` 数组、DELETE 带 repoPath 停单仓 / 不带全停；删任务 / 终结任务改 `stopPreviewsForTask`（修旧窄语义「只停恰好是当前位的」）；修旧 bug「一仓预览中另一仓预览按钮消失」。
- **修复批（用户实测）**：
  - **预览 dev server 被 app 的 PORT 环境变量劫持**（实锤：命令 `--port=8888` 实跑 8877）：壳给内置 Next server 注入的 `PORT=8876` 原封漏给 dev server、umi/webpack 优先读 env 顶掉 `--port`、8876 被 app 自己占着再自动 +1 → 全落 8877。spawn 前剔 `PORT` / `HOSTNAME`。
  - **「产物已生成」重复弹**：从设置页返回 remount 后把存量产物误判「从无到有」——基线 ref 三态化（null = 初始加载未出结果）、remount 时产物已在则静默显示产物视图、只有挂载后亲眼看到的无→有才 toast。
  - **复制路径 shell 引号化**（`shellQuotePath`）：worktree 在 `Application Support`（带空格）下、裸粘 `cd` 拆参——POSIX 单引号 + `'\''` 转义、Windows 盘符带空格双引号、纯安全字符原样。
- 测试：`pickLatestMrUrlFromComments` / `shellQuotePath` / preview-manager 按仓多位（同仓顶掉、异仓并行）三份补齐、全量 387 用例过。

### 2026-07-15 v1.1.14 发版：改bug 走深链推进弹窗 + 更新链重定向安全 + review 修复批

> 用户拍板「改bug 就和推进普通 action 一样」；本批含两轮子代理 review（4+2 个 grok 审查 agent）揪出的 P1 修复。

- **改bug 深链化（替代 2026-07-14「点按钮即确认直接 POST advance」）**：收件箱「改bug」→ 任务页深链 `?advance=fix-bug&bugTitle&bugUrl&storyName` → 打开推进弹窗、指令框预填 bug 事实信息（标题/链接/关联需求，**不带行为约束句**——复现/修复/HITL 流转的约束全在 fix-bug skill 里）、预选出厂「改bug」action、用户确认后启动。`fix-bug-advance.ts` 职责收窄为「查预置可用 + confirm 重建」；服务端零特殊分支、运行链路与普通 custom action 完全一致。
- **深链防弹（review 揪出）**：一次性消费标记（token=`id|query`、防 replace 清参前 effect 重跑重开弹窗冲掉草稿；URL 无参时复位、同 bug 可再次深链）；与 canAdvance 口径对齐（running / merged / abandoned 不开弹窗、各有 toast、深链不能绕过叠跑推进）；推进成功显式清预填（程序化关弹窗不触发 onOpenChange）。
- **推进弹窗选中保护**：`userTouchedActionRef`——用户手点过 action chip 后、迟到的自定义列表请求不再把选中盖回预选。
- **收件箱流转下拉修复**：请求代数 `transitionsReqIdRef` 防竞态（状态变化作废 in-flight、过期响应丢弃）；失败保持 `transitions===null` 可重开重试（原 `[]` 会被守卫当已加载卡死）；菜单开着时状态变化立即按新状态重拉（防空白菜单）。
- **mac 更新链重定向安全**：`fetchLatestVersion` 改 `redirect:"follow"` 从最终 URL 抠 tag（修 07-15 仓库改名事故——旧 `redirect:"manual"` 只读第一跳、改名重定向不含 /tag/ 导致存量客户端更新链断）+ 补 15s 超时与 `res.ok`。⚠️ 只保护装了本版的客户端：改名 Flowship 须等全员升到 ≥1.1.14 再执行；README / publish.repo 保持 fe-ai-flow。
- **prompt 与 runtime 文案统一**：prompts/ 全量去「emit assistant_message」教法改「直接回复」（防 agent 把事件名当工具调）；`chat-pending.ts`〈产出审阅中〉注入、`chat-mcp.ts` 交卷/提测礼仪、`task-prompts.ts` 唤醒插话同步改词（〈产出审阅中〉字面量契约保留）。
- 另：MCP 探测 fail 缓存拉到 5 分钟（与 ok 同、注释写明 401 场景权衡）；设置页 shell 提速卡「无需优化」态；一批过时注释校正（收件箱直推说明 / advance-dialog「不接外部 prefill」/ providers 轮询 10→5 分钟）。

### 2026-07-15 v1.1.13 发版：Agent shell 提速一键优化

> 背景：调研「SDK 比 IDE 慢」——Cursor 官方论坛已确认的性能 bug（agent shell 每条命令「快照恢复→执行→重新序列化 shell 状态」、rc 加载的重型工具函数表让序列化滚雪球、同会话越用越慢直至挂死；官方缓解 = rc 顶部加 `COMPOSER_NO_INTERACTION` 守卫跳过重型初始化）。本机实测：zsh -il 启动 3.0s→1.0s、函数表 -68%；用户今早真实任务实锤退化曲线（10 点 shell 中位 0.56s → 11 点中位 6.18s/p90 84.9s）。出处：forum.cursor.com/t/agent-shell-gets-progressively-slower-then-eventually-hangs/158535（Cursor 员工确认已立项、尚未发布修复）。

- **设置页偏好卡「Agent shell 提速」**：挂载探测各目标 rc（darwin/linux: ~/.zshrc + ~/.bashrc；win32: Git Bash ~/.bashrc；PowerShell 无官方守卫机制不处理）——已存在的 rc 全部含守卫 → 显「已优化 ✓」；否则「一键优化」按钮 → `POST /api/system/shell-boost` 顶部注入守卫两行（注释 + `[[ "$COMPOSER_NO_INTERACTION" == "1" ]] && return`）。
- **安全三件套**：写前备份 `<file>.bak-YYYYMMDD`（已有不覆盖）、幂等（已含守卫跳过）、保留原文件 mode + tmp/rename 原子写；rc 不存在**不创建**（没 rc 就没重型加载、注入无意义）。
- 实现：`src/lib/server/shell-boost.ts`（探测/注入纯逻辑可测、4 断言单测）+ `api/system/shell-boost` route（GET 探测 / POST 注入）。
- 生效范围：新建的 agent 会话；对 rc 干净的用户无感、对装 oh-my-zsh/nvm/rvm 的用户每条 shell 快约 2 秒且防滚雪球挂死。

### 2026-07-15 v1.1.12 发版：停止竞态修复 + 预置重建防弹化 + 恐龙快跑等待视图 + 仓库改名

> v1.1.11 发出当天下午按用户实测反馈继续打磨的一批。全程 grok 子代理实施、主线验收。

- **停止竞态修复（线上实锤）**：推进后 4~8 秒启动窗口（Agent.create→首条 send 返回前、runningTasks 未注册）内点「停止」会失效——状态标了 cancelled/idle 但 agent 照跑到自然结束（实测白跑 6 分钟、写代码类 action 会在「已停止」假象下继续改代码）。修法：进程级 `pendingStopRequests` 标记（task-stream globalThis V5）——cancelTaskRun 无 run 记录时置标记；启动链四个检查点（create 后 / resume 后 / send 拿到 run 后 / 消费循环入口）命中即 `applyPendingStopIfRequested`（run.cancel + 关会话 + 与正常停止一致收尾、写「停止请求已生效」事件）；新推进/唤醒前清标记防误杀；问一问路径单独分支（只取消 run 不动 action）。
- **预置重建防弹化（同事诊断日志实锤的死循环）**：旧重建判 skill 存在用「目录存在」、点「改bug」检查用「skill 列表可见」——用户改坏 fix-bug 目录（改 frontmatter name / 删 SKILL.md 留目录）后重建永远无效。拍板原则「**用户可以随便删/改、重建必须总能恢复可用**」：重建判定与点击检查统一口径（skill 按列表可见判、不可见就覆盖写模板；action 按「存在+非旧格式+有挂载+挂载 skill 可见」四条判、不满足整体写回出厂壳）；点击检查改看 **action 实际挂载的 skill**（挂用户自定义 skill 也算可用——把 builtin-fix-bug 的挂载换成自己的 skill 即可让收件箱一键改bug跑自定义流程）；重建确认弹窗文案改为「恢复出厂版本（覆盖对该 action 的修改）」。
- **恐龙快跑等待视图（用户拍板「等推进无聊、左侧放个游戏当 loading」）**：GameKit UI 的 dino-runner（shadcn registry 单文件、吸主题色）装到 `src/components/games/`；artifact 面板 toolbar 左侧加「产物 / 等待」视图切换——当前 action 运行中且无产物自动进游戏且**自动开跑**（autoStart、不用先按键）；产物到达的切回策略：没在局中直接自动切回产物、局中不打断（toast 带「立即查看」、Game over 后停 1.5s 自动切回、手动切走则取消）。打磨三轮：主角改像素 T-Rex 剪影 + 障碍改仙人掌（fillRect 点阵、物理零改动）、去容器边框/焦点环与面板融合、`captureGlobalKeys` 全局按键（输入框豁免、切走视图即卸载）。
- **收件箱「忽略」**：三组条目操作区加「忽略」（EyeOff、二次确认、destructive）——落盘 `mr-inbox-ignored.json`（与 seen 同骨架：canonical 归一 key、promise chain 写互斥、原子写、90 天剪枝）、GET /api/mr-inbox 在 join seen 同层过滤 + 忽略时双剔缓存、角标未读数自然不计；「不需要自己处理的条目」从此可清走。
- **分支模板占位符校验（同事 `{yyMMdd}` 事故沉淀）**：`findUnknownPlaceholders`（合法 = storyId / taskTitle / username（废弃放行）/ date:FORMAT）、设置页全局模板 + per-repo 模板失焦保存时拦未知占位符 toast 报正确写法、不落盘——从源头堵住「字面花括号分支名」。
- **仓库改名 fe-ai-flow → Flowship**（github.com/jianger666/Flowship）：GitHub 旧名自动重定向、存量 mac/win 自更新链不受影响；壳内 3 处 URL + electron-builder publish.repo + README 已改；appId / 安装包文件名 / 数据目录名不动（改了断更新链/丢数据）；⚠️ 永远别再建名为 fe-ai-flow 的新仓（顶掉重定向）。（后记：改名当天暴露 mac 更新链 `redirect:"manual"` 抠不到改名重定向后的 tag、存量客户端更新断——仓名已回滚 fe-ai-flow，重定向安全修复随 v1.1.14 发、等全员升级后再改名，见 v1.1.14 段。）
- 另：设置页「返回 + 标题」sticky 浮顶（长页滚到底也能回去、锚点偏移同步调）；自动更新「发现新版本」弹窗静默化与删 skill 同步删挂载 action（随 v1.1.11 尾批已发、记账归上段）。

### 2026-07-14~15 v1.1.11 发版：提测收件箱一~三期落地 + 默认空间 + 改bug 闭环打磨

> 方案设计见下段（07-14 下午拍板）；本段记落地与 07-15 当天按用户实测反馈的打磨。全程 grok 子代理实施、主线验收。

- **收件箱一~三期落地**：顶栏铃铛三分组（待测 MR / 我的 BUG / 待回归）——server 扫描器 `mr-inbox-scanner.ts`（角色分流：fe/be 只扫我的 BUG、qa 扫待测 MR+待回归、未设全扫；10 分钟结果缓存 + single-flight）、已读标记 `mr-inbox-seen.ts`（90 天自动清）、Dock 角标 + 增量系统通知（`use-mr-inbox.tsx` 全局 store）、MR 直接合并、回归通过/打回流转（`bug-transition` route、必填字段盖不住降级 409 + 去飞书）、我的 BUG「改bug」直推（同 story 开发中任务直接推进；无任务 → 引导新建任务预填 bug 上下文、`/workitems/new?fixBug=1` 引流、创建后自动推进）。
- **两处漏扫根因修复**：① MQL 响应 value 按 value_type 包壳、旧代码当裸值解析 → 状态全空被过滤（`readMoqlFieldValue` 解壳）；② `buildStoryUrlFromBug` 调用方/单测都在但实现没落盘（07-15 晨 typecheck 抓到、补齐）。
- **默认飞书空间（07-15 用户拍板）**：`settings.meegleProject`（硬编码悟空产研默认、历史用户零迁移自动回落 `DEFAULT_MEEGLE_PROJECT`）；设置页飞书连接卡登录后出「默认空间」下拉；**工作台看板空间切换彻底删除**（`SPACE_KEY` localStorage 退役）、看板/收件箱都只作用于默认空间——bug 扫描 12 次 MQL→1 次（~15s→~2s）；settings PUT 检测 key 变更即作废收件箱缓存。
- **我的 BUG 就地切状态**：状态 chip 改可点下拉（懒加载 `bug-transitions` API 拉可流转项、选中即流转、`bug-transition` 加 `action:"transition"` 分支）；chip 控件化（边框 + chevron + hover）、与待回归纯展示 chip 区分；行布局 chip 靠右、标题链接点击区收窄到文字。
- **改bug 预置自建化 + 自愈**：fix-bug skill 从仓库内置改为启动写入 `<dataRoot>/skills/`（模板 `preset-skill-fix-bug.ts`、可删可编辑、删过不重装、与 action 记账独立）；用户可见文案统一「改bug」（已装 action label 一次性校正、常量 id 不变）；点「改bug」时 action/skill 任一缺失 → 弹「重建预置」确认、重装缺失部分后继续推进（替代旧深链降级）；删 action 确认加「同时删除 skill」勾选（`confirmWithCheckbox`）；删 skill 有挂载 action → 确认文案点名并同步删。
- **自动更新静默化（07-15 用户拍板「一直弹烦了」）**：去掉「发现新版本」原生弹窗、只静默点亮右上角徽标；mac 后台下载暂存 / 退出自动套用 / 点徽标秒装不变；验签失败降级弹窗保留（fail-closed）。
- 发版插曲：CI 首跑失败——07-14 安全批把验签改 fail-closed、但 `UPDATE_MANIFEST_PRIVATE_KEY` secret 从没配过（当日私钥没存、不可找回）。重生成密钥对（私钥落 `~/.secrets/` + 写入 GitHub secret、新公钥入库）、本地签名验签闭环验证后删 draft 重打 tag、二次 CI success。

### 2026-07-14 下午：「提测收件箱」方案拍板（已随 v1.1.11 落地）

> 背景：Meegle 评论 @ 通知的服务端回归仍未修（本日实测：CLI/MCP 同后端、lark_user_id 体系 `cross tenant` 封死、user_key 体系 API 收下但私信不发；评论 HTML 注释会被服务端剥掉、藏结构化标记不可行）。用户拍板：不做 bot IM 绕行、做 app 内拉取式收件箱。

- **数据链**：QA 的 Flowship 扫「自己参与的工作项」中**节点『测试』未完成**的（用户修正：不看前置节点、只看测试节点没完成；`workflow get-node` 查节点状态——注意旧 `fetchWorkitemNodes` 已随 D1 死代码删除、开发时从 git 历史参考重写）→ 逐项拉评论（meegle `comment list`、串行队列）→ **MR 链接正则识别 + URL 去重**（评论可被编辑、链接即主数据、被删=撤回提测；不依赖隐藏标记）。
- **UI**：全局收件箱主入口（顶栏 badge + 面板：工作项名 + MR 标题/提测描述 + 冲突/可合状态 + 已读/看详情/**直接合并**——QA 也配 GitLab token、走现成 gitlab-client）；绑同 story URL 的任务详情页就地挂提醒条（同一份数据与面板组件）。
- **存储**：扫描结果不落盘（派生、每轮重建）；只落「已读标记」小 JSON（MR URL → 时间）、**超 90 天自动删**（唯一清理规则、用户拍板其它都不要）。
- **扫描频率**：前台每 10 分钟一轮 + 启动/唤醒立即扫 + 收件箱与任务内提醒条都带手动刷新按钮 + 看板刷新顺带；后台/最小化不扫（省 meegle 串行队列容量）。节点状态短 TTL 缓存。
- **开发角色扫 bug（已拍板 B 方案）**：bug 是独立工作项类型（`/wk-dm/bug/detail/<id>`、样本 7042596005）、扫描键 = **「经办人」= 当前登录人 + 状态未关闭**（从 bug 侧直查、不再要求 story 节点时机条件——用户认可「直查更合理」）、**「关联产品需求」字段**对应回本地任务的 story。处理链：收件箱「去修」→ 同 story 有活任务就**直接推进（不弹推进弹窗——点按钮即确认、用户拍板）**：预置修 BUG action + bug 上下文做指令 + 任务上次模型、成功跳任务页；预置 action 被删则降级弹推进弹窗预填；任务 running 则提示等待；**找不到对应任务只提示「找不到对应任务、请确认」不建新的**（用户拍板）→ action 用**出厂预置「修 BUG」custom action 模板**（先复现再修、修完用 meegle CLI 在 bug 工作项回填评论；**流转状态必须 ask_user 问用户确认、AI 不得自行流转**）——不进 ActionType 枚举、用户可改可删。meegle 查询链（bug 类型 api_name / MQL 按经办人过滤 / 状态枚举）调研中。
- **测试角色扫「待回归 bug」（已拍板）**：开发修完流转 resolved 后、测试侧收件箱加「待回归」分组（resolved 且与我相关的 bug）；回归验证本身是人工操作业务系统、不上 AI action；**收件箱条目上直接给「通过 / 不通过」流转按钮**——通过 = 流转 CLOSED、一键；不通过 = 填原因 → 流转回 OPEN + 评论原因；技术走 meegle `workflow transition-state`（bug 是状态流工作项、`list-state-transitions` 查可流转项、`list-state-required` 查必填字段、有必填字段降级跳飞书处理）。用户点按钮即 HITL 确认。**产品目标：日常操作全部 app 内闭环、不再跳飞书项目**（用户拍板）；唯一例外 = 测试建 bug——那是测试自己写 custom action 的事、平台不内置（平台只内置他们自己做不了的收件箱基建）。
- **收件箱展示语义**：已读**不消失**——列表展示全部有效条目（未读高亮、badge 只计未读）、条目只在自身失效时移出（MR 已合并/关闭、bug 已关闭）；已读标记只负责消红点、不是删除。
- **注意力机制（已拍板、三期）**：① **app 图标角标** = 收件箱未处理数（mac `app.setBadgeCount` Dock 角标、Windows `setOverlayIcon` 任务栏覆盖图标——两端都要、「一定要让用户注意到」）；② **新待处理事务出现时发系统通知**（复用现有 task-attention-watcher 通知链路、renderer diff 新旧未读条目触发）。依赖二期的未读数结构、二期完工后做。

### 2026-07-14：双 AI review 修复日——安全/一致性收口 + 三项产品退役 + 大扫除

> 背景：GPT-5.6 出了两份 review（全面 review + 语义僵尸审计）、逐条核验属实后按用户拍板分批修完；全程 grok 子代理实施、主线验收。

- **安全批（P0）**：mac 自更新验签 **fail-closed**——Ed25519 公钥单一源 `electron-app/update-manifest-public-key.pem`（壳 + CI `verify-update-manifest.mjs` 共用）、缺公钥/缺 manifest/验签失败/hash 不符一律拒装降级开下载页；CI 无私钥 secret（`UPDATE_MANIFEST_PRIVATE_KEY`）直接红。秘密文件权限：config.json / mcp-oauth 写入即 0600（目录 0700、tmp+rename 原子、`data-root.ts: writePrivateFileAtomic`）+ 启动幂等迁移；OAuth 读改写加 per-server 互斥。
- **数据一致性批（P1）**：SSE 建连改「先订阅→再快照→去重回放」封死丢事件窗口；settings 读取三态分流（missing/error/ok、损坏先备份 `config.json.corrupt-<ts>` 再报 500、不再被当首次安装覆盖）+ 客户端 init 失败闸门（拒整对象 PUT）；附件绝对路径校验改判原始串（`isAbsolutePathLike`、原 resolve 后恒真）；答题卡超时解锁 abort 旧请求；问类插话假红点（revisions 展示层滤相同尾部快照）。
- **事件存储真分页（P1-02）**：`readEventsTail`（尾部反向块读）/ `readEventsBefore`（cursor 流式扫）+ `getTaskWithTailEvents`——`GET ?tail=` 与 watch-task bootstrap 不再全量读；10 万条基准 70ms→1.2ms（58×）；tail≤1000 / page≤500 服务端 clamp；runner/诊断等仍走全量 `getTask`。
- **三项产品退役（用户拍板）**：① **TaskRole 彻底删除**——`Task.role` 全链清除（类型/UI/PATCH/prompt `{{role}}` 占位/热更快照/LastLaunch 残留）、角色语义只剩设置页 `userRole`（「发起人」行注入）；② **learn action 退役**（颗粒度不可控、要沉淀自己写 custom action）——历史 learn 记录读盘放行（zod type 收字符串）+ 展示查表 miss 回退原始 type；③ **settings.gitHost 隐藏覆盖退役**——host 一律按任务仓 remote 现推（`resolveEffectiveGitHost(repoPaths)`）、多实例不一致 fail-fast。
- **chat 模式放开 ask_user 答题卡**：删三层禁用（MCP describe / chat prompt / notifier 降级）、chat notifier 写真 `ask_user_request`、ask-reply 在 `mode===chat` 走 `deliverChatAskReply`（send / resume / 新会话）；ask_user 工具描述减量 ~60%。
- **限时兼容收口（M）**：settings localStorage 迁移链退役（超期半月、cache 以 DEFAULT_SETTINGS 起步、启动清旧 key）；历史 task `repoBranchTemplates` 的 `{username}` 残留启动幂等清除（`migrate-username-templates.ts`）；删 custom action 同步清 actionLayout 残留 id。
- **死代码大扫除（D）+ 漂移修正（P）**：删 meegle 旧看板链（normalizeWorkitem 等 9 符号）、AiStatusBadge、`action_failed` EventKind、POST events 路由、GET /api/settings 脱敏口、`GitBranchInfo.checkedOut/createdAt`、`MRRecord.mergedAt/createdByActionId`、6 个死 helper、3 个死依赖（react-markdown / @types/mdast / classic-level、按删依赖三件套清 lockfile）；conditional unset 重新接线（`registerSessionBridges` create 失败路径改 `unsetChat*If`、修 force-new race）；action-review/build prompt 旧 ack·CheckRun 语言、context-docs skill 续接承诺、若干退役注释全部对齐现协议。
- **过期 skill 重写**：chat-attachments（附件标记由服务端拼进用户消息、非 wait 返回值）+ context-docs-handler（V0.6 action 模型）；rules 三处过期修正；README 按现状重写（86 行、git 必需 / 出网边界诚实版 / 五项就绪清单）。
- 另：设置页存储列表定宽列对齐 + GB 不拆行、仓库块 grid min-width 溢出修复（`*:min-w-0`）、任务工作区操作条按仓分组（每仓 IDE/复制路径/预览一组、任务文件夹置末）、markdown 表格列宽自适应（cell `overflow-wrap:anywhere`、Playwright 实测定稿）。

### 2026-07-13 深夜 v1.1.10 发版：产出解耦——任务 workspace + 脚本仓标注 + 任务文件夹入口（用户明确授权发版、grok 子代理 review 无 P0）

- **背景（用户复盘设计）**：测试建任务挂前后端只读仓 + 自定义「写测试脚本」action 时、脚本没有合法落点——「仓库挂载」和「产出去处」耦合太死。拍板解法：① 每个 task 一个专属可写 workspace（产出兜底、跟仓库选择解耦）② 仓库可标「脚本仓」（纯性质提示、AI 看仓内约定自己落）——两层提示词**独立注入不做组合逻辑**（用户拍板「更解耦」、只读×脚本仓组合让 AI 自行推导）。
- **任务 workspace 目录**：`<dataRoot>/tasks/<id>/workspace/`（`WORKSPACE_DIR` + `getTaskWorkspaceDir`）——createTask 创建（chat 不建、best-effort）、`ensureWorkspaceReady` 起 agent 前兜底 mkdir（老任务/手删自愈）、随任务目录整体删除；`_super.md` 新增「任务工作目录」段（`{{taskWorkspaceDir}}` 绝对路径 + 「非 artifact 文件没明确去处写这里、artifact 里列产出绝对路径」）、占位符对账测试同步。
- **脚本仓标注（scriptRepo）**：`RepoConfig.scriptRepo` Switch（设置页仓库行、与只读并排、tooltip 讲清正交语义）→ 三写点快照 `task.scriptRepoPaths`（createTask / addRepoPaths / setTaskRepoPaths、`snapshotRepoFlagPaths` 一次读 settings 算只读+脚本两份）；**纯提示性**：不影响 worktree 隔离/门禁/检测——prompt 分支配置段行尾标 📜 + 独立一行「往里新建文件前先看仓内 README/AGENTS.md 约定、没有就自行合理组织」（`renderScriptRepoDirective`、chat 同注入）；任务头部仓库行挂 ScrollText icon（对称 🔒 Lock）。
- **「任务文件夹」按钮**（用户：想看 workspace / artifact 这批文件）：`Task.taskDirPath` 计算字段（hydrateTask 算、不落盘——dataRoot 只有 server 知道）→ WorkspaceActions 新按钮走 ide-open 通道（cursor:// 新窗口 / JetBrains 后端 spawn）打开 `tasks/<id>/`；顺带重构 early return——无仓任务也能显示该按钮。
- **顺带修**：`repoConfigCanonical` 漏 `readonly`（设置页切只读开关不触发 dirty、本次连 scriptRepo 一起补）；createTask repoPaths 去尾斜杠归一（settings 落盘无尾 `/`、flag 快照精确匹配、带尾 `/` 会静默匹配空——addRepoPaths/setTaskRepoPaths 本就归一、补齐 create 口）。
- 流程：实施 → typecheck/lint/test/build 全绿 → grok 子代理只读 review（无 P0；P1 已修：adaptive QA 产出指引补 workspace、路径归一化、ensureWorkspaceReady chat 守卫、addRepoPaths 全量重算 flag 快照加注释说明）→ 复验全绿。

### 2026-07-13 深夜 v1.1.9 发版：修订模式 + 今晚全部积压（发版前蓝军终审无 P0、1 P1 已修）

> 本版 = 下面两个「攒着未发」段 + 当晚陆续修的：插话快照治理（相同快照惰性清理 + running 态不清理防时序竞态误删）、断网/提问态输入条不再锁死（去 pendingAsk 硬闸 + 跳过提问给 agent 提示 + 交卷收尾窗口发消息等 run 收敛、等完二次校验防与推进并发——终审 P1）、build 后置检查删「修改记录」铁段（初稿被冤枉红条）、存储统计含 worktree（du+回退）+ 残留工作区清理、mac 通知不传 icon（右侧内容图误加回退）、「任务系统通知」行去 Switch 只留「去系统设置」按钮（notificationsEnabled 字段退役、开关本质在系统层）。终审 P2 记账攒下版：问类插话短暂假红点、答题卡超时解锁未 abort 旧请求、HANDOFF 索引挂着已删 artifact-diff。

### 2026-07-13 晚（已随 v1.1.9 发）：artifact「修订模式」（Word Track Changes 内联渲染）

- **旧「Diff」tab（md 源码级词对比、用户嫌丑）整个退役**：`artifact-diff.tsx` 删、`react-diff-viewer-continued` 依赖删（prismjs 保留、code-editor 在用）；替代 = 正文 toolbar「修订」开关（默认关、有未读修订挂红点、打开即已读）——正文仍是渲染后富文本、改动处内联标注：**新增绿底、删除红底删除线原位保留**；代码块/表格/mermaid 不做词级、整块左边条+「已修改」角标（点开看旧版）；基准下拉（默认「上次」= 只显最近一轮、可选「初版」看累计）+ 上/下一处跳转 + `+N −M` 计数
- **实现**（全客户端、服务端 action-diff API 复用零改动）：`src/lib/md-revision.ts`（remark-parse 块级对齐（短文本禁 charOverlap、低相似强制 remove+add）→ jsdiff 词级 diff（中文 `Intl.Segmenter` 分词）→ PUA 哨兵合并、超大文档降级纯块级标注）+ `remark-annotate-revision-blocks.ts`（哨兵 → ins/del 节点、Streamdown 原管道渲染、链接/图片/代码高亮全保留）+ `artifact-revision-view.tsx`（dynamic 懒加载、不拖正文首屏）；`tests/md-revision.test.ts` 17 用例
- 流程：实施 → 蓝军 review（1 P0 假加载 + 5 P1：短段误配对/跳转重复命中/未懒加载/大文档卡顿/块对齐边界）→ 全修 → 复验全绿

### 2026-07-13（已随 v1.1.9 发）：看板 VPN 卡误弹「去授权」+ 系统通知 logo/开关

- **看板 VPN 误报根因**：`/api/feishu/board` 数据链路的 `meegleAuthStatusUnlocked` 把 auth status **超时 / exit 2 / 无 stdout** 一律当 `authenticated:false`；`runMeegleUnlocked` 的 unknown-command 复核据此抛 `not_authed` → 前端渲「去设置页授权」。v1.1.4 只修了就绪清单的 `/api/system/feishu-cli`（`mergeAuthPreserve`），看板自己的 meegle 链路没享受到。
- **修法**（同哲学：瞬态 ≠ 未登录）：`isMeegleExecTransient` 优先于未登录正则；auth status 瞬态标 `transient`；unknown-command 复核遇 transient 抛 `error` 不抛 `not_authed`。前端护栏本就覆盖 not_authed、服务端分类修对后 VPN 卡显示「加载失败 + 重试」。
- **系统通知**：通知图标换新 logo（`extraResources` 打 `packaging/icon.png` 进包作 `notify-icon.png`、win 显式传 / mac 走 app icon）；设置→偏好加「任务系统通知」Switch（`settings.notificationsEnabled` 默认开、task-attention-watcher 读设置 gate）+「系统设置里开启」深链（mac/win 各自跳系统通知面板、`__shell.openExternal`、解「系统层误拒后找不到入口」）。

### 2026-07-13 晚 v1.1.8 发版：今日积压全量（下面三段 + 本段、v1.1.7 tag/draft 已删除作废）

- **GitLab 凭证运行时注入（野路子转正、用户拍板）**：settings 配了 gitToken 时、task + 绑仓 chat 的 prompt 注入「## GitLab 访问」段（host + `config.json` **gitToken 字段**位置 + 「只取该字段别 cat 全文件——里面还有其它密钥」+ 读随意写收敛 + 内置飞书 CLI 已登录勿预检）——AI 不再靠自己摸后门（线上实锤：同事的自定义 action 里 AI 先试 glab 失败、再自己发现 config.json 才跑通）；`action-ship.md`「拿不到 PAT 必然失败」旧措辞纠偏成「MR 创建必须走 submit_mr（落库审计）」。曾讨论过 `gitlab_api_get` 只读代理 + 红线的分级方案、用户拍板不做（本地单机、接受 token 进上下文）
- **插话答疑顺序硬化**（线上实锤：agent 先交卷后答疑、还把「这是纯疑问：我将…」当回复发出）：〈产出审阅中〉直令 + _super/[USER_MESSAGE] 段改写为「**先发答案、再 submit_work 重新交卷**、禁分类旁白」；本次立原则：**prompt 改动优先改写现有句子、不追加新段**（本批全部净增 ≤4 行）
- **creator 可移植原则**：action/skill creator 各加一句「凭证/系统工具细节不写进 skill（保通用）、运行时系统会注入」——skill 拿去 Cursor 等环境不废
- **蓝军全量终审**（v1.1.6..HEAD 8 commit）：无 P0；2 个 P1 已修（看板任务列表未加载时误进预览页——`!loaded` 回退信缓存映射；mac 更新暂存下载无并发互斥——single-flight stagingPromise）；P1-3/4（退出替换窗口强杀空窗、DELETE 挂死锁死列表项）+ 若干 P2 记账攒下版
- 工作项预览页描述区块整体移除（用户拍板）

### 2026-07-13 傍晚（已随 v1.1.8 发）：线上 bug 修一批 + mac 自更新延迟替换

- **postCheck 红条终于实装**（同事「自定义 action 不知道 AI 写没写产物」根因）：后置检查 fail 一直只落 `action.postCheck`、前端 0 处渲染（V0.6 设计的红条漏做）——artifact 面板正文/空态顶部 destructive 警示条（「后置检查未通过」+ details）+ action timeline 行警示标；顺带修 Windows 反斜杠路径漏检测（sdk-message-handler 匹配前归一 `\`→`/`、否则「在写 artifact」事件与 artifactUpdatedAt 刷新全漏）+ 过时 `skills/artifact-writer` 教旧 artifacts/ 路径纠偏
- **删任务后看板 404 修复**：看板 `handleOpen` 盲信缓存里的 `item.task` 硬跳已删任务——改成点击前用 `useTaskList()` 实时校验、删了就走 `/workitems/` 预览重新建（用户期望）；任务详情页 `!task` 从裸 `notFound()` 改 EmptyHint+「回工作台」；侧栏删除防重（deletingIds 锁 + 404 幂等成功不再 toast「任务不存在」+ `use-task-list` pendingDeletes 防 2s 轮询回魂 + 删当前任务先导航再等 DELETE）
- **表单**：任一仓填「已有工作分支」→ 强制原仓运行、worktree 勾选隐藏换一行说明（同事实测踩「已有分支+隔离」必撞 git 同分支双检出）；勾选文案改正向「使用 worktree 隔离运行」（用户拍板「原仓运行别人看不懂」）、设置页对应项同步
- **mac 自更新改延迟替换**（用户实测「稍后」态被硬闸拦、问能不能不用重启）：下载+验签后只暂存 `updates/staged-<v>.app`、**不碰 /Applications**——「立即更新」= 替换+重启；「稍后」= 老进程跑在没动过的老包上完全正常、before-quit 时替换（preventDefault 等替换完 exit）、启动早期兜底（有效暂存 → 替换+relaunch 无感知）；update-pending-restart 硬闸保留但正常流程不再触发；启动清扫扩展覆盖过期 staged
- test 包中途打过一轮给用户验收（只读仓 / 删除 404 / 表单批）
- ⏸ **讨论后搁置记账：GitLab 能力分级方案**（用户拍板「现在的好像也能用、先不改」）——背景：creator（action/skill）零提系统能力、AI 无「读 GitLab」正规通道、测试同事的 action 靠 AI 自己发现 config.json 明文 token 跑通（野路子、token/apiKey 会进事件流与上下文）。已讨论定型但未实施的方案：A. 两个 creator 加「系统能力速查」（含新原则：工具名不进 skill、只进运行时注入、保 skill 通用性）B. `gitlab_api_get` 通用只读代理 + `add_mr_comment`（读自由写收口、merge/删分支不开）C. 「禁读 config.json 取密钥」红线。将来要做直接按这个捡起来。

### 2026-07-13 午后（已随 v1.1.8 发）：仓库级「只读」取代测试角色机制

> ⚠️ v1.1.7 tag 被用户手动取消 CI（draft 未转正、对外不存在、latest 仍指 v1.1.6）；本段改动只在 main、等用户亲自验收后再定发版。同日立规：**发版只在用户主动喊「发版」时做、用户没验过的改动绝不发**（见 learned-conventions）。

- **背景（用户复盘）**：v1.1.6/1.1.7 的「测试角色（userRole=qa）」路线提示词越补越多（三变体 20 行 + 按角色的 ship/dev 闸）、维护成本高、开发者自己都记不住。拍板改成**仓库级只读**：语义跟着仓走、配一次永久生效、看得见不靠记忆。
- **实现**：settings.repos 每仓「只读」Switch（`RepoEntry.readonly`）→ 建任务快照 `task.readonlyRepoPaths`（同 nonGitRepoPaths 三写点模式）；只读仓**不进隔离 worktree**（原仓直接用、用户拍板「不写代码隔离没必要」）；门禁——全仓只读拒 build/ship/dev（`ALL_READONLY_REPOS_BLOCK_REASON` 单一文案源、服务端 + 弹窗灰卡共用）、`submit_mr` 对只读仓拒；prompt 只剩**一行**只读约定（不改内容/不建分支/不 commit push 提 MR、允许 pull + 切测试分支拉最新）、分支配置段只读仓行尾标 🔒；**后置确定性检测**（action-checks、所有 action 通用）：交卷后对只读仓查 `status --porcelain` 脏 + 本地领先 upstream 的 commit、被动过红条罗列（pull/切分支不误报）——「shell 硬拦」的替代（hooks 链路 v1.1.2 已拆、恢复成本高、记账观察）；任务头部只读仓挂 Lock icon
- **退役删除**：`buildQaRoleDirective` 三变体 + `{{qaRoleDirective}}` 占位 + 两 runner 注入接线 + action-gates/advance-dialog 的 qa 角色闸——角色（userRole）不再影响任何 prompt / 门禁

### 2026-07-13 v1.1.7（tag 已作废、CI 被取消、改动在 main）：测试角色专项审查修复 + 工作台手动建任务入口

- **测试角色约定专项审查**（用户点名「拉子代理一起 review 影响点」、逐 action 推演 + prompt 一致性 + 边界场景、报 3 P1）：① 守约定反而必红——review 只读指纹把 HEAD 编进 hash、QA detached 切基线必触发红条；② 非隔离任务切基线会动用户原仓 HEAD；③ ship/dev 准入不看角色、playbook（commit+push+提 MR）与 QA 红线硬对撞
- **修复**：唯一代码闸 = `checkActionPrerequisites` ship/dev 对 `userRole==="qa"` 直接拒（`QA_ROLE_BLOCK_SHIP_DEV_REASON` 单一文案源、服务端准入 + 推进弹窗灰卡共用；advanceTask 读 settings 传 ctx）；其余全 prompt 文案解——`buildQaRoleDirective` 加 `isolateWorktree` 参数：隔离 task 才教 detached 切基线（含 MR ref 姿势）、非隔离 task / chat 一律「不切分支、当前检出只读验证」；追加通用约束（review 期间不切 commit / 误推 build 只产验证报告 / learn 只写任务目录 / 本约定优先于 playbook）
- **工作台手动建任务**（用户：有些需求没排到甘特上、看板无入口）：看板头部「手动建任务」按钮 + 空态提示带链接 → 新页 `/workitems/new`（TaskLaunchForm 无预填复用）；表单飞书链接字段——有预填固定带入（看板进）、无预填露出可编辑输入（placeholder「粘贴飞书工作项链接」）、必填语义不变
- 顺带（v1.1.6 发出后的样式跟进）：推进卡两行方案回退单行 truncate + hover Tooltip 补全名（两行让 grid 行高不齐、用户拍板）；文字 13px→12px + padding 收窄、单行多容一两个字

### 2026-07-13 v1.1.6 发版：非 git 目录混合隔离 + 测试角色约定 + MCP 去自动导入（蓝军终审 1P0 拦下修完复审过）

- **非 git 目录不再拦推进（混合隔离）**：task 绑的 repoPath 没有 `.git` 时——git 仓照旧建 worktree、非 git 目录跳过隔离原地使用（脚本库无分支概念）。核心：`Task.nonGitRepoPaths` 快照（createTask / updateTaskFields / setTaskRepoPaths 三写点、undefined=全 git 老任务兜底、**不做运行时 existsSync**——防 .git 中途增删映射漂移）；`getTaskWorkRepoPaths` 逐仓映射；**`getTaskCwd` 只对 git worktree 聚合**（终审 P0：混着原路径算公共父会漂到 $HOME、agent cwd / IDE 打开路径 / 兄弟仓扫描全翻车——已修+单测锁死）；`formatRepoSectionForPrompt` 混合模板逐仓标注；client `getRepoWorkDirs` 非 git 用原路径；`planBranchesForBuild` 非 git 跳过 checkout hint
- **测试角色约定（纯 prompt、零服务端行为改动、用户拍板「简单点」）**：`settings.userRole === "qa"` 时 task（+绑仓 chat）注入 `buildQaRoleDirective`——不改仓库代码/不建分支/不 commit push MR（产物放任务目录或非 git 目录）、验证基线=各仓提测分支（detached 姿势切、显式豁免隔离段「禁止 checkout」）、给了 MR 链接用 `merge-requests/<iid>/head` 原生 ref 拉（不需要分支名/Token）、提测分支多需求集成只验当前需求范围；chat 变体不引用「仓库分支配置」段、纯非 git 任务只注入通用部分（注：此机制已于当日午后被「仓库级只读」取代退役、随 v1.1.8 发）
- **MCP 去 Cursor 全局自动导入**：删 V0.13 `migrateCursorMcpOnce` 整套（新用户首次落盘 config.json 会静默快照 ~/.cursor/mcp.json、用户拍板不可接受）；「从 Cursor 导入」手动链路是唯一导入口；老用户早已迁移完成无影响
- **推进弹窗 action 卡长名两行**（后回退成 Tooltip 方案、随 v1.1.8 发）
- 流程：4 个 grok 子代理并行实施 → 蓝军终审拦下 1 P0 + 1 P1 + 2 P2 → 修复子代理全修 → 蓝军复审通过

### 2026-07-13 v1.1.5 发版：mac Intel（darwin-x64）安装包支持

- **发版矩阵扩三项**：win x64 / mac arm64 / mac x64（arm64 runner 交叉打、`@cursor/sdk-darwin-x64` 平台包对称走 npm pack）；electron-builder.yml mac target 不再写死 arch、CLI `--arm64`/`--x64` 决定（本地 test 打包不带 flag 仍本机架构）
- **update-manifest 挪 finalize job**：两个 mac job 各签只含自己 dmg 的 manifest 会互相 clobber → finalize 统一 `gh release download` 两枚 dmg（draft、断言恰好 2 枚、少了硬红）→ 一次签进 files[] → upload → 才转正 draft；壳 `verifyDownloadedUpdate` 按 asset 名找条目、多文件 manifest 对老壳向后兼容
- **壳自更新按 `process.arch` 拼 dmg 名**（main.js、arm64/x64 两处共用 assetName）；README 补 Intel 行
- 蓝军 review 无 P0；观察点：首个双 mac tag 盯 finalize 的 `gh release download` 对 draft 是否稳（挂了 = 发不出去 fail-closed、不伤存量用户）

### 2026-07-13 v1.1.4 发版：就绪清单补 GitLab Token + 飞书登录态闪烁根治 + 提测 playbook 切内置 meegle CLI

- **就绪清单五项**：GitLab Token 进首页「开始使用」第 3 步（hint「提 MR 用的凭据」、锚点设置→连接）、仓库/角色顺延 4/5；Host 不进清单（已自动从仓库 origin 推导）
- **飞书登录态闪烁根治**（同事实测「回工作台又提示去填、过会儿又好」）：状态接口 stale-while-revalidate 的真探测把**瞬态失败**（auth status 超时 / meegle exit 2 网络不可达）当「未登录」写坏快照落盘 → 回首页秒回坏快照闪清单、3s 后台纠正又回看板。两层修：服务端 `mergeAuthPreserve`（feishu-cli.ts）——瞬态「未登录」不把已登录快照降级、transient 只在探测内部流转不进对外 StatusSnapshot；客户端 stickyReady（localStorage `fe-ai-flow:setup-ready-seen`）——曾全就绪过就不再渲清单、跳过 CLI 轮询（飞书真掉登录靠看板降级态引导）
- **提测 playbook 去飞书项目 MCP 依赖**（action-ship.md）：§2 测试人员探测（url decode → project search → workitem get）/ §2C 用户名转 user_key（user search）/ §4 评论（comment add + --notify-user-* 保留传参）全面切内置 meegle CLI 主路径、mention 块保持纯数字 user_key 不变；§4.5 节点流转**去 auth status 预检**（瞬态失败被 agent 误判「未登录」跳过流转、用户线上截图实锤）——直接尝试流转、失败按原因分类记 artifact；chat-mcp `set_feishu_testers` describe 同步防漂移
- ⏸ 记账未处理：agent shell 里的 meegle 调用不走 server 串行队列（meegle-queue 只罩本进程短命调用）、理论上与看板轮询并发时凭据 refresh 会撞（官方文档：撞毁等效登出）——改动面大、先观察

### 2026-07-13 v1.1.3 发版：角色设置化 + 能力页收尾 + 推进弹窗定稿（终审无 P0/P1、4 P3 修 3）

- **settings.userRole**（`fe|be|qa|other`）：偏好区 Select（chips 版用户否掉）+ 首页就绪清单必填一步；身份注入只从设置取角色（story 角色组反查 / `identity.json` / `remember_user_role` MCP **全退役删除**——用户拍板「任务里取+缓存兜底不可靠」）、姓名仍走 meegle `user me`；注入文案 `- 发起人：姓名（角色：前端）`
- **就绪清单全引导化**：四步统一「打勾 + 一句话 + 去设置（锚点直达）」、不再内嵌任何编辑（用户拍板「要么全统一组件要么全引导」）；点选不刷新 bug 修过一轮（useSettings 每实例独立快照、写入与判定要同实例）
- **旧格式 action「转建新版」**：一键开对话自动带旧 playbook 全文 + 自动提交首条（apiKey 未配 / send 失败降级草稿、不留孤儿任务）；action-creator 指引精炼（只讲 action=skill 挂载关系、不出现「纯方法论」等会被 AI 复述的修饰词；产出必落任务目录 md、别给「对话里直接回」选项）
- **推进弹窗定稿**（多轮调整）：4 列网格卡、块高 40px、文字 13px、✨ 左侧垂直居中角标、主标题居中无副标题无 tooltip；防抖 min-h 占位反撑出大空档、全部回退（`empty:hidden` 无内容不占高、JSX 条件渲染假分支产真空元素 `:empty` 命中已验证）；模型区去小标题紧凑化
- **杂项**：Select 选中项 bg-selected 底色 + 勾勾左侧常驻占位（不再悬浮贴边）；Skills / Rules 行「操作在前、开关最后」；DialogContent 整体 `[-webkit-app-region:no-drag]`（Electron 拖拽区按像素矩形不看 z-index、高弹窗顶部 X 点不动）；侧栏自动默认改「仅设置/能力页收、看板/详情全展」（胶囊切换不再一收一放）；skill 英文命名指引（label 可中文）
- 终审 P3 修复：isFieldEqual 补 userRole 分支（漏了会 fall-through 到 defaultModel 比较）、chat-runner 身份注释纠漂移、转建失败降级；遗留 P3（可不修）：fetchSlashSkills 60s 缓存窗口内刚启用的 skill 拉不到（有降级自愈）

### 2026-07-12 夜（已随 v1.1.3 发）Skill 彻底脱离 Cursor 全局注入 + 只读详情

- **运行时不再扫 `~/.cursor/skills/`**：`loadSkills` / `findSkillByName` / 能力页列表只剩平台自带 + app 自管 + 飞书 CLI；「从 Cursor 导入」按钮与 `listCursorGlobalSkills` 保留（导入=拷贝成自管）
- **只读 skill 眼睛看全文**：内置 / 飞书 CLI 行加 Eye → 只读 Dialog；`GET /api/skills/content` 扩到按 name+source 读任意已知来源（防任意路径）

### 2026-07-12 晚 v1.1.2 发版：Lexical 输入引擎 + 脱离 Cursor 配置 + action=skill 挂载壳（含 07-12 早/午两批、三轮 subagent 审核全修）

- **Composer 输入引擎迁 Lexical**（@lexical/react 0.47、Cursor 同款路线）：skill token = TextNode token 模式**真原子节点**（光标前后可停可见、整删、可夹任意文字中间、手打全名自动转；DecoratorNode 首版光标前沿消失、实测后换）；tag 样式单一来源 `ui/skill-token.tsx`（组件 + 常量、气泡/输入框同款、✨icon 走 ::before 伪元素不进文本流）；`editorKey=task.id` 切任务重建（撤销栈不跨任务串）；**中文 skill 名全链路**（slash 唤起 / token 高亮 / 最长前缀命中「/写代码帮我改下」、共享字符集 `src/lib/skill-token.ts`）
- **skill 指引所见即所得**：skills 独立字段传输（chat-reply / question 路由 `skills[]` + `parseAndValidateSkills`）、user_reply 事件只存原文、`buildSkillDirective` 只拼进 agent 消息（chat 首条/续聊 + task send/resume/oneshot 五链路）；气泡 `/name` 高亮（SkillTokenText、只认真实 skill 名）；user 消息改纯文本渲染（主流对齐）
- **settingSources 清零 + hooks 退役**：五处 `settingSources:[]`——SDK 不再碰任何 .cursor（根治「chat 未绑目录 cwd=homedir 把 ~/.cursor 全局 MCP 漏进 agent」实锤 bug）；stop hook 换 **send 追问**（run 结束检测未交卷 → agent.send 追问 ≤2 次、globalThis 计数、cancelled/force-new 并发防线 + runningTasks agentId 身份比对）；shell 红线转 prompt 软约束、hooks 全链路删、业务仓不再被写 hooks.json（存量按内容指纹清理 cleanup-fe-hooks）
- **Rules 极简**：一句话即规则（无 frontmatter、全常驻注入 readAppRulesForPrompt）、「从 Cursor 导入」与 `~/.cursor/rules` 运行时注入全砍、按需 index 档删
- **飞书身份注入**：`user me` 姓名 + **settings.userRole**（设置页 / 首页清单写入）；meegle 未登录仍可只注入角色行；adaptive 无角色时按任务性质判定、判不准 ask_user（不再 `remember_user_role`）；resolve 姓名 5s 预算 + 60s 负缓存；**meegle CLI 全局串行队列 `meegle-queue.ts`**
- **自定义 action = skill 挂载壳**（用户拍板概念收敛）：壳只剩 label / 简介 / 主 skill / **产出要求 output**（属底座、skill 保持纯方法论可拆卸）/ placeholder（freshAgent、附加 skills 均删）；对话创建 v2（AI 写纯方法论 skill → `create_custom_action` MCP 工具结构化挂壳）；共享 = 行上导出（skill 目录 + 隐藏 `.flowship-action.json` 挂载参数）+ 顶部导入（自动挂壳）；**旧格式 playbook action 直接停用不兼容**（滤出推进列表、能力页「查看原文 + 删除」）；命名支持中文（「写代码」）
- 其它：SDK 1.0.19→1.0.23（包内真实对话冒烟过）；Windows 安装卡死修复（installer taskkill 孤儿 Flowship.exe）；skills absPath 修复（~ 短路径致 400）；两个默认值开关 hint 去歧义；自定义 action git 边界段（worktree 已检出分支教 checkout -b 绕）
- 审核：三轮 subagent 终审（全量 + 增量×2、Bugbot×3）——2 P1 + 10+ P2/P3 全修、无 P0 带病发版

### 2026-07-12 午（已随 v1.1.2 发）统一输入岛 Composer + 开屏一屏到底 + 升级后授权误报根治

- **统一输入岛 `src/components/composer.tsx`**（用户点名「封装一个高级输入框、chat / task 复用」）：圆角岛 + 顶边拖高（setPointerCapture、高度记全局偏好）+ **Codex 风框内 skill token**（品牌色 icon + 文字、hover 出移除、替代旧独立小药丸 SlashSkillChips——已删）+ 图/路径附件预览 + footer（左 slot 模型选择器 / 右附图·附文件·附目录·发送、运行态原地换停止键）。chat 输入岛（event-stream）和 task「跟 AI 说」条全部换用；event-stream 里不可达的旧 log 形态输入区（两个调用方都不走）删除
- **task 输入条补路径附件**：question 路由收 `attachments`（`parseAndValidateAttachments` 共享 helper、stat 带出 isDir/bytes 写 `meta.attachments`）、send / resume / oneshot 三分流都带 `[ATTACHED_PATHS]`；顺手修老 bug——chat-reply 原来把 meta 写成 `attachmentPaths`（string[]）、前端读的是 `meta.attachments`（对象数组）、**路径 chips 从未显示过**（Bugbot 揪出）；`use-path-attach.ts` 新 hook（去重 / 上限 / picker 状态、两处共用）
- **开屏一屏到底**（用户拍板）：壳不再 ready-to-show 亮窗——splash 独立小窗亮到页面 IPC `app-content-ready`（看板 / 就绪清单真渲出来、`src/lib/shell-ready.ts`）才亮主窗收 splash、8s 兜底；首启无空间记忆的占位响应不算就绪（不闪空甘特）
- **升级后首屏「授权像没检测到」三层根治**：meegle `user me` 只缓存成功；unknown command 先 auth status 复核（登录着 = 瞬态 error 不误报 not_authed）；看板手上有好数据时刷新失败不清屏、5s 静默重试 ×2、只缓存 ok 响应
- **自定义 action git 边界**（同事「版本回滚 action 切不了分支」）：自定义 action prompt 附 git 操作边界段——playbook 要求的 git 操作放行、worktree 已检出分支教 `checkout -b 新分支 <起点>` 绕、硬红线（force push / reset --hard）仍拦
- 双 subagent 审核：Bugbot ×2 + 复审各报若干（空看板漏重试 / 脏缓存 / 占位响应早收 splash / 迁移覆盖 / rules 双重注入 / meta 字段错位等）——全修

### 2026-07-12 晨（已随 v1.1.2 发）能力体系补全批：skill/rules 可关可管 + action 文件夹化 + AI 帮建（用户睡前拍板「都做上、回来验收」）

- **role 隐藏**：建任务表单不再选角色、默认 `adaptive`（AI 从需求 + 仓库自判视角）；字段保留数据层、编辑弹窗兜底
- **skill 可关**：`settings.disabledSkills`（按 name）——能力页 Skill tab 每行 Switch、所有来源都可关；`loadSkills` 注入前过滤 + `/api/skills` 带 `enabled` + slash 菜单过滤
- **能力页第四 tab「Rules」**：app 自管 `.mdc`（`data/rules/`、`app-rules.ts` + `/api/rules[/content|/import]` + `rules-card.tsx`）——可建可关（`settings.disabledRules`）可删可导入 Cursor；注入在 `readGlobalCursorRulesForPrompt` 里合并（全局 Cursor rules 照旧 + 自管过滤后追加、alwaysApply 全文 / 其余按需 index）、两处调用点零改动。分层拍板：Cursor 全局 = 个人偏好、自管 = 团队/项目级
- **action 文件夹化（对齐 skill 规范、用户认「action = task 模式的 skill 接入口」）**：`custom-actions/<id>/ACTION.md`（frontmatter 元信息 + 正文 playbook）；老平铺 `<id>.md` 读到即自动迁移（id 不变、actionLayout/历史引用无损）；导出 = `<label>/ACTION.md` 目录形态、导入兼容新旧；新建 id 按 label slug 化（可读、撞名探 -2/-3）
- **AI 帮建 action**：内置 `skills/action-creator/SKILL.md`（写清 ACTION.md 规范 + 判定写入目录）+ 能力页「AI 帮建」按钮（对齐 skill 的对话创建：cwd 锁 custom-actions、挂 / chip）
- **非 git 目录当仓**（测试团队脚本夹）：不隔离任务本就支持（指纹/基线全 fail-open）、隔离模式报错补「勾直接在原仓库运行」指引
- 全部过 typecheck/lint + 211 单测 + test 包冒烟（/api/rules、/api/skills enabled、custom-actions 迁移实测目录已生成）

### 2026-07-11 夜 v1.1.1 启动提速 + 视图记忆 + 改名自迁移（用户逐条拍板、Grok 蓝军审核过）

- **同事「启动很慢」根因修复**：首页就绪 gate 阻塞在 `/api/system/feishu-cli`、每次真 spawn 4 个子进程探测（version ×2 + auth status ×2、Windows Defender 首扫 + auth 打网络验 token 可拖 10~30s）——`getFeishuCliStatus` 改 **stale-while-revalidate**（内存 + 磁盘双缓存立即返回、后台 single-flight 真探测刷新；磁盘缓存跨重启、实测 20ms）；装/登/卸后 `invalidateStatusCache`（**代数护栏**：invalidate 递增 gen、旧 in-flight 结果落盘前核对、防失效前快照覆盖回来——蓝军 P1）；看板数据缓存 session → localStorage（重启秒开旧数据 + 转圈后台刷）
- **mac 改名自迁移**（老版本一次升级即改名）：新版首启发现 .app 文件名 ≠ 产品名 → 原子 rename → open 新路径重启接力 → 通知「重新固定 Dock」；覆盖所有 <v1.1 升级路径。**⚠️ updater 内不做 rename**（蓝军 P0：ditto 后改名、用户点「稍后」= 运行中进程按失效路径 lazy-load 必坏）——迁移只在启动时做、rename 后立即重启、无带病续跑窗口
- **视图记忆五件套**（`src/lib/view-memory.ts` 单一收口；session 级 = 重启即忘 / localStorage = 全局偏好 / 内存 Map = 滚动锚点）：① 最后浏览的对话（/chats 落点优先回它）② 事件流滚动位置（rangeChanged 记视口顶事件 id、非贴底离开恢复原位；**chat 模式 EventStream 补 `key={task.id}`**——Virtuoso 初始定位只在 mount 生效、蓝军 P1）③ 输入草稿按 task 记（chat 输入岛 + 任务说话条、发送后清）④ 输入条拖过的高度 ⑤ 看板时间范围
- **侧栏「待确认」已读即清**（用户拍板「点进去看过、状态就该清掉」）：详情页上报 seenAt（localStorage、300 条裁剪）、awaiting_ack 且 seenAt >= updatedAt 时监控行 + 琥珀点熄；新交卷自动重亮；「待回答」不清（AI 阻塞等答案）
- **splash 改主窗同尺寸同位置**（「首屏就和打开后一样大」）+ hero loading **200ms 静默窗**（应用内切换秒开不闪 loading、启动 10s 窗口内 immediate 仍立即可见防白屏）
- **设置页**：偏好加「新任务默认隔离工作区」开关（测试类只读用法可默认直跑原仓）；GitLab Token 双倍间距修复（SettingRow 开 className、连接卡两节 py-0）；删「废话 hint」仅一处（解释不存在的 Host 字段那条——判据：解释用户看不到的东西才是废话、全删会光秃秃、用户两轮纠偏）；删任务页「需求详情」按钮（工作项 description 团队实践恒空、纯误导）
- 方向讨论沉淀（明日清单）：skill 可关 + role 默认自适应隐藏；action 文件夹化（ACTION.md 规范）+ AI 帮建 action；能力页 Rules tab；测试团队接入零新基建（多仓 + 默认不隔离 + action 模板）

### 2026-07-11 v1.1.0 改名「Flowship」+ 开屏 splash 独立小窗（正式第一版、用户拍板）

- **产品改名 Flowship**（flow=需求流转 + ship=交付上线 action、用户三轮选型拍板；替代「AI工作流」）：只改**显示层**——`productName`（electron-builder.yml + electron-app/package.json）、页面 title、诊断包名、OAuth 回调文案、通知默认标题、test 包名 `FlowshipTest`；**内部标识一律不动**——appId `com.jianger.fe-ai-flow`（win 升级不裂）、userData `fe-ai-flow`（壳钉死、数据不漂移）、artifactName ascii（updater 下载链路稳）、仓库名。注意：mac 老用户应用内自更新是 ditto 替换 .app **内容**、磁盘上文件名仍是「AI工作流.app」、Finder 显示名 / Dock 会变 Flowship（纯外观残留、无害）
- **开屏 splash 改独立 frameless 小窗、直接到底**（用户实测「开屏和工作台 loading 始终有衔接闪烁」、拍板「splash 直接到底」）：boot 期间只有品牌小窗可见（BrandMark 通电动效、可拖）、主窗 `show:false` 静默加载 BASE_URL、`ready-to-show` 先亮主窗再收 splash——可见窗口里**没有任何文档切换**、闪烁源头消除（此前方案：主窗先 load splash 文档再 loadURL 换页、必有一两帧空白）；splash 关闭不触发 window-all-closed（主窗 hidden 仍算窗口）；loadURL 完成兜底亮窗（个别路径 ready-to-show 不触发）
- **README 全面刷新**：改名说明、胶囊双模式 / 飞书看板一键建任务（V0.14 砍手动新建）、内置飞书 CLI 替代自配 MCP 强校验、就绪清单 onboarding、能力页 /actions、项目结构树补 chats/actions 页

### 2026-07-11 v1.0.x 渲染减重 + 编辑重发 + 事件懒加载 + 存储清理（用户晨间验收反馈、Grok 蓝军审核）

- **chat 最后一条用户消息「重发 / 原地编辑」**：hover 出两 icon（↻ 原样重发 / ✎ 原地编辑）、铅笔把气泡原地变 textarea（Esc 取消、Cmd/Ctrl+Enter 发）——语义 = 把内容作为**新消息发到末尾**（append-only 事件日志 + SDK 持久会话没有 fork API、做不了 ChatGPT 式截断重生、用户拍板只支持最后一条）；旧「填回输入框」交互删除
- **Streamdown 代码块 / 表格减重**（用户实测「双层卡片 + 操作栏太重」）：controls 精简（代码只留复制、表格全关、mermaid 留全屏 + 拖拽缩放）；globals.css 按稳定锚点 `[data-streamdown="code-block|mermaid-block|table-wrapper"]` 打薄外层卡壳（去 bg-sidebar / 外边框 / p-2、my-4 收紧）。**⚠️ 行号不能用 `lineNumbers={false}` 关**（上游 v2.x 该路径行 span 不带 block class、非空行也不吐 `\n`、整块代码塌成一行——headless CDP 实测）——保留默认行结构、globals.css 把行号 `::before` 计数器藏掉
- **代码引用围栏高亮修复**（`remark-code-reference.ts` + 单测）：AI 常输出 ```` ```12:34:src/foo.tsx ```` 的 Cursor 代码引用 fence、info 串不是合法语言 → Shiki 全灰（用户报「代码没高亮」主因）；插件把 lang 重写为按文件后缀推断的语言 + 前插一行 inlineCode「路径 · L12-34」出处（路径带空格的 lang+meta 拼回整体匹配）
- **事件懒加载（上拉分页）**：打开任务只拉最近 300 条（GET `?tail=` + watch-task bootstrap 同口径）、Virtuoso `startReached` 上拉自动补更早分页（GET `/events?before=&limit=`、`firstItemIndex` 官方 prepend 机制保滚动位、items 增量按合并纯函数前后差值算——thinking/tool 相邻合并会跨页；`loadingEarlierRef` 同步重入闸 + prepend 前按本地 id 去重、防 firstItemIndex 多减错位）；**SSE 中途 task/done 帧一律剥 events**（原来每帧重传全量事件日志、长对话每帧几百 KB 纯浪费）；客户端所有「服务端 task 快照 → state」收口 `mergeTaskEvents`（**本地事件只增不换**：只吸收末尾新增、更早回灌一律丢——蓝军 P0：mutation 响应带全量 events、发条消息就把懒加载打穿；事件 append-only 从不改写、丢弃早段无损；有单测）
- **设置页存储卡**（app 越用越大、用户拍板手动清理不自动删）：`/api/system/storage` 扫 data/tasks 占用（按大小降序）、勾选批量删（走既有 DELETE 完整停 agent 链路）、快捷筛选「已终结任务 / 30 天未活跃对话」（chat 无终态、按不活跃挑）
- **长会话上下文结论（用户问）**：SDK 本地 agent 与 CLI/IDE 同 runtime、context 满自动摘要交给 Cursor 管、我们不干预；SDK 无 fork/checkpoint API（能力面只有 create/prompt/resume/send/getRun）、真要「从此处开新对话」只能截断历史 + 新会话、列为将来独立功能
- **工作台侧栏降噪**（用户实测「有那么多状态反而更杂乱」）：监控行只在 运行中/待确认/待回答 出现、空闲/静息/失败一律单行只标题（失败不标同行首指示原则——陈年断线 error 满屏红字是噪声主源）；工作台折叠组「更早（超7天）」→「已终结（已合入/已放弃）」（时间分组是对话的逻辑不是任务的）、对话侧保持按时间
- **设置页瘦身 + 能力页**（用户拍板「能力集中一个页面配置、设置页锚点侧导航」）：/actions 升级「能力页」tab 三分（Action=原自定义 action 管理整体迁入 / Skill=SkillsCard / MCP=McpCard+useSettings 落盘链路）；设置页删 MCP/Skills 卡、加左侧 sticky 锚点导航（点击定位 + IntersectionObserver 滚动跟随高亮）；旧深链兼容：settingsUrl("mcp"/"skills") 直出 /actions?tab=、设置页 ?focus=mcp|skills 兜底重定向
- **新用户「开始使用」就绪清单**（用户点名「飞书工具是最重要的、要保证新用户进来就配」）：`setup-checklist.tsx`——三项就绪度（API Key / 飞书工具两 CLI 装+登 / ≥1 仓库）任一未完成时**占据首页看板位**、全就绪自动切看板；不做 wizard（能跳过=不出现、清单配不完每次打开都在才叫「保证」）。用户实测后简化：单卡三行、每行 = 状态勾 + 标题 + 「去配置」跳设置页对应卡（配置本体都在设置页、行内不塞输入）
- **config.json 密钥 PUT 掩码兜底（后经用户澄清收窄）**：test 实例 apiKey 空是**用户自己清的**、不是事故——守卫按用户拍板收窄为「只拦掩码回写、清空放行」：`preserveSecretsOnPut`（settings-fs、有单测）只在 PUT 进来的 apiKey/gitToken 带脱敏掩码（maskSecret 产物）时保留盘上真值；`recordModelUsage` 先 `await initSettings()` 再整对象落盘（启动早期 stale cache 防线、保留）
- **Logo 重设计「雷芯」+ loading = logo 通电（用户三轮选型拍板：C 闪电 DNA → C1+C2 融合 → F1 图形 + 环流动效）**：实心琥珀渐变闪电 + 贯穿裂隙（= 电路通道、两端节点）；`BrandMark`（components/ui/brand-mark.tsx、useId 防渐变 id 撞）animated 形态 = 亮电流沿闪电轮廓环流（pathLength=100 归一 + dash 动画、globals.css `brand-*`）+ 光晕呼吸；`LoadingState variant="hero"` 即 logo 通电、全站页面级 loading 统一。**桌面图标**：`scripts/brand/`（icon-template.html 同一套几何 + render-icons.mjs 用 headless Chrome 出图）——packaging/icon.png（mac 1024 满幅、Tahoe 自动圆角）/ icon-win.png（1024 预圆角透明角）/ public/logo.png（512）；碳黑渐变底 + 顶部内高光。**Windows 图标缓存**：packaging/installer.nsh（electron-builder 自动 include）装完 SHChangeNotify + ie4uinit 刷新——换 logo 老图标不更新的根因（Explorer iconcache 按 exe 路径做 key、升级不失效、同事实测踩过）；任务栏「固定」图标仍需用户重新固定
- **设置页二次整合（用户实测「太零散、一个 tab 只有一两个设置项」）**：8 卡收 4 组——连接（API Key + GitLab + 飞书集成）/ 偏好（跳转 IDE + 分支模板 + 快捷键 + 续用 Agent + 默认模型）/ 仓库 / 存储；各卡组件改「节」形态（XxxSection、Card 壳退役）由组卡拼装；旧 ?focus= 值全兼容（LEGACY_FOCUS 映射）。**GitLab Host 输入框删除**（用户拍板「直接去掉」）——host 在**设置页仓库提交时**自动从 origin 推导并静默烘焙进 settings.gitHost（无 UI 字段、不做老用户补烘焙——他们都手填过）；运行时 resolveEffectiveGitHost 兜底推导保留、推进弹窗推导态三态化（请求飞行中 ship 不闪误报）；「点标题就切开关」修掉（Label 不再绑 htmlFor）；飞书 CLI 卡：installed 判定加文件在盘兜底（Windows Defender 首扫致 spawn 超时误判未安装、同事实测）、按钮「更新」→「检查更新」、meegle → meegle-cli 命名
- **选中态全局 token（用户实测「白色的选中状态太弱」+ 拍板「沉淀到全局规范」）**：globals.css 新增 `--selected` / `--selected-foreground`（浅深两套、比 muted 深两档）；**持久选中态**（tab / 导航项 / 侧栏激活行 / 下拉已选项 / 主题选中）一律 `bg-selected text-selected-foreground`、瞬时 hover 态保持 accent——规范落 `ui-conventions.mdc`；本轮改点：ChoiceButton tab / 设置页导航 / task-list-item 激活行 / model-select / combobox / multi-select / chat-branch-picker 已选项 / theme-toggle / table selected
- **中性页壳适配**（用户点名「设置页里为啥工作台 active、左边还有侧边栏」）：/settings、/actions 归 standalone 页型——任务侧栏自动收（这两页有自己的内部导航、叠上去是双侧栏）、顶栏胶囊两段都不高亮；胶囊 + 右上角图标加大一档（用户确认「做明显点」）

### 2026-07-10 夜 v1.0 界面重构 + Markdown 渲染升级（用户拍板、Grok 蓝军审核过）

- **胶囊双模式**：顶栏居中「工作台 / 对话」胶囊（`use-app-mode.ts` 按 URL 推导：`/`+`/workitems`=工作台、`/chats`+chat 任务=对话、`/tasks/:id` 看 task.mode）；顶栏删 logo（桌面 app 有 dock 图标、品牌冗余、回首页归胶囊）；`/chats` 落点页自动跳最近对话 / 空态新建
- **侧栏按页型自适应（A）**：看板页（`/`）自动收侧栏（全屏甘特、看板=唯一导航中心）、详情页自动展；手动 toggle 同页型内最高优先、切页型恢复默认（`lastAutoTypeRef` 记切换沿）；删了 localStorage 持久化偏好（改按页型）
- **任务行升级监控行（C）**：task 行第二行「阶段 · 状态」（方案/实现/审阅 + 运行中/待确认/待回答/空闲、tone 分色）、chat 行不显示——侧栏从「名字列表」变「多任务进度一览」
- **`/` 唤起 skill**（`slash-skills.tsx` 共享）：所有聊天框打 `/` 弹 skill 菜单（↑↓/Enter/Tab/Esc、IME guard）、选中转高亮 chip、发送时消息头拼「先 read SKILL.md 再执行」；skills 缓存 TTL 60s；chat 输入岛 + 任务输入条两处接入；「对话创建 skill」直跳带 chip（setPendingSlashSkill sessionStorage handoff）
- **chat 消息编辑重发**：hover 用户消息出「编辑重发」、原文填回输入框改完再发（原消息保留）
- **Markdown 渲染迁 Streamdown**（Vercel AI 流式渲染库）：Shiki 代码高亮（VS Code 引擎、200+ 语言、复制按钮）+ Mermaid 图 + KaTeX 公式 + CJK + 流式容错 + 块级 memo。统一 `markdown-text.tsx`（rows.tsx re-export 保路径）+ artifact-panel 两处；**remarkPlugins 必须带 `defaultRemarkPlugins`（含 gfm）再追加自定义**（整表替换会丢 gfm、审计 P1 踩过）；artifact 路径/引用跳转挂 **`inlineCode`** 槽（覆盖 `code` 会连 fenced 一起接管、丢 Shiki、审计 P1 踩过）；流式显式 `caret="block"`（无默认光标）
- **本地图片 HTTP 通道**：`/api/local-image?path=`（图片扩展名白名单 + 30MB、本机 loopback 不扩威胁面）——AI 在工作目录生成的图（二维码 / 图表）markdown 本地路径浏览器加载不了的根因；`MarkdownImage.toLoadableImageSrc` 本地绝对路径转通道、站内/http/data 原样；`MarkdownLink` 本地图片路径可点预览
- **踩坑记账**：next 升 15.5.20 后 standalone 启动会 require next-config-ts/transpile-config → `next/dist/lib/typescript/required-packages`，而 outputFileTracingExcludes 的 `node_modules/**/typescript/**` 把 Next 自己的 dist/lib/typescript 也删了 → 打包态启动崩（dev/build 不复现）。修：`next.config.ts→.mjs`（原生加载不转译配置）+ 排除收窄到 `.pnpm/typescript@*` + `node_modules/typescript`。**发版前必带此 commit（3d2f73b）、否则 15.5.20 包必崩**

### 2026-07-10 全仓安全审查修复（CR-01~13、批次 A~D 四个 commit）

GPT-5.6 全仓审查报了 13 项（2 P0 / 4 P1 / 6 P2 / 1 P3）、已全部处理：源码启动绑 127.0.0.1 + `/api/**` Host/Origin loopback 校验（middleware、Node runtime）；`/api/preview` 命令改服务端从 config.json 查（掐 RCE 链）；`/api/settings` GET 脱敏 + `/api/settings/full` 全量口；mac 自更新签名 manifest 链（Ed25519、公钥占位渐进启用）；worktree 清理 fail-closed；OAuth 凭证 sha256 命名 + 身份/URL 双校验；meegle 下载 dist.integrity 验真 + 全下载链 mkdtemp/原子替换；依赖治理（next 15.5.20、audit 45→2）；adaptive PATCH 修复；settings 保存 await + 双端串行队列；repos dirty 全字段；preview 并发 mutex + PID 归属核验；Windows 路径共享判断；lint 迁 ESLint CLI。**两个待办**：

- ⏳ **CR-02 收尾（等维护者）**：跑 `node scripts/generate-update-keypair.mjs`、私钥进 GitHub secret `UPDATE_MANIFEST_PRIVATE_KEY`、公钥贴 `electron-app/main.js` 的 `UPDATE_MANIFEST_PUBLIC_KEY`——没配前更新链只 warn 不验签（渐进启用、不打断存量用户）
- ⏳ **CR-06 收尾**：CI 加 `pnpm audit --prod --audit-level high` 阻断（带精确 advisory 豁免机制）——本轮为免误伤发版链未加、择机补
- ⚠️ 报告称 `@connectrpc/connect-node` 未被引用应删——**核实为误报**（@cursor/sdk 1.0.19 运行时动态 import 它却漏声明依赖、CHANGELOG v0.8.7 有案）、保留、其 undici 传递公告用 override 升 6.x 解决（仅 Node<18 Headers polyfill 用途、零风险）

### V0.13-P0（未发版、攒着）：MCP 独立化（2026-07-09、用户拍板「先解耦、为接 Codex / Claude Code 等多 backend 留口子」）

- **运行时只读 fe 自管配置**（config.json → settings.mcpServers）、不再 live 合并 `~/.cursor/mcp.json`——在 Cursor 改配置不再影响本 app；`readMergedMcpServers` → `readEffectiveMcpServers`（自管 + 剔 RESERVED 名）、resolveTaskMcpServers / health / oauth 四处消费方统一切换
- **老用户无感迁移**（`migrateCursorMcpOnce`、单飞 + 幂等）：调用点 = /api/settings **GET**（client 首拉配置前必过、cache 一定含快照 → 整对象 PUT 不盖丢）+ **PUT**（localStorage 过渡期老用户 config.json 首次落盘后补迁、响应返最终盘上 settings、client putSettings 回填 mcpServers 进 cache）+ readEffectiveMcpServers（boot 直接 resume agent 路径）。config.json 已存在 → Cursor 快照合入自管（自管同名优先、原子写）+ 落标记；不存在 → 什么都不做不落标记（等首次 PUT 出生后再迁）。标记 `data/.mcp-cursor-migrated` 防重、失败清单飞下次重试。审计（grok subagent 蓝军）揪出的 2 个 P0（迁移 vs 整对象 PUT 竞态、localStorage-only 老用户被误判新装）均按此修复
- **设置页 MCP 卡重做**（`mcp-card.tsx` 条目化）：每 server 一行（类型摘要 + 编辑 / 删除）、新增 / 编辑 dialog（名称 + 单 server JSON）、「从 Cursor 导入」dialog 勾选挑 server（已存在标「导入将覆盖」）、高级折叠保留整体 JSON 编辑；OAuth / 常用开关 / 健康探测数据源全切自管
- `/api/cursor-mcp` 语义改：`servers` = 有效集（自管）、`cursor` 仅供导入 dialog；`settingSources:["project"]` / 全局 rules 注入**本期不动**（prompt 上下文体系、接第二 backend 时再抽统一层）
- **V0.13-P1 Skill 独立化 + MCP 卡整合**（同日追加、用户拍板）：
  - app 自管 skills 目录 `<dataRoot>/skills/<name>/SKILL.md`（`app-skills.ts`）、loadSkills 纳入扫描（优先级：平台内置 > 自管 > Cursor 全局 > 飞书 CLI）
  - 设置页新增 Skills 卡（`skills-card.tsx`）：列全部来源（带标签）、自管可新增 / 编辑 / 删除（编辑 SKILL.md、CodeEditor 加 markdown 高亮）、「从 Cursor 导入」勾选 dialog（**整目录拷贝**、含脚本附属文件）；API：GET/POST/DELETE `/api/skills` + `/api/skills/content` + `/api/skills/import`
  - MCP 卡「常用 MCP」独立区块砍掉（用户：太长）——常用开关 + 健康徽标 + OAuth 授权全并进条目行内、`HealthBadge` 从 mcp-toggle-list export 复用
- **飞书工具去 MCP 强绑定 + CLI 内置进安装包**（同日、用户拍板）：
  - prompt 中性化：action-plan / build / ship + context-docs-handler skill 里点名 `feishu-mcp` / `feishu-project-mcp` 的地方全改「有 MCP 用 MCP、没有用内置 lark-cli / meegle CLI（用法见注入的官方 skills）」
  - 建任务校验降级：原「缺飞书 MCP 不让建」→ 按能力域（飞书文档 ↔ lark-cli、飞书项目 ↔ meegle）判定「MCP 或 CLI 任一就绪即过」、都缺才 amber 提示且**不阻断**（跳设置页飞书卡）
  - ~~CLI 内置进安装包~~（做完当天用户撤回「cli 不内置」——预取脚本 / afterPack / 种子拷贝已全部回退、维持按需在线安装）
  - 飞书 CLI 安装器增量化（同日修 bug）：已装且版本一致跳过、按钮「缺任一叫安装、都在叫更新」
- **Skills 列表按来源分组折叠**（用户拍板「几十上百个太长」）：自管组常驻展开、内置 / Cursor 全局 / 飞书 CLI 各一折叠组（标题带数量、默认收起）
- **V0.14 验收迭代（2026-07-10 下午、用户实测多轮纠偏后定型）**：首页收敛为**单一排期甘特**（列表视图/待办已办 tabs 全砍、mywork 数据源固定待办）；甘特形态对齐飞书人员排期——**需求条 = 需求本身**（条内写需求名+节点状态、超出省略 hover Tooltip 100ms 即显）、需求级跨度 = `workflow get-node _all` 聚合所有节点排期 min~max（8 并发 + 10 分钟缓存、mywork 按节点出重复条已去重）、展开只显示**自己的子任务**（--need-sub-task、「只看自己」chip 默认开、节点分组行删、窗口外子任务不渲染）；**空间单选下拉**（不提供全部混排、localStorage 记忆）；时间筛选 = **日期范围选择器**（react-day-picker 双月 + 快捷档、主题变量必须打在 DayPicker root 的 style prop 上——写外层会被 .rdp-root 自带默认值覆盖渲染成白块、踩过）；无 AI 任务不显示徽标；甘特条同色系边框提对比（浅色模式）。meegle 登录走 **device-code flow**（裸 auth login 需交互式回调、spawn 子进程跑不了）+ 服务端抓授权 URL 自动开浏览器；meegle 版本探测兼容 `version` 子命令（不支持 --version flag、误报未安装踩过）。
- **V0.14 已实装（2026-07-10 下午、详见下方规划段的拍板细节）**：`meegle-cli.ts`（execFile 封装、三态错误 not_installed/not_authed/error、normalizeWorkitem 宽松归一——mywork 响应无公开 schema、字段名多重兜底、**待用户登录 meegle 后实测校准**）+ `/api/feishu/board`（mywork + 本地任务 join、url 缺失按 host/projectKey/type/id 兜底拼）+ `/api/feishu/workitem`（详情、支持 url decode）+ 首页 `FeishuBoard`（列表/时间线切换、待办/本周/逾期/已办 tabs、双状态徽标、sessionStorage 缓存秒开、降级引导）+ `BoardTimeline`（28 天横向时间轴、今天纵线、逾期红/合入绿/进行中主题色、未排期组）+ 预览页 `/workitems/[id]`（WorkitemDetail + TaskLaunchForm、启动才建任务、防重复建兜底）+ `TaskLaunchForm`（原 NewTaskDialog 表单核心、上次仓库/角色记忆预填、缺项琥珀引导）+ NewTaskDialog 删除（侧栏/首页入口砍）+ workspace-actions「需求详情」dialog（WorkitemDetail 复用）+ action-ship §4.5 节点流转（meegle 三步曲、best-effort、未就绪跳过）
- **V0.14 规划（已定型待开工、2026-07-10 用户拍板）——首页改造成飞书项目看板**：
  - 首页 = 工作台：飞书项目工作项看板（meegle CLI `mywork`/workitem 拉数据、全部/我的筛选、列表 + **真时间线视图**切换（横向时间轴、排期条、今天标线、首版只读不拖拽、过 frontend-design 定调）、每项带**双状态徽标**（飞书节点状态 + AI 任务状态）、未登录 meegle 降级现状 + 授权引导、列表缓存 + 手动刷新）
  - 点工作项 → **预览态**（工作项详情 + 铺开的配置区、不落盘）→ 点「启动」才真正创建任务容器（防点开看看就产生空任务）；配置区预填「上次任务的仓库组合」+ 默认模型/角色、90% 场景零操作一键启动；缺项时启动置灰 + 琥珀高亮引导（防隐性卡点、用户提的）
  - 任务详情页融合飞书工作项详情（描述/字段/节点状态、不用跳飞书看需求）
  - **「新建任务」入口砍掉**（用户拍板）：任务只从飞书工作项进；临时 bug / 自由探索走新建对话（chat）
  - 二期：状态反向同步——ship 提完 MR / 标合入时 agent 走 meegle `workflow get-node → list-state-transitions → transition` 三步曲流转节点（合法流转 CLI 自带、无需配映射；事件流可见、失败不阻断）
  - 约束：lark-cli 只用免审权限功能（用户拍板）——im 发消息等需审批的 scope 一律不入方案；meegle 走用户本人 OAuth 不受限
- **SDK run 网络断自动重连**（同日、用户拍板「网络波动断了要自动重连、重试 5 次、显示重连中」）：task / chat 两个 runner 的 run 消费 catch 挂 `tryAutoReconnect` / `tryChatAutoReconnect`——`isRetryableRunError`（sdk-error.ts：isConnectionDrop / SDK isRetryable / 网络关键字、认证类排除）判定后指数退避（2/4/8/15/30s、1s 分片可被停止中断）、`Agent.resume` 接回同一会话 + send「从断点继续」系统提示、递归消费新 run（attempt 随 opts 传递防无限）；resume 的网络类失败**不清 sessionAgentId 锚点**（重试还要用）；重连凭据服务端直读 config.json（readServerCreds）。事件流渲染：info + meta.kind=reconnecting → ReconnectingRow（spinner 琥珀细行、后续出现 reconnected/error 后静态化）
- **注意力信号补强**（同日、用户顾虑「内联卡太弱、切走注意不到」、拍板系统通知 + 页内横幅、Dock 徽标不做）：系统通知链路 v0.9.5 已有（TaskAttentionWatcher + 壳 task-notify 通道 + AppUserModelId）、本轮把 error 也纳入通知（自动重连兜底后真 error 都值得叫人）；事件流新增悬浮条——有未答 ask 且用户滚离底部时「AI 在等你回答、点击查看」（点击 scrollToIndex 到答题卡）
- **输入条统一语义 `[USER_MESSAGE]`**（同日、用户拍板「别这么多分支、AI 自主判断」）：原「再聊聊（[ACTION_ACK revise]）/ 问一问（[USER_QUESTION]）」双通道合一——客户端只有 submitTaskQuestion 一条路、消息统一 `[USER_MESSAGE]`、AI 按二分类铁则自主判断（纯疑问就答、别把问题当改码指令；修改要求才动手）。服务端内务：awaiting_ack 时自动 snapshot artifact + 消息尾附〈产出审阅中〉提示（处理完须 submit_work 重新交卷、原 revise 状态机保留：action 回 running）；无 ack 上下文 = 插话（能改文件、不推进任务链）。`acknowledgeAction` / action-ack 路由 / submitActionAck / ACTION_ACK_REVISE 信号全部退役删除；approve 由推进时自动认可承担；canResume 加 awaiting_ack（会话断 / 换模型时唤醒接手）。prompt 手术：_super.md「revise 闭环」段改写为「[USER_MESSAGE] 统一处理」、action-build/learn/plan + _shared 同步、协议一致性测试守护旧信号不回流
- **ask_user 弹窗 → 事件流内联答题卡**（同日、用户拍板「弹窗挡整屏不合理」）：模态 AskUserDialog 删除（旧 wait_for_user 阻塞协议遗产）、答题逻辑整体搬进 `ask-user-inline.tsx`（AskUserInlineCard）；event-stream 分流：`findPendingAskEvent` 命中的 ask 行渲染内联卡（选项 / 自定义 / 每题贴图 / 稍后再补充 / 快捷键全保留）、已答 / 作废走 AskUserRequestRow 回放；失效态（runStatus=error）内联警示不再需要 dismiss；chat-view 的兜底弹窗一并删（EventStream 内已覆盖）。对齐 Cursor / Claude Code 的内联提问形态、答题时能看事件流上下文

### V0.12.2（已发版）：删 settings.username + 默认模板留空（2026-07-09、用户点名「缩写没意义、可以写死在模板里」）

- **结论**：username 唯一消费方是分支模板 `{username}` 占位符（不进 prompt / MR / git 身份）、单机 app 写死在模板等价——字段删除
- **无感迁移**（normalizeSettings、幂等）：老配置有 username 时把全局 + 各仓模板里的 `{username}` 一次性替换成真实名字（没显式配过模板的老用户按旧默认烘焙成 `feature/<名字>/{storyId}-{taskTitle}`）、老用户分支名零变化；migration 后字段不再落盘
- **默认模板留空**：设置页模板输入框默认空（placeholder 提示）、运行时留空回退内置兜底 `feature/{storyId}-{taskTitle}`（DEFAULT_BRANCH_TEMPLATE 改值）；渲染引擎保留 `{username}` token 兼容老任务快照（渲染为空段、`/` 清理兜住）
- 链路清理：ensureTaskWorktrees / planWorktreeBranchInfos / planBranchesForBuild 去 username 参数、advance / question route 及 client 透传全删、设置页「用户名/缩写」输入框删

### V0.11.11（未发版、攒着）：worktree 全流程审计 + 7 项修复（2026-07-09、用户点名「好好检查 worktree」、4 审计 + 3 修复 subagent 并行）

- **审计结论**：主链路扎实（幂等 / 路径归一 / 指纹 key / 孤儿 live 集合 / 跨实例 dataRoot 隔离 / chat 旁路都验过没问题）；证伪了一个 subagent 误报（「跨实例 worktree 注册名必撞」——真 git 实验：git 会自动给重名注册加后缀 crm-web/crm-web1、不存在该问题）
- **修复 7 项**：
  1. ensure 复用热路径校验当前分支——被手动 checkout 切走 / detached HEAD 自动切回、切不回抛清晰错（原「build 自检兜底」实际不存在、静默错分支干活）
  2. WIP 快照改三态（clean/snapshotted/failed）：merge/rebase 冲突中（porcelain 未合并码）直接 failed 且**跳过删除**（原来快照失败仍 --force 删、未提交改动被销毁）；`RemoveWorktreesResult.skippedRepos` + finalize 事件⚠️提示；孤儿清理同口径整目录保留
  3. 分支占用报错识别新版 git 文案 `already used by worktree`（2.4x+ 改了措辞、原正则只认 already checked out、中文提示不出——昨天线上实测）+ 提示补「检查另一实例（正式/test）是否占用」
  4. finalizeTask 补 `waitForTaskToStop`（对齐 DELETE、防 agent 边写边删）
  5. deleteTask / finalizeTask 清 worktree 前停本任务预览（防 dev server 悬空占端口）
  6. `ensureWorkspaceReady`：internalStartAgent / resumeTaskSession / startOneShotQuestion 入口幂等 ensure（reopen 后问一问 / 手删 worktree 后 resume 不再指向不存在目录）
  7. ArtifactPanel baseDir 回退链补 `task.workCwd`（隔离任务老 action 缺 cwd 快照时、链接不再拼到原仓）；ActionRecord.cwd 注释同步
- 集成测试 +2（分支切走自动纠正 / merge 冲突态删除跳过）、全量 150 绿

### V0.11.10（未发版、攒着）：IDE 探测扩到 10 个 + 设置页只列已装（2026-07-09、用户点名）

- `JumpIde` 扩：VS Code 系（Cursor / VS Code / **Windsurf / Trae**）+ JetBrains 全家（IDEA / WebStorm / **PyCharm / GoLand / PhpStorm / Android Studio**、Android Studio win 装 `Program Files\Android` 下 exe=studio64 单独配）；探测改 `IDE_SPECS` 配置表驱动（ide-tools.ts）、加新 IDE = 加一行配置；候选清单单一来源 `JUMP_IDES`（types.ts）、组件 / route / normalize 全引它
- 设置页下拉**只列本机探测到的**（用户拍板「没有的就不展示」；当前已选的即使没探到也列、防下拉找不到当前值）、「（未检测到）」后缀已删

### V0.12 P0（进行中）：内置飞书官方 CLI（2026-07-08 晚、用户拍板「内置两套 CLI、不强迫用户配 MCP、尽可能都接进来」）

- **两个官方 CLI**：lark-cli（larksuite/cli、飞书开放平台 200+ 命令 + 26 官方 Agent Skills）+ meegle（larksuite/meegle-cli、飞书项目 16 域 50+ 命令）、都 MIT
- **分发（不进安装包、运行时一键装到 `<dataRoot>/tools/`）**：lark-cli 走 GitHub Releases 平台二进制（China fallback npmmirror `/-/binary/` 镜像、URL 规则照官方 install.js）；meegle npm 包自带全平台 Go 二进制、解 tgz 抽当前平台的；官方 skills 从两仓库 main tarball 的 `skills/` 抽（失败不阻断）
- **agent 接入**：`injectFeishuCliPath` 把 tools/bin 注 process.env.PATH（instrumentation 启动 + 装完即时）、SDK agent 子进程继承直呼；skills-loader 增扫 tools/skills（优先级最低）
- **登录**：CLI 自带 OAuth（自动开浏览器）——lark-cli 无配置走 `config init --new`（官方引导建应用）、有配置 `auth login --recommend`；meegle 先 `config set host`（默认 project.feishu.cn）再 `auth login`。spawn 托管 + 抓输出授权 URL 给 UI 兜底
- **UI**：设置页「飞书集成」卡片（安装/更新 + 每工具登录按钮 + 版本/账号状态、流程中 2s 轮询）
- **后续（明天）**：P1 新建任务「从飞书需求选」+ 首页我的需求面板；P2 状态反向同步；飞书项目 MCP 链退役（用户拍板不留兼容）

### V0.11.9（未发版、攒着）：说话入口合一 + 重启概念退役（2026-07-08、用户拍板「有些设计是之前冗余的」）

- **「重启当前阶段」按钮/弹窗/route 删除、能力并入输入条「唤醒模式」**（用户拍板「输入条覆盖重启、别多一条 action 链」）：会话接不回 + 当前 action 停在半路（error/cancelled/僵死 running）时、输入条消息触发 `resumeCurrentActionWithMessage`——起新 agent **原地续同一个 action**（`[RESUME_ACTION]` 指令 = 旧 restart 骨架 + 用户消息当最新指示、不再 ask「按原计划继续吗」；pendingQuestions 断点续传保留）。模型沿用 action.agentModel（唤醒不悄悄换模型）
- Cmd/Ctrl+J 快捷键改为聚焦底部输入条（原开再聊聊弹窗）
- **唤醒模式周边收口**（用户点名全面检查）：ask 弹窗失效态 / 停止确认 / 「没交卷」error 三处引导文案改成「底部输入条说句话即可唤醒」；question 路由的 pendingAsk 拦截对「action 已停在半路」豁免（stale 弹窗没人接、不该把用户堵在弹窗上——唤醒后断点续传会重新问到）
- **E 批小清理**：repoStatus 死枚举 awaiting_test / has_bug 删除（全仓从未写入过）；V0.11.6 后冗余的 watchEpoch 重连兜底清掉（只留 reopen 终态重订阅）；wait-protocol-prompt.ts 改名 turn-discipline.ts
- **交卷工具改名 `wait_for_user` → `submit_work`**（用户拍板）：prompts / 工具注册 / src 文案全量改；**旧名保留一版 alias**（同 handler、升级前启动的会话 in-context 还教旧名、断代会交不了卷、下版本删）；sdk-message-handler 的交卷特判两个名字都认
- **事件流滚不到底修复**：EventStream 根节点是 `h-full`、底部加输入条后总高超 100%——外层包 `min-h-0 flex-1` 容器给它确定高度
- **问一问 run 全出口保护（第二轮全面检查扫出的隐患）**：consumeSessionRun 加 `questionRun` 标——纯答疑 run 被停 / 失败时**绝不动 action**（原 cancel 分支会 finalizeStaleActions 把 awaiting_ack 审阅位打成 cancelled、error 分支同理打成 error——答疑期间点停止 / 网络抖动就会误伤任务本体）、不关会话、runStatus 按当前 action 状态归位（restoreRunStatusAfterQuestion、含 error 位）
- **待讨论候选（用户拍板「记下后面翻出来」）**：chat / task 双 runner 合一（最大代码冗余、双份逻辑漂移是 bug 温床）
- **说话入口合一（TaskTalkComposer）**：原「再聊聊」弹窗（+Cmd/Ctrl+J）与「问一问」输入条 90% 重复、二合一成事件流底部常驻输入条——**系统按状态自动懂语境**：当前产出等审阅 → 按 revise 送（agent 二分类：问就答、改就改完重新交卷）；其他时刻 → [USER_QUESTION] 纯提问；显式选模型 → 一次性答疑 agent。支持贴图（粘贴 / 附图）。revise-dialog.tsx 删除
- **prompt 措辞修正**（用户实测 agent 旁白「等你点通过」误导）：_super / action-* 全部清掉「用户点通过」概念、改「认可 = 直接推进（无通过按钮）、旁白禁说点通过」

### V0.11.9（未发版、攒着）：任务内「问一问」+ 设置页整理（2026-07-08、用户大方向讨论第一批）

- **任务内「问一问」**（用户痛点：想就任务问点问题、以前必须推进 action 再嘱咐「只回答别改代码」）：
  - 任务页事件流底部轻量输入条（`task-question-composer.tsx`、单行 textarea、agent 跑动中禁用、终态隐藏）
  - `POST /api/tasks/[id]/question` → `deliverTaskQuestion` → send `[USER_QUESTION]` 给存活会话（约束内联：只答不动手、不调动作工具、答完自然结束；_super.md 同步教、protocol-signals 加常量 + 一致性测试）
  - 不新建 action、不动任务进度：回答期间 runStatus=running、答完 consumeSessionRun 按最后 action 状态归位（awaiting_ack → awaiting_user、completed → idle——后者是本次补的 tail 分支、也顺手修了「等审阅期间任何 send 后 runStatus 卡 running」的隐患）
  - 拒绝口径：agent 在跑 / ask 弹窗未答 / 无会话且 resume 不了（409 提示推进或重启阶段）
- **问一问兜底：一次性答疑 agent**（用户拍板「接不回来另起一个没问题」）：会话接不回时 `startOneShotQuestion` 起轻量 Q&A agent——带任务事件日志 / artifact 目录路径、只读答疑铁律、**不注册会话不落锚点**（防被「续用推进」误当正式会话）、答完 close、runStatus 答完兜回提问前状态。语义澄清（用户问「这算重启吗」）：不算——重启当前阶段 = 换 agent 重做产出、问一问 = 只聊不动产出、两者并存
- **诊断包一键导出**（用户点名「让同事找日志太麻烦」）：设置页顶部「导出诊断包」→ `POST /api/system/diagnostics-export` → 单个 txt 落 ~/Downloads（版本 / IDE 探测含 exec 路径 / **脱敏**配置概要 / main.log 尾部 300KB）、toast 路径 + 自动复制。`server/diagnostics.ts`
- **IDE 打开「没反应」诊断增强**（同事 Windows 复现待定位）：探测结果落日志（每次探测打 exec 路径）+ spawn 静默失败探测（1.5s 内 error / 非零码退出 → 报错 toast、不再假成功）
- **设置页整理**（sub-agent 执行、已逐 diff 审过）：删安全警示式啰嗦文案、`?focus=<卡片>` 锚点定位 + 2s 高亮、「去设置页」提示改可点快捷跳转（toast action / 空态内联链接、`settings-link.tsx` 统一拼 URL）
- **GitLab host 可不填**（sub-agent 执行）：`resolveEffectiveGitHost` settings 显式值 > 仓库 origin remote 推导（`git-remote.ts` 纯函数 + `GET /api/repo-remote-meta`）；设置页「从仓库检测」按钮、advance-dialog ship 准入同口径
- **MCP 自管 + Cursor 导入**（sub-agent 执行；V0.13 起运行时不再合并 Cursor、见 V0.13-P0 段）：`settings.mcpServers`（config.json）可视化增删 + 「从 Cursor 导入」、aiFlowChat 保留名不可占用、task/chat/OAuth/健康探测全部读自管有效集

### V0.11.8：IDE 跳转去协议依赖 + 自动探测（2026-07-08、同事 Windows 实测「idea:// 打不开」）

- **根因**：`idea://` 协议只有 JetBrains Toolbox 会注册——直接装 IDEA 的 Windows 机器点跳转弹「找不到应用」（两位同事实测）
- **方案（本地 app 不需要经过浏览器协议）**：
  - `src/lib/server/ide-tools.ts`：探测本机装了哪些 IDE（常规安装位 + JetBrains Toolbox 目录 + PATH、60s 缓存）+ `openInIde` 后端直接 spawn 可执行文件（带 `--line`；Toolbox .cmd 脚本经 cmd /c；mac 用 `open -na`）
  - 跳转双通道（`JUMP_IDE_USES_PROTOCOL`）：cursor / vscode 协议注册可靠、仍走 deep link；JetBrains 系（idea / webstorm）走 `POST /api/system/open-in-ide` 后端拉起、协议没注册也能开
  - 渲染统一走 `getIdeAnchorProps`（`src/lib/ide-open.ts`）：协议工具返 href、后端工具返 onClick——artifact 路径链接 / 事件流附件 / 工作区「在 IDE 打开」五处收口
  - `JumpIde` 扩成 cursor / vscode / idea / webstorm；设置页下拉按 `GET /api/system/ide-tools` 探测结果动态列、未装的置灰「（未检测到）」、不再写死两个
- 同批攒着的：黄点收窄 + approve 归 idle、常用模型快捷位、提测黄条删除（见下）

### V0.11.8（未发版、攒着）：黄点收窄 + approve 归 idle（2026-07-08、用户点名「黄点什么时候消失」）

- **背景**：V0.11 后 awaiting_user 成了常态静息位（chat 每轮说完 / task 交卷等 ack / approve 后都停在这）——侧栏琥珀脉冲点按旧条件（runStatus=awaiting_user 就亮）几乎满屏常亮、失去注意力信号价值
- **改法**：
  - server：approve 后 runStatus 归 idle（action 已 completed、无 ask、没有任何「在等你」的东西；原来永远停在 awaiting_user、顶部「等待回复」badge 也误导）
  - 侧栏琥珀点只在「需要你行动」时亮（task 模式限定）：lastAction awaiting_ack（等你审阅）或 running + awaiting_user（ask 弹窗等答案）；chat 静息不亮

### V0.11.8（未发版、攒着）：常用模型快捷位——按使用次数自动排（2026-07-08、用户点名「切模型太麻烦」）

- **交互**：模型选择器（ModelSelect `quickPicks` 开关）上方常驻 2 个 chip = 使用次数 top2 的「模型 + 参数组合」（Fable High 和 Fable Low 算两个条目）、点一下连参数一步选中、不用开下拉搜。用户拍板「自动记录选择次数做排序」、零配置无需手动星标
- **计数**：`settings.modelUsage`（config.json、上限 20 条防膨胀、淘汰次数最少）+ `recordModelUsage`/`getTopUsedModels`（local-store）。只在**真实使用**时 +1：推进起新 agent / 重启阶段 / 新建任务 / chat 换模型；在下拉里点着玩不计
- **生效面**：推进弹窗 / 重启阶段弹窗 / 新建任务弹窗（full 变体）；chat 底部 compact 选择器不加 chip（空间紧）但换模型计数照记

### V0.11.7：修「秒答 ask 弹窗撞在飞 run」——第一次提交报「没有活跃会话」、重试才过（2026-07-08、用户线上实测）

- **现象**：agent 调 ask_user 后弹窗立即弹给用户、但本回合 run 还要再跑几秒才 finished（收尾旁白 + stop-check 往返）——用户手快秒答、`sendToTaskSession` 撞上 `runningTasks.has` 直接拒 → 409「没有可续接的 agent 会话」、几秒后重试就成功（线上日志实锤：ask 14:16:41 → 首答 14:16:52.420 被拒 → run 14:16:52.9 才排空 → 重试 14:16:59 成功）
- **修复**：`sendToTaskSession` 入口不再见 run 就拒、改 `waitForRunToDrain`（300ms 轮询等排空、90s 上限兜底）——协议间隙由 server 消化、不再把用户答案弹回去。推进 / 再聊聊路径本来就在 run 结束后才可操作、等待为 no-op 零影响
- **顺带删「build 后没 review」黄条整链**（用户拍板「文案去掉」）：判定只认 status=completed、刚交卷 awaiting_ack 的 review 也被误报「没复核」（实测 review #20 刚跑完没 ack、提测弹窗仍黄条）——`GET /ship-precheck` route / `getShipPrecheck` / `ShipPrecheck` 类型 / dialog 黄条全删

### V0.11.6：修 V0.11 回归「done 即断流」——ask 弹窗答完永远卡「提交中」（2026-07-08、用户线上实测踩到）

- **现象**：task 模式 ask 弹窗答完后按钮永远「提交中…」、弹窗关不掉（by design 不可 dismiss）、页面再也不更新；后端其实全链路正常（答案已送达、agent 已继续跑完交卷）
- **根因（V0.11 语义冲突）**：watch-task SSE 沿用旧「publish done → 关流」+ 客户端 hook「收到 done → 不再重连（靠 reconnectKey）」。旧模型 run=整个 action、done 很少见；V0.11 起 run=一个回合、**agent 每说完一轮都 publish done** → 页面在任意回合后断流、后续 `agent.send` 起的新 run 事件全收不到。advance / restart / chat 自动启动路径恰好有 `watchEpoch++` 兜底才没暴露、ask-reply / revise 等路径没有 → 弹窗卡死（Electron 还禁了 cmd+R、用户没有自救手段）
- **修复（回合结束 ≠ 订阅结束）**：
  - 服务端 watch-task：done 帧照发、**只有 task 业务终态（merged/abandoned）才关流**、其余保持挂着跨 run 存活
  - 客户端 use-task-watch：只有「终态 done」才停止订阅、回合级 done 不停、被动断流照常退避重连
  - reopen（终态恢复）补 `watchEpoch++`（终态时订阅已按终态停、恢复后强制重订阅）；chat-view / page 的旧 epoch 兜底保留不动
- 顺带：上下文文档弹窗支持点条目看详情（全文 / URL 打开+复制 / 图片大图、返回键回列表）——用户点名「加了就没法看详情」

### V0.11.5：揪出安装包隐性膨胀根因——CI npm install 重装全依赖（2026-07-08）

- **异常信号**：V0.11.4 压缩优化后线上包 192/189.5MB、远超本地实测 118/112MB → 挂载线上 dmg 对账：**app-server 532MB**（本地组包只有 79MB）
- **根因（自 v0.7.6 起每一版都中招）**：CI「修平台依赖」步在 dist/app-server 里跑 `npm install @cursor/sdk-<platform>`——standalone 的 package.json 是全项目的、npm 装单包时顺手把「缺失」的全部 dependencies 重装成**完整包**（full next 152M + @next/swc 平台二进制 124M + lucide-react 36M + typescript 23M…）、~450MB 死重进包。用户「Windows 装得特别久」主根因就是解包落盘 ~770MB
- **修复**：`npm install` → `npm pack` + tar 解到 `node_modules/@cursor/<平台包>`、零依赖解析只落平台包本体；实加载验真步保留
- 效果：解包 771MB → ~310MB、安装包 190+ → ~110-120MB（真·减半、叠加 V0.11.4 压缩优化）

### V0.11.4：安装包减半（2026-07-08、用户点名「包太大、装太久」）

- **win exe 213.6MB → 实测 112MB（-48%）**：`compression: maximum`（electron-builder.yml 全局）。回收 v0.8.10「7z 降到 level 3 提安装速度」特例——release 体积历史证明那次前后都 213MB、没变小也没装快（LZMA 解压速度和压缩级别基本无关、安装慢卡在落盘 300MB + Defender 扫描）
- **mac dmg 215MB → 实测 118MB（-45%）**：格式 ULFO（LZFSE）→ UDBZ（bzip2）。实测挂载 25s + 全量拷出 12s、安装/自更新多花半分钟换下载少 ~100MB。⚠️ ULMO（LZMA）实测更小（97MB）但 electron-builder 26.15.2 schema 只认 UDBZ/UDCO/UDRO/UDRW/UDZO/ULFO、CI 直接拒（踩过、v0.11.4 首次打包双平台全挂重打 tag）
- assemble 布局顺带删 sourcemap（*.map、生产死重）
- 代价：CI 打包每平台 +3-5min；天花板说明：压缩后 ~100MB 基本到底（Electron/Chromium 底座占大头、再小要换底座、不动）

### V0.11.3：依赖目录克隆多语言泛化（2026-07-08、用户点名「通用项目、别只考虑前端」）

- worktree 依赖秒级克隆从写死 `node_modules` 泛化为**安全克隆白名单**（`CLONABLE_DEP_DIRS`）：`node_modules`（JS）/ `vendor`（PHP composer / Ruby bundler / Go vendor 模式）/ `Pods`（iOS）——都是可重定位目录、探测到就克
- **明确排除 `.venv`/`venv`**（Python 虚拟环境 shebang/activate 写死绝对路径、克隆过去是坏的、比不克更坑）——Python 走 agent 自建；Java/Go/.NET 依赖存全局缓存、天然不需要克隆
- `EnsureWorktreesResult.clonedNodeModulesRepos` → `clonedDeps: { repoPath, dirs }[]`、事件流 / prompt 仓库段措辞同步改「依赖目录」；集成测试补 vendor 正例 + `.venv` 反例
- 不加设置项（白名单够用、疼了再开 per-repo 配置）

### V0.11.2：Windows / macOS 兼容性全面扫描修复（2026-07-08、用户点名全查）

- **P1 工作区指纹 / status hash 在 Windows 静默失效**：原实现 `spawn("sh", ["-c", 多行 POSIX 脚本])`——Windows 没有 `sh`、`2>/dev/null` 也非 cmd 语法 → fingerprint 恒 null、review 只读硬校验 / build 兄弟仓越权检测形同虚设。重写成纯 Node 逐条 `execFile git`（唯一要喂 stdin 的 `hash-object --stdin-paths` 单独 spawn）、平台无关；顺带删掉 `buildCheckEnv`（PATH 用 `:` 拼 + 读 `HOME`、Windows 分隔符是 `;`、会把 PATH 首项写坏）——现在只跑 git、不需要自拼 PATH。新增 `tests/action-checks.integration.test.ts`（真 git 仓锁指纹语义 5 条）
- **P2 kill-orphans 在 Windows 白跑报错**：依赖 `ps` + `lsof`、win32 入口直接跳过（孤儿树杀由壳退出时 taskkill /T 兜底、不值得接 wmic/CIM）
- **P2 预览 dev server 在 Windows 弹控制台黑框**：`detached: true` 在 win 会给子进程开独立控制台——改 win 不 detach + `windowsHide`（树杀本就走 `taskkill /T`、不依赖进程组）；其它 git spawn 也补了 `windowsHide` 防闪框
- 确认无问题的面：task-worktrees（gitdir 正反斜杠都认）、path-utils（盘符/反斜杠归一化齐全）、hooks 脚本（纯 Node + win 分支）、Electron 壳（netstat/taskkill 分支齐全）、node_modules 克隆（darwin 门控、其它平台回退 agent 自装）
- typecheck / lint 全绿、vitest 148 全绿

### V0.11：wait 协议退役——回归「create + 多轮 send」正常流程（2026-07-07 用户拍板、当日实装）

- **动机**：Cursor 已去掉按次计费、「单 Run 永生 + wait_for_user 挂 shell curl 长轮询省 send」的历史前提消失；worktree 隔离（V0.10）后现场永久保留、Run 随时可断可续；且长挂 curl 是全系统最脆的机制（升级假卡死 / 僵尸 zsh / premature wait / 失效 ask 弹窗死循环等事故大户）。用户原话「首次是 create、后面就都是 send、改回正常流程」。
- **新模型**：
  - **agent 会话跨 run 存活**：`agentSessions`（task-stream globalThis）持有 Agent 实例；`runningTasks` 只表示「有 run 在跑」。run 自然结束不 close agent、下一次用户操作 `agent.send()` 续上（SDK 官方多轮语义）；stop / error / finalize / 换模型才关会话。app 重启丢会话 → 沿用旧 fresh-agent + events.jsonl 恢复路径。
  - **wait_for_user 改「交卷」语义（非阻塞）**：完成 action 调它（带 action_id）→ 后台跑 check + 切 awaiting_ack（同今天）→ 返回「交卷成功、立即结束本轮回复」→ run 自然 finished = 正常（旧模型里是 error）。不带 action_id 的「待命态」概念删除。
  - **ask_user 改「弹窗 + 结束回复」**：注册 pendingAsk（askId/token 校验保留）→ UI 弹窗 → 返回「结束本轮回复」；用户答案经 `agent.send([ASK_USER_REPLY]…)` 送达新 run。
  - **用户操作 → send**：推进（续用会话）= send [NEXT_ACTION…]；再聊聊 = send [ACTION_ACK revise]+feedback；ask 答案 = send [ASK_USER_REPLY]；chat 每条消息 = send。通过（approve）纯服务端落状态、不再需要通知 agent。终态（merged/abandoned）不再发 [TASK_DONE]、直接 cancel 活 run + 关会话。
  - **chat 模式回归普通对话**：agent 无需任何 wait 工具、说完自然结束 turn；run 结束 → runStatus=awaiting_user 等下一条消息。premature-wait 兜底 / 概括 message / recency 提醒全部删除。
  - **stop-hook 语义保留但收窄**：只拦「当前 action 还在 running（没交卷）且无 pendingAsk」的提前退出；交卷后 / ask 后 / chat 模式放行。
- **删除面**：wait-ack 长轮询 route、pendingMap/token/grace/keepalive 状态机（chat-pending 1049→370 行、pendingAsks 轻量表保留）、premature-chat-wait 模块 + 测试、SHELL_WAIT_GUIDE/KEEPALIVE/STALE/INVALID_TOKEN/TASK_DONE 信号、prompts 里全部 curl 协议段（_super.md 重写、action-*.md 交卷语义）。
- **实装要点**：`agentSessions`（task-stream V4）+ `consumeSessionRun`（首 run / send 共用消费管道）+ `sendToTaskSession`；chat 侧 `RunningChatRecord` 变会话记录（agent + runActive）+ `sendChatMessage` + `consumeChatRun`；「run 自然 finished 且 lastAction 还 running」时豁免两种正常情况（后置 check 在跑 = 刚交卷、pendingAsk 在等答案）才判「没交卷就跑了」；stop-hook 同口径豁免。approve 纯服务端落状态。协议信号瘦身到 3 个（ACTION_ACK_REVISE / USER_REPLY / NEXT_ACTION 前缀 + 附件段头）、一致性测试改守「旧协议字样不得残留」。
- **V0.11.1 会话持久化 + 空闲回收（同日、用户拍板 abc 全做）**：
  - **Agent.resume 跨重启续会话**：`Task.sessionAgentId` 落盘（create/resume 时写、停止/终结/报错/换新 agent 清、空闲回收保留）；task 侧 `resumeTaskSession`（重建 mergedMcp + `registerSessionBridges` 重注册 handler/notifier——从 internalStartAgent 抽出的共用工厂）、chat 侧 `resumeChatSession` + `registerChatNotifier`。ack / ask-reply 路由随 client `bootArgs`（apiKey/model/gitHost/gitToken、task-store 内部自动附）拿恢复凭据；advance 续用 / chat-reply 天然有。服务重启后「再聊聊 / 答弹窗 / 续用推进 / chat 消息」全部无缝接回原会话
  - **⚠️ resume 两个必传（实测踩过、AgentNotFoundError / ConfigurationError）**：① `local.cwd` 必须和 create 时一致（本地 agent 按 cwd 定位持久化存储）；② `model` 必须显式传（恢复的 agent 不保留 model、send 会炸）——task 侧优先用最近 action 的 agentModel、chat 侧用 bootArgs.model。已用「记暗号 → 重启 app → 问暗号」实测全链路：resume 成功（autoStarted=false）+ 上下文保留
  - **会话空闲回收**：task / chat 各一个 sweeper（10min 扫、闲置 2h close、keepPersisted——下次操作 resume 接回、体感无差）、降常驻 agent 子进程数
  - **boot recovery 不再误伤**：只有 `running`（run 真在跑时进程死了）才标 error；`awaiting_user` 是新模型正常静息态、保留原状（resume 可续）
  - **preview Windows 杀进程树**：`kill(-pid)` 负号语义 win 不支持、改 `taskkill /T /F`
  - 顺手清了旧协议死代码 / 误导注释（route-helpers KEEPALIVE 常量、readRecentEvents、十余处注释、README 关键属性段）
- typecheck / lint / vitest 143 全绿；chat 多轮 send 续接实测通过、task 模式冒烟因 TCC 权限（锁屏 + 重签名）只验到 agent 启动 + 工具调用正常、见 learned-conventions 新增踩坑条目。

### V0.10.1：自更新「稍后重启」防挂死闸 + updates/ 启动清扫（2026-07-07、线上事故沉淀）

- **事故**：正式 app（v0.9.10 进程）7-6 早自更新到 v0.9.14 后用户点「稍后」没重启——mac 自更新是**原地替换 /Applications 里的 .app**、老进程继续跑在被替换的 bundle 上、此后 SDK 沙箱 zsh state-dump helper 因 bundle 失配**永久挂死**（跟 learned-conventions 里「test 包重打不退老实例」同机制）：每起一个 agent run、第一批 shell 调用就永远不返回、任务假死「运行中」（next-server 下挂一排僵尸 `dump_zsh_state`）。7-7 早用户跑「上线审查」action 连卡两次、排查确诊。
- **修复（marker 硬闸）**：壳 `macSelfUpdate` 替换成功后写 `<data>/update-pending-restart.json`（含新版本号）、壳下次启动删；server 在**所有起新 agent run 的入口**查 marker、存在直接拒绝并提示重启——`advanceTaskInner` / `restartCurrentActionInner` 开头 throw（API 400 透传 toast）、chat-reply 懒重启分支（拦在杀健康旧 Run 之前）+ 终态自动启动分支返 409。已在跑的 run（更新前起的、仍健康）不受影响。新模块 `src/lib/server/update-pending.ts` + `tests/update-pending.test.ts`。
- **顺带**：壳启动 `cleanupUpdateLeftovers`——清 updates/ 残留（`old-*.app` 暂存旧包 / `mnt-*` 挂载点先 detach 再删 / 残留 dmg；替换现场 rm 偶发失败早前被静默吞、实测积了 4 份 200MB+ 旧包）、并删待重启 marker；替换现场 rm 失败改记日志不再静默。
- typecheck / lint / vitest 155 全绿（改动含 electron-app/main.js、`node --check` 过）。


### V0.10：任务 worktree 隔离（2026-07-06 实装）

- **动机**：agent 直接在用户配置的仓库目录里干活（`local.cwd = getEffectiveCwd(repoPaths)`）——同仓两个 task 并行必互踩（checkout 互切、A 的现场被 B 掀掉）、agent 和用户本人抢同一工作区、review 指纹易被无关改动误触。这是单机并行使用的物理天花板。
- **核心模块 `src/lib/server/task-worktrees.ts`**：每 (task × 仓) 一个 `git worktree`（同一仓库数据库长出多个独立工作目录、历史/分支引用共享、HEAD/index/工作文件独立、git 原生保证同分支不能双检出）：
  - 路径 `<数据目录>/worktrees/<taskId>/<仓名>`（仓名重名加 `-2` 后缀、`getUniqueRepoDirNames` in path-utils 前后端共用）——多仓 task 的 cwd = `worktrees/<taskId>/` 公共父目录、单仓 = worktree 自身、`getTaskCwd(task)` 统一封装（非隔离 task 原样走 `getEffectiveCwd`）
  - **`ensureTaskWorktrees`（幂等）**：advance / restart 时 runner 在起 agent 前调——分支名复用 branch-template 引擎渲染（storyId 抠取抽成 `extractFeishuStoryId` 进 branch-template.ts、action-gates 同源复用）、`fetch origin <base>` best-effort（离线回退本地 base）、分支已存在则直接挂载 / 不存在 `worktree add -b`、已有 worktree 直接复用；同 task 后续 action 零成本复用
  - **建分支从 prompt 软约束升级为 harness 保证**：隔离 task 不再注 build checkout hint、`action-build.md` 准入条件按「隔离 / 原仓直跑」两模式分写；prompt 仓库段（`renderRepoSection`）对隔离 task 说明「分支已检出、别自己 checkout、缺依赖自己装」
  - **路径归一**：agent 报的是 worktree 路径、后端记录/校验要原仓路径——`resolveOriginalRepoPath` 在 submit_mr 入口归一、review 指纹 / 起点基线 / 孤儿收割走 `getTaskWorkRepoPaths(task)`
  - **清理**：task 终结（merged/abandoned）/ 删除时 `worktree remove --force` + `prune`（**任务分支保留**、reopen 可重建续推）；boot recovery 扫 `worktrees/` 下不属于存活 task 的孤儿目录清掉
  - **删前 WIP 快照保底**（全项目 bug 扫描修的 P0）：build 铁律不 commit → 未 ship 的产物只以未提交改动活在 worktree 里、`--force` 删除会连带销毁。`snapshotDirtyWorktree`：删前 `status --porcelain` 查脏、脏则 `add -A` + `commit --no-verify`（带兜底身份、绕业务仓 hooks）落 WIP 快照到任务分支——「分支保留 = 产物保留」才真成立、reopen 重建检出即无缝续推。finalize / deleteTask / boot 孤儿清理三条路径都走
  - stop-hook 的 `addGitExclude` 学会解析 worktree 的 `.git` 指针文件、exclude 写到主仓公共 git dir（解析统一走 `parseMainGitDirFromPointer`——git 在 Windows 也写正斜杠、不能用 path.sep 匹配）
  - 仓短名去重改探重循环（`getUniqueRepoDirNames`）：旧「第 N 次出现拼 -N」会跟真实目录名 `web-2` 撞车、两仓静默映射同一 worktree
- **顺手修「删任务要删两遍」老 bug**（用户实测反馈）：DELETE route 的 cancel 只是发信号、run 的 finally 迟到写 events.jsonl 会跟递归删除撞车（目录删一半 + ENOTEMPTY → 首删报错、任务内容被清空、二删才成）——route 删前 `waitForTaskToStop` + `waitForChatToStop` 等 run 真退、`deleteTask` 的 `fs.rm` 加 `maxRetries: 5` 双保险
- **三个拍板设计点**（2026-07-06 用户确认）：
  1. node_modules（untracked、不跟过来）：第一版不自动装、prompt 告知 agent 缺依赖自己 install；疼了再上 per-repo 初始化命令
  2. `.env*` 本地配置：创建时从原仓根目录拷（仅根层 `.env*` 文件、白名单 per-repo 可配留到有需求再做）
  3. 任务分支恰好被用户本人 IDE 检出：`worktree add` 失败、报错透传 UI（提示在主仓切走）、不默默降级
- **逃生口**（用户拍板「留个逃生口」）：新建任务弹窗 MCP 块下加勾选「直接在原仓库运行」、默认不勾（即默认隔离）——适合「让 agent 接着我手头现场继续干」；chat 模式恒不隔离。`Task.isolateWorktree`（新建 task 默认 true、老 task undefined 走旧路径、不写 migration）
- **V0.10.1 配套体验（同日追加、用户实测 worktree 后的三个痛点）**：
  - **node_modules 秒级克隆**（`cloneNodeModules`）：建 worktree 时原仓有 node_modules 就 APFS copy-on-write 克隆（mac `cp -Rc`、clonefile）——不走网络、秒级、磁盘块共享、postinstall 产物原样带过来（实测痛点：umi 大包重装久 + 新环境 postinstall 偶发失败导致 build 校验被 skip）。独立副本互不污染、失败静默回退 agent 自装、非 mac 跳过
  - **`Task.workCwd` 计算字段**（hydrate 时 `getTaskCwd` 算、不落盘）：client 拿 agent 实际工作目录（dataRoot 只有 server 知道）
  - **任务页工作区快捷操作条**（`workspace-actions.tsx`、路径行下方）：「在 IDE 打开」（cursor:// deep link 直开 worktree）＋「复制路径」＋「预览」
  - **单预览位**（`preview-manager.ts` + `/api/preview` + 设置页 per-repo「预览启动命令」）：全局最多一个 dev server、点任务「预览」自动停旧起新（对齐单分支心智、端口不撞）。进程组隔离（detached + kill(-pid)）、pidfile 兜底（app 重启杀残留、boot recovery 调 `killStalePreview`）、日志环形缓冲 + URL 探测（探到 localhost 地址 UI 出「打开」）。app 不理解命令语义、只执行配置
- **测试**：`tests/task-worktrees.test.ts`（纯函数、含短名撞车 / gitdir 指针解析）+ `tests/task-worktrees.integration.test.ts`（真临时 git 仓跑 ensure/remove 全流程：建/幂等/同分支冲突报错/脏工作区 WIP 快照/清理留分支/reopen 重建续接快照内容/node_modules 克隆）。typecheck / lint / vitest 160 全绿。
- ~~后续期次 ①「在 IDE 打开 worktree」按钮 ② 单预览位~~——**已在 V0.10.1 当日做完**（见上）。剩余方向：③ 飞书收件箱一期（app 内列「指派给我的 story」+ 一键建 task）→ 二期（后台轮询自动建 task + 自动跑 plan、停在 awaiting_ack 等人审）——二期自动并发建 task 恰好依赖 worktree 隔离、顺序正确

### v0.9.14：自定义 action 增强——编辑器补全 + skill 缺失兜底 + 导入导出（2026-07-03、通用化讨论落地第一批）

- **背景**：通用化方向下自定义 action 可能是非研发用户（测试 / BI）的全部工作流。走查出三块短板：编辑器可发现性差（模板变量没提示、freshAgent 有字段没 UI）、引用的 skill 别人机器没有时 agent 拿悬空引用瞎找、团队没有轻量共享路径。同轮讨论还拍板了「建任务仓库改可选、飞书 story 保留必填」——**动面大、留到下一轮单做**。
- **编辑器小改**（`custom-action-editor.tsx`）：
  - 模板变量 chips 加过又删（用户实测「不知道是干嘛的、没太大用处」）——任务标题 / 仓库路径 / artifact 目录这些上下文 super prompt 本来就有独立段落传给 agent、playbook 不需要点位引用；运行时 `{{var}}` 替换链路保留（跟内置 prompt 同一条 fillTemplate）、手写仍生效、只是不宣传
  - `freshAgent` 补开关「每次推进都用新 Agent」（字段 / API / 运行链早就支持、一直没 UI 改不了）
  - 新字段 `CustomActionDef.placeholder`（推进输入框提示、轻量参数化——告诉使用者该填什么）：fs 层 parse/serialize + POST/PATCH 入参 + advance-dialog `buildPlaceholder` custom 分支读定义、缺省回通用文案
- **skill 缺失兜底**（导入别人的定义 / 换机器场景）：
  - **agent 侧静默过滤**：`skills-loader` 新增 `listAvailableSkillNames(repoPaths)`（平台 + 全局 ∪ 各绑定仓 `.cursor/skills/`、repo 层算进来防误杀）、`loadCustomActionPlaybook` 渲染点名段前按集合过滤——缺的名字不进 prompt、agent 无感零幻觉
  - **用户侧显式提示**：/actions 页自定义行显示 skill chips（缺失的灰显划线 + tooltip「本机未找到、推进时自动跳过」）；编辑器 MultiSelect 把「已勾但本机没有」合成灰项显示（不合进 options 这些勾选会隐身）
  - 定义文件不动（换机器 / 同事装了 skill 引用又活）——机器看不见缺的、人看得见缺的、文件不动
- **导入 / 导出**（团队点对点共享、比 repo `.cursor/actions/` 层更轻、先做这个）：
  - 定义本来就是单个 md 文件（frontmatter + playbook）、天然交换格式——飞书传文件即可共享
  - **都以文件夹为单位**（用户拍板「批量就用文件夹的形式」）——导出：只有 /actions 页顶部一个入口（不做行内单个导出、同轮拍板）、先弹勾选（`export-actions-dialog.tsx`、默认全选 / 全选 checkbox 带 indeterminate、用户反馈「一键全部太糙」当轮改）、确认后原生目录 picker、每个写 `<label>.md`（重名自动 -2 后缀不覆盖）；导入：顶部「导入」、原生 picker 选文件夹、server 扫目录第一层 md 逐个解析（借 `parseDef` 清洗、不递归）、**id 一律重新生成**防撞、单文件失败不影响其余（toast 汇总）；顺带补了 `ui/checkbox.tsx` 基础组件（base-nova、项目此前没有）
  - 新路由 `POST /api/custom-actions/import`（body paths、1MB/文件上限）+ `POST /api/custom-actions/export`（body ids + dir）、绝对路径校验、信任模型同 `/api/repo-branches`（本地单用户桌面 app）
- typecheck / lint / vitest 133 全绿。repo 层 action（`.cursor/actions/` 跟仓走）暂缓、看导入导出的实际使用效果再定。

### v0.9.13：删「跑项目命令」的确定性检查（2026-07-03、用户拍板「lint / typecheck 这类删掉」）

- **背景**：用户实测「公司项目几乎全部不通过」——CheckRun 对全仓跑 typecheck / lint、存量项目基线本来就红（历史债）、agent 只改两个文件也永远红、红色失去信息量、ship 还每次都要 override 填原因。加上工具通用化方向（非研发用户）、「研发流程假设」不再成立。拍板范围 = 档 A：**删所有「跑项目命令」的检查、保留「agent 交付诚实性」检查**（artifact 落盘 / 必备段 / review 只读指纹 / MR URL 验真等全保留）。
- **删除面（types → server → API → UI 全链）**：
  - types：`CheckCommand` / `CheckCommandKind` / `CheckCommandResult` / `CheckRepoResult` / `CheckRunSummary` / `CheckOverride` / `Task.repoCheckCommands` / `RepoConfig.checkCommands` / `CustomActionDef.checkCommands` / `ActionRecord.checkRun` / `ActionRecord.checkOverride` 全删；`ShipPrecheck` 瘦身成 `{ reviewMissing }`。
  - server：`repo-check-detect.ts` 整文件删（自动检测）；`action-checks.ts` 删 `runRepoChecks` / 污染检测 / `--fix` 预判、`checkBuild` 只留 artifact 必备段 + 兄弟仓越权、`checkCustom` 只留 artifact 非空；`action-gates.ts` 删 `checkShipCheckGate`（ship override 门禁）；`task-fs.sanitizeCheckCommands` / createTask 检测链 / `addRepoCheckCommands` patch 链删；`task-fs-core` 删 `getCheckLogPaths` + meta 字段。
  - API：advance 路由删 `checkOverride` 入参、tasks 路由删 `repoCheckCommands` / `addRepoCheckCommands`、custom-actions 路由删 `checkCommands`、ship-precheck 只返 `reviewMissing`。
  - UI：`check-run-summary.tsx` / `repo-check-commands.tsx` 两组件删；repo-card 检查命令编辑区删、advance-dialog ship override 区删（reviewMissing 黄条保留）、custom-action-editor 校验命令字段删、task-display 删 `CHECK_STATUS_LABEL/VARIANT`。
- **保留**：`runActionPostCheck` 后台异步框架（runningChecks 去重 + abort、checkReview 多仓 git 指纹仍可能上秒）、`runCheckShell` / `computeWorktreeFingerprint` / `computeRepoStatusHash`（review 指纹 + 兄弟仓基线的底座）。老 task 数据里的 `checkRun` 字段读时被 schema 忽略、不写 migration。
- 质量兜底改由 build agent 自查（action-build.md「验证仓库脚本」段让 agent 增量校验、未动）+ review 人审。测试删 `sanitize-check-commands.test.ts` / `repo-check-detect.test.ts`（142 → 133 条全绿）。

### v0.9.12：推进弹窗通用化——删「更多」折叠区 + 删默认 action 推断（2026-07-03、用户拍板「工具往通用走」）

- **背景**：用户在 /actions 页关掉某 action 后、推进弹窗里它收进「更多」且（默认选中项恰好被隐藏时）自动展开——「我关了它、它反而默认展开」反直觉。讨论后用户给出更深的方向：工具要往通用走、不能假设用户是前端研发（测试 / BI 用户可能把内置 action 全关、纯用自定义）、连「按仓库状态推断默认选中哪个 action」的逻辑也不该要。
- **「更多」折叠区删**：`arrangeByLayout` 从返回 `{visible, folded}` 改为直接返回过滤后的可见数组；隐藏语义彻底化——/actions 页关掉的 action 在推进弹窗**直接不出现**、重新启用回 /actions 页开开关（行尾标签「收进『更多』」→「已隐藏」）。
- **默认 action 推断删**：`inferDefaultActionType`（repoStatus 映射 + plan→build→review→ship 顺推）整套删了。默认选中 = **混排可见列表第一位**（用户自己拖的顺序、无业务假设；第一位是自定义 action 也能选中——open-effect 经 `customActionsRef` 读缓存、首次打开列表未拉到时只在内置里选、拉完不追改防跳变）。
- **全部隐藏的空态**：`actionType` 放宽为 `ActionType | null`（null = 无选中、canSubmit 拦）、chips 区显示 EmptyHint 引导去 /actions 页开启或新建。

### v0.9.11：续用 Agent 默认值可配 + 仓库分支字段 Combobox 化（2026-07-03）

- **「续用当前 Agent」默认值可配**：设置页原「提交快捷键」卡扩成**「交互偏好」卡**（`preference-card.tsx`、shortcut-card 删）、加开关「推进时默认续用当前 Agent」（`FeAiFlowSettings.reuseAgentDefault`、默认 false = 保持每 action 新 agent）。advance-dialog 打开时从 settings 读初始勾选、dialog 内仍可临时切；review 强起新 agent 的 server 铁律不受影响。
- **仓库分支字段 → git 分支下拉 + 搜索**：设置页仓库卡的线上 / 测试 / dev 分支、新建 / 编辑任务 dialog 的「已有工作分支」、全部从手填 Input 换成新抽的 `Combobox`（`ui/combobox.tsx`、可搜索 + 可清空 + 列表缺分支时手填兜底「使用 "xxx"」项）。
  - server：`git-branches.ts` 加 `listRepoBranches(dir)`——`for-each-ref refs/heads refs/remotes` 一条命令混列本地 + 远端（去 remote 前缀 / 滤 origin/HEAD / 去重、按最近提交倒序）、不主动 fetch；新只读路由 `GET /api/repo-branches?path=`（设置页配仓时 task 还不存在、按前端传路径查、仅 400 拦非绝对路径）。
  - client：`useRepoBranches(paths)` 批量 hook（行都是 map 渲染的、顶层调一次行内查）——`undefined`=拉取中（先禁用）、`isRepo:false`=非 git（保持禁用、placeholder 提示「非 git 仓库」）、git 仓自动放开。
  - repo-card 分支三字段由「草稿 + blur 落盘」改为选中即落盘（离散选择）；分支模板覆盖字段不是分支名、保持 Input。

### v0.9.10：去掉 Dock 角标（2026-07-02、用户实测反馈）

- **动机**：v0.9.5 加的 Dock 角标 = 「等待回复任务数」、用户实测两点不满：① 点开任务看了、角标还常驻不消（等待语义 ≠ 用户期望的未读语义）；② 「只看 icon 上的角标作用也不大」——进 app 后还是不知道哪个任务在等。讨论过「未读语义 + 顶栏 chip」方案、用户拍板**直接去掉角标**、注意力提醒收敛到系统通知（点击跳任务、这个保留）+ 侧栏琥珀脉冲点。
- 删干净三层：`task-attention-watcher.tsx` 的 setAttentionBadge 调用、`shell-notify.ts` 的 setBadge 封装、`preload.cjs` + `main.js` 的 `set-attention-badge` IPC。

### v0.9.9：task-fs.ts 拆出 core + artifacts（2026-07-02、代码健康度重构第三轮）

- **动机**：`task-fs.ts` ~1850 行（重构后仓库第一大文件）、「路径/schema/锁/事件 IO 底座」「artifact/附件读写」「boot recovery + CRUD + meta patch API」三个切面糊在一起。ROADMAP 代码健康度项收尾。
- **原则同前两轮：纯搬家零逻辑变更**（归一化 diff 核验：仅 `taskDir` 一处换行格式差异、零逻辑差异）。拆完 task-fs 1181 行、task-fs-core 462 行、task-artifacts 302 行。
- **`task-fs-core.ts`（新、底座层）**：数据目录路径常量 + `newTaskId`/`newActionId` 等 id 生成 + 路径 helper（events.jsonl / actions/ / artifact / check log）、`TaskMetaV06` 类型 + zod schema + `readMetaV06`/`writeMeta` 原子读写、`withTaskLock` per-task mutex（globalThis、拆文件不拆状态）、事件流 IO（`readEvents`/`readRecentEvents`/`appendEventLine`）、`hydrateTask`/`hydrateTaskSummary`。**只依赖 types / data-root、不回 import task-fs / task-artifacts**。
- **`task-artifacts.ts`（新、artifact/附件层）**：`saveImageAttachments`（uploads/）、`readCurrentActionArtifact`、revisions 快照（`snapshotActionArtifact`/`listActionRevisions`/`readActionRevisionContent`）、划除挪移（`setActionArtifactExcluded`、`.excluded/` 物理挪移）。只依赖 core。
- **`task-fs.ts`（瘦身后）**：boot recovery + 公开 CRUD（list / get / create / delete）+ `sanitizeCheckCommands` + `appendEvent`（节流）+ 上下文文档 + 各类 meta patch API（setTaskXxx / appendAction / patchAction / upsertMR 等）。
- **引用方改指向、无 re-export barrel**：路径 helper / `readRecentEvents` 用方（action-checks / chat-mcp / chat-runner / task-prompts）改 `task-fs-core`；`saveImageAttachments` / revisions / 划除用方（action-ack / ask-reply / chat-reply / advance / context-docs / action-diff / action-exclude / action-revisions 路由、route-helpers、task-runner 的 snapshot）改 `task-artifacts`；CRUD / patch API 仍从 `task-fs`。
- 验证：typecheck + lint 全绿、vitest 142 全过；完整三步打 test 包、boot 200、任务列表 / 任务详情（core hydrate 链路）+ action-revisions（artifacts 层）冒烟正常。
- 代码健康度三轮重构（task-runner → chat-mcp → task-fs）至此收尾、仓库不再有 >1700 行的 server 文件。

### v0.9.8：chat-mcp.ts 拆出 chat-pending（2026-07-02、代码健康度重构第二轮）

- **动机**：`chat-mcp.ts` ~1970 行（仓库第二大文件）、「pending 等待状态机 + 信号 API」和「MCP server 工具注册 + transport」两个切面糊在一起；routes（wait-ack / ask-reply / chat-reply / action-ack 等）本只依赖前者、却都 import 整个 MCP server 模块。
- **原则同 v0.9.7：纯搬家零逻辑变更**（归一化 diff 核验：除 import 重排外零差异）。拆完 chat-mcp 949 行、chat-pending 1049 行。
- **`chat-pending.ts`（新）**：pending 等待状态机 + 信号 API——`ToolReturn`/`PendingEntry`/`AwaitingSignal`/`ChatTaskAction` 协议类型、globalThis 全局状态（`GLOBAL_KEY` V12 不变、**拆文件不拆状态**）、`registerPendingEntry`/`subscribeWaitAck`/`finalizeEntry`（grace 60s）、`formatToolReturnAsText`、notifier / taskActionHandler 注册表、`submitUserMessage`/`submitAskReply`/`submitActionAck`/`submitNextAction`/`submitTaskTerminate`/`cancelPending`/`cleanupChatTaskState` 等信号 API。**只依赖 types / protocol-signals / wait-protocol-prompt、不回 import chat-mcp / task-runner**。
- **`chat-mcp.ts`（瘦身后）**：MCP server 本体——`buildMcpServer`（五工具注册：wait_for_user / ask_user / submit_mr / set_feishu_testers / set_plan_batches）、`buildShellWaitGuidance`、premature chat wait 兜底检测（跟 wait_for_user handler 强耦合、留这边）、session transport + `handleChatMcpRequest`、`getChatMcpUrl`。
- **引用方改指向**：task-runner / chat-runner / submit-mr-guard / wait-ack / ask-reply / chat-reply / action-ack / stop / tasks[id] 路由的等待状态相关 import 全改 `chat-pending`；`getChatMcpUrl`（chat-runner / task-runner）和 `handleChatMcpRequest`（chat-tool 路由）仍从 `chat-mcp`。无 re-export barrel。
- 验证：typecheck + lint 全绿、vitest 142 全过；完整三步打 test 包、boot 200、MCP initialize + tools/list 五工具齐、wait_for_user 注册 pending → wait-ack 长连接认 token + KEEPALIVE 正常。
- `task-fs.ts`（1851 行）留下一轮。

### v0.9.7：task-runner.ts 拆分四模块（2026-07-02、代码健康度重构第一轮）

- **动机**：`task-runner.ts` 长到 ~2950 行（仓库第一大文件）、prompt 拼装 / 门禁判定 / 流事件底座 / SDK 消息翻译 / 编排全糊在一起、改任何一块都要在 3000 行里找。ROADMAP 代码健康度项。
- **原则：纯搬家零逻辑变更**——按切面把代码原样搬到新模块、只动 import/export、不改任何行为（归一化 diff 核验过：除 log 前缀 `[task-runner]`→`[task-stream]` 外零逻辑差异）。拆完 task-runner 1650 行、只留「编排」。
- **四个新模块（依赖方向单向、无环、都不回 import task-runner）**：
  - `task-stream.ts`（~190 行）：流事件协议类型（`TaskStreamEvent`）+ publish/subscribe + `writeEventAndPublish` + 进程全局状态（`runningTasks`/`subscribers`/`forkPendingTasks`/`runningChecks` 挂 globalThis）+ `truncate`/`stringifyMeta` 小工具 + `waitForTaskToStop`/`forceClearStaleRunnerState`。chat-runner / 各路由的 `publishTaskStreamEvent`/`subscribeTaskStream` 改从这里 import。
  - `task-prompts.ts`（~620 行、纯函数）：模板渲染（fillTemplate / loadActionPrompt）+ `buildSuperPrompt` + `[NEXT_ACTION]` directive 全家（batch / reviewScope / replan / dev）+ `buildRestartActionInstruction` + 任务字段热更快照 diff（`TaskFieldsSnapshot`/`buildTaskUpdateHint`）。
  - `action-gates.ts`（~400 行、纯函数）：`checkActionPrerequisites`（准入门槛 1）+ `checkShipCheckGate`/`getShipPrecheck`（ship CheckRun 门禁）+ `planBranchesForBuild`（build 分支规划 + idempotent checkout hint）。ship-precheck 路由改从这里 import。
  - `sdk-message-handler.ts`（~200 行）：`handleSdkMessage`（SDKMessage → 事件流翻译、artifact 写入检测 / wait_for_user 特判）+ `AssistantBufferCtx`。
- **保守决策**：`internalStartAgent`（含 submit_mr handler / awaitingNotifier / run 消息循环闭包）耦合太深**不拆**、留在 runner；`chat-mcp.ts` / `task-fs.ts` 留后续轮次。task-runner 保留全部对外 API（advance / restart / ack / finalize / reopen / cancel / abortRunningCheck / findTaskIdByAgentId / supersedePendingAsks）、routes 只有 stream / gates 相关 import 改了指向、无 re-export barrel。
- 验证：typecheck + lint 全绿、vitest 142 全过；完整三步打 test 包（grep 核验新代码标记在包内）、boot 200、ship-precheck（走 action-gates）+ watch-task SSE（走 task-stream）冒烟正常。

### v0.9.6：旧 ask 弹窗误杀任务修复 + win 标题栏色差（2026-07-02、同事实测反馈三连）

- **旧提问弹窗复活 → 误杀任务（图 1 报障根因链）**：agent 先后发两组 ask（重问 / 断线重挂）时 pendingMap 单例被新 ask 顶掉、但旧 ask 事件没标作废 → 前端「倒序找第一条未了结」把答完新弹窗后的旧弹窗复活 → 用户答旧弹窗、token 已死 → ask-reply 僵尸判定把 `runStatus=running`（AI 明明在跑）也当僵尸、写「Agent 已断开」+ 任务标 error + 发 done 关流。修三层：
  - **根因**（`task-runner` awaitingNotifier）：写新 `ask_user_request` 前先 `supersedePendingAsks(taskId, "被新提问顶替")`——旧弹窗自动关、不再出现两个弹窗。
  - **前端防御**（`ask-pending.findPendingAskEvent`）：改「只看最新一条 ask」——最新已了结直接 null、旧的未了结 ask 永不复活（pending 单例、旧 token 必死；顺带救活存量脏数据任务）。补回归单测。
  - **服务端兜底**（ask-reply 路由）：僵尸判定收窄——`hasPending(task) || runStatus==="running"`（被顶替 / AI 在跑）→ 只补 `supersededAskId` 作废标记 + 409 温和提示、**不标 error 不关流**；真僵尸（`awaiting_user` 且全无 pending）维持原 410 + error。判定前重读 task 防 retry sleep 期间状态漂移。
- **重启按钮报「请用再聊聊」（图 2、是图 1 的下游）**：误杀关流后页面停在旧快照（action=running + runStatus=error）→ 重启按钮误亮、点时服务端 action 实际已 awaiting_ack → 被闸拒。修根因后主链路消失；另加自愈——重启失败 catch 里 `refresh()` 重拉任务对齐真实状态。
- **win 右上角窗口控制按钮底色不一致**：写死 hex 跟主题真实背景对不上——深色 `--background` = oklch(0.17 0.005 264) 精确换算 `#0e0f12`、代码写的 `#17181c` 偏亮一截。修 `main.js`（HEADER_BG_* + LOADING_BG_* 一并对齐）+ `app-header.tsx`（TITLEBAR_OVERLAY_COLOR）为精确换算值（深 `#0e0f12` / 浅 `#f3f4f5`）、注释钉住「改主题色两处要一起换算」。
- 事件流 ask 卡片失效文案「这组提问已失效（断线重启）」→「这组提问已失效」（作废原因已多于断线重启一种、具体原因看相邻 info 事件）。
- 验证：typecheck + lint 全绿、vitest 142 全过（含新回归用例）；test 包实测——伪造「两组未了结 ask + running」现场答旧弹窗 → 409「这组提问已失效、AI 已继续工作」+ runStatus 保持 running + 补作废标记；真僵尸场景 → 410 + error（行为不变）。

### v0.9.5：任务注意力系统通知 + Dock 角标（2026-07-02）

- **痛点**：agent 停在「等你回复」（action 跑完等 ack / ask_user 提问 / chat 回复完）时只有侧栏琥珀脉冲点、app 不在前台完全看不见——任务一跑几分钟到几十分钟、用户切去干别的、回来才发现 AI 早就停那等了。
- **壳侧**（`electron-app/main.js` + `preload.cjs`）：新增两条 IPC——`task-notify`（Electron `Notification`、点通知聚焦窗口 + `webContents.send("task-notify-click", taskId)` 回传）+ `set-attention-badge`（`app.setBadgeCount`、mac Dock 数字角标 / win 任务栏退化小圆点）；win 补 `app.setAppUserModelId`（跟 electron-builder appId 一致、否则 win 通知不归属本 app）。preload 暴露 `window.__notify = { send, setBadge, onNotifyClick }`。
- **页面侧**：`src/lib/shell-notify.ts`（封装、非桌面端静默降级、不像 picker 那样 toast——通知是被动增强）+ `src/components/task-attention-watcher.tsx`（挂 `providers.tsx` 的 TaskListProvider 内）。盯 `useTaskList` 列表（有任务跑时本就 2s 条件轮询、零新增请求）：**转变沿检测**——某任务 runStatus 从非 awaiting 转入 `awaiting_user` 才通知、mount 首轮只建基线不补发（陈旧噪声）；**前台抑制**——`document.hasFocus()` 时不发系统通知（用户正看着、侧栏琥珀点已够）；**error 不通知**（同侧栏决策：long-poll 超时几乎必 error、通知反而噪声）。角标 = awaiting_user 任务数、每次列表刷新同步、0 清空。通知正文按形态给一句话（chat「AI 已回复」/ awaiting_ack「『出方案』已完成、等你确认」/ 兜底「AI 在等你回复」）；点通知 → 壳聚焦窗口 → watcher `router.push(/tasks/<id>)` 跳详情页。
- 验证：typecheck + lint + vitest 141 全过；test 包实测——模拟 running→awaiting_user 转变系统横幅弹出、AXPress 点横幅 app 聚焦并跳到对应任务详情页、Dock 角标 1→2→清零（`lsappinfo` StatusLabel 核验）。mac 首次通知会弹系统权限横幅、用户允许一次即可。

### v0.9.0：自定义 Action + 推进面板布局可配置（2026-06-26）

- **自定义 Action（新 action 类型 `custom`）**：把 skill / playbook / 后置 check 串联封装成一个 action、在任务「推进」里像内置一样选（**不单独给 action 配 MCP——用 task 现有的、避免与 task 级 MCP 冲突**、用户拍板）。定义存 `dataRoot()/custom-actions/<id>.md`（gray-matter frontmatter 存 label/summary/skills/checkCommands/freshAgent + 正文 playbook）；`ActionType` 加 `"custom"`、`ActionRecord.customActionId/customLabel` 链定义；运行时 `task-runner` `loadActionPrompt` 走自定义 playbook、freshAgent / label 取 customDef、`checkActionPrerequisites` + `action-checks` 加 custom 分支（artifact 存在 + 跑用户配的 checkCommands）。管理页 `/actions`（列表 + `CustomActionEditor`、复用 `MultiSelect` 选 skill + `RepoCheckCommands` 配 check）；`_super.md` 的 `[NEXT_ACTION]` 协议头放行 `custom`。**关键修复**：`task-fs` 的 `ActionRecordLooseSchema` 必须放行 `"custom"`（`z.enum([...ACTION_TYPES, "custom"])`）——否则推过 custom 的 task `meta.json` 校验不过、`getTask` 返 null → 整个 task 读不了（404）、是首发数据损坏 bug。
- **推进面板布局可配置**：内置 + 自定义 action 在「推进」弹窗的顺序 + 显隐个人级可配、落 `settings.actionLayout`（config.json、`{order, hidden}`）。`/actions` 页加「推进面板布局」区——**拖拽排序（`framer-motion` Reorder、只手柄发起拖、松手才落盘防狂写）** + 开关控显隐、内置 / 自定义**混排**（自定义带扳手 `Wrench` 角标区分）。推进弹窗按偏好排（`arrangeByLayout`）、隐藏的收进「更多」可展开、默认选中项被隐藏时自动展开。排序纯函数 `src/lib/action-layout.ts`（`BUILTIN_ADVANCE_ACTIONS` / `sortByOrder` / `arrangeByLayout` / `isBuiltinAdvanceAction`）配置页 + 弹窗单一源。
- **（v0.9.1）win/mac 自动更新 UX 对齐**：win 之前 `electron-updater` `autoDownload=true`（检查到就后台偷偷下、下载完才点亮右上角「新版本」标识）、mac 是「检查到立即点亮、点按钮才下载」——两端不一致、且「发现新版本」toast 都说「随时点右上角新版本」但 win 当时标识根本没亮（用户反馈）。改：win 也 `autoDownload=false`（新 `ensureWinAutoUpdater` 懒加载单例统一管 `autoDownload` + `download-progress` 任务栏进度条 + `update-downloaded` 弹「立即重启」+ `error`、只注册一次防监听器泄漏），`runUpdateCheck` / `manualCheckForUpdate` 两端逻辑对齐（只查「有没有新版」不下载、查到立即 `notifyPageUpdateReady` 点亮标识 + 弹一次框、区别仅查版本号方式 win=`checkForUpdates` / mac=`fetchLatestVersion`），`installUpdateNow` win 分支点按钮才 `downloadUpdate`。`update-badge.tsx` 去掉 `__appUpdateMode` 分支、win/mac 共用「下载并安装更新、完成后会提示重启、数据不丢」一套文案。
- **（v0.9.2）受控放开 custom action 建线上 MR**：自定义 action 需把 feature 提到该仓 base（线上/基线）分支、但 `submit-mr-guard` 原两道闸挡死（只认 ship/dev type + target 一律禁 master）。改「受控放开」：闸 2 放行 `type==="custom"`、闸 3 对 custom 把 target 校验成该仓 `repoBaseBranches[repoPath]`（**仅放行这一个值、非任意分支**）；其余越权防线全不动（仓范围 / project 对真实 remote / source 必须 feature；ship/dev 校验完全不变、仍禁提 master）。`task-runner` handler 加 `isCustomSubmit`——custom 提 MR 跟 dev 一样 source(feature) 绝不删、失败事件「提测失败」泛化「提 MR 失败」。`chat-mcp` submit_mr describe 补 custom。冲突复用 ship `__conflict` 智能解（ask_user 选 AI 解 / 自己解、基于 base 另建分支 merge、feature 不动）。**逻辑全按 `action.type==="custom"` 判、对所有自定义 action 一视同仁、零具体 action 特判**。typecheck/lint/vitest 139 全过。
- **（v0.9.3）措辞统一「线上分支」+ 自定义 action 编辑入口可发现性**：① 把「base（线上/基线）分支」措辞在 `submit-mr-guard` 报错 + `chat-mcp` submit_mr describe 全统一成「线上分支」（跟设置页 `onlineBranch` + super prompt `renderRepoBranchSection` 一致、用户/agent 看报错不再被「base」绕、纯文案 0 逻辑改动）。② `/actions` 页合并成「Action 管理」单列表（去掉原上方独立的自定义 action 卡片列表）——内置 + 自定义混排在原「推进面板布局」那一个列表里统一管：拖拽排序 + 显隐开关不变、自定义行额外加编辑 / 删除按钮（内置不可改不可删、`ActionLayoutConfig` 新增 `onEdit/onDelete` props）。一个地方管完顺序 / 显隐 / 增删改。typecheck/lint/vitest 139 全过。
- **（v0.9.4）custom action 的 MR target 完全放开（任意分支）**：v0.9.2「受控放开」只给 custom 开了「该仓线上分支」一个口、写死 `target===repoBaseBranches[repoPath]`——但 custom 是用户自定义的、写死一个分支限制了灵活性（想做个提到 test 的 custom action 直接被拦、用户反馈「没必要拦、不然以后没法做针对 test 的自定义 action」）。改：`submit-mr-guard` 闸 3 对 `type==="custom"` **整段跳过 target 校验**（ship/dev 仍写死目标分支、原语义完全不变、仍禁提 master）、闸 4 退化兜底的「source≠目标」从 `expectedTarget` 改用 `a.targetBranch`（expectedTarget 收进 if 块、对所有类型都直接拿上报 target 判）。**越权安全不降级**——仓范围（闸1）/ source 必须 feature（闸4）/ project 对真实 remote（闸5）三道全留着；target 提到的是「本仓内」分支（test / 线上 / dev / release 都行）、同 project 内不构成越权。custom 不再依赖 `repoBaseBranches`（没配也能提）。配套 `chat-mcp` submit_mr describe + `task-runner` 注释改成「custom 提哪个分支由该 action 的 playbook 决定」。typecheck/lint/vitest 141 全过（custom 用例从「只放线上、否则拒」改成「任意分支放行」+ 补仓范围约束）。
- 验证：typecheck + lint 全绿、vitest 141 全过；打 test 包核验自定义 action 推进 + 拖拽 / 混排 UI 进包。

### v0.8.23：联调（dev）action + 分支配置同步 + 去「通过」按钮隐式认可 + task 做完给结论（2026-06-25）

- **联调（dev）action 落地**（新 action 类型、把改动送 dev 分支触发联调流水线）：advance-dialog 选两种推送方式、`buildDevDirective` 把 `[DEV_PUSH_MODE]` 钉进 `[NEXT_ACTION]` 载荷——① **直推**：本地基于 `origin/<dev>` `checkout -B` 重置本地 dev、`merge --no-ff` 把 feature 合进来、`push origin dev:dev`（feature 全程不动、绝不 force）；② **提 PR**：push feature + 复用 ship 的 `submit_mr`（唯一区别 `target_branch` = dev 分支）。冲突处理两模式共用（直推在本地 dev 就地解 / 提 PR 走 `<feature>__conflict` 一次性分支、同 ship §3.6）。准入 = 至少一仓配 dev 分支（技术必需、没配不知推哪）；`checkDev` 直推无 MR 信任 artifact、提 PR 复用 ship 门禁（URL 非空 + 冲突拦）。**联调源分支绝不删**（`isDevSubmit ? false`、合入后还要继续开发/提测）。配套 `prompts/action-dev.md` + `chat-mcp` submit_mr describe 泛化 ship/dev。
- **MR 数据模型扩展 targetBranch**（同仓提测 MR→test 和联调 MR→dev 并存）：`MRRecord.targetBranch` + `ActionRecord.sideEffects.mrs[].targetBranch`、`upsertMR` 去重键从 `repoPath` 改 `(repoPath, targetBranch)`——各自累计 version、各自关旧 MR、互不覆盖；老记录缺字段 → `mrTargetBranchOf` 兜底该仓测试分支、跟新提测 MR 正确合并不撞联调。`mrTargetBranchOf` / `mrKindOf`（判提测/联调）下沉 `task-display.ts` 前后端单一源；详情页 MR 链接标「提测/联调 → 目标分支」badge。
- **分支配置同步（A 方案、治「设置页改了老 task 用不上」）**：建 task 时 base/test/dev 分支从设置页快照固化、后改不影响老 task。改：推进时 client（`page.tsx handleAdvance`）带本 task 各仓设置页最新 base/test/dev 分支 → `advance/route` sanitize 透传 → `advanceTask` 起 agent 注入前调 `refreshRepoBranches`（task-fs、upsert：只覆盖「绑了的仓 + 传来非空」、没传/空保留、防误清）刷 task 快照（放在准入 + appendAction + renderRepoBranchSection 之前、否则用旧快照）。advance-dialog 联调 chip 准入读设置页**实时** dev 分支（`liveDevBranches`、dialog 打开瞬间读、同 gitConfig 套路）不被旧快照挡。**limitation**：reuseAgent 续接时 super prompt「仓库分支配置」段仍是起 agent 时旧值（一次性注入）——但 server `submit-mr-guard` 用 task 最新值兜底校验、推不错分支；联调默认起新 agent、极边缘。
- **去掉「通过」按钮 + 推进隐式认可**（HITL 不变、少一次点击）：详情页删「通过」按钮、只留「再聊聊」；`advanceTask` 推进时若当前 action 还 `awaiting_ack` 先隐式认可（续接走 `acknowledgeAction(approve)`、force-new/无活 agent 走 `patchAction(completed)` + 写审计事件、认可后重读 task 供准入），放在准入前；`canAdvance` 去掉 `!canAck` 限制、`inferDefaultActionType` 把 `awaiting_ack` 也算「这步做完」（build 刚完点推进默认顺推 review）。配 `setTaskAwaitingIfIdle`（task-fs、锁内 compare-set）防 force-new 秒推 race 把 running 覆盖回 awaiting_user（僵尸组合、推进按钮误亮）。
- **task 做完给 1-3 句结论（结论方案 A）**：`_super.md` + `action-build/plan/dev.md` 把「写完 artifact 沉默调 wait_for_user」改成「写完 artifact 先流式输出 1-3 句简短结论（改了什么 / 结果 / 有无遗留）→ 紧跟 wait_for_user」。精准区分三场景：写完 artifact 收尾**给**结论 / 拿 `[ACTION_ACK approve]` 后等下一 action **不** narrate / 调 ask_user 前**不**前置消息。复用 chat 已验证的 text-delta 流式管道、零渲染改动。
- **去 review/ship/learn 流程前置、留技术前置**：`checkActionPrerequisites` + `inferDisabledReason` 删「review/ship 必须先 build」「learn 必须先有 completed action」——可直接 review 现状找 bug / 没改动直接 ship（agent 自报工作区干净）/ 空 task learn 自说明；保留 ship gitHost+token、dev 至少一仓配 dev 分支（技术必需、非流程）。
- **push 同名分支修复（--no-track）**：build checkout feature 改 `git checkout -b <feature> --no-track "origin/$BASE"`——堵 git `autoSetupMerge=true` 默认把 feature 的 upstream 设成 `origin/<线上>`、导致后续裸 `git push` 误推线上分支（后端同事踩过、其线上分支名跟前端不同）；同名 upstream 由 ship 首次 `git push -u origin <feature>` 自然建立、build 不主动 unset（不打扰用户手动设的同名 upstream）。
- **restart ask_user 给「上次进展」背景**：阶段重启时 ask_user question 不写死固定句、要 agent 基于事件日志 + artifact + 工作区半成品先 1-2 句说清「上次断到哪、在做啥」再接确认问句（重启间隔久 / 换人接手常忘进度）。
- **（v0.8.24）推进 dialog action 顺序**：联调（dev）chip 排到提测（ship）前——工作流先联调推 develop、再提测推测试分支。
- 验证：typecheck + lint 全绿、vitest 135 全过（submit-mr-guard 加 dev 用例）；打 test 包核验联调 UI + 分支同步透传进包。

### v0.8.22：自由对话回归 text-delta 流式（M/C' 范式）+ 后置 check 跳过 --fix/--write 类命令（2026-06-24）

- **自由对话回归流式（M/C' 范式、替代 V0.8.21 的 message 范式）**：原 message 范式把整篇回复正文塞进 `wait_for_user` 的 `message` 参数让 composer「先产出再挂等」（治提前挂等）、但工具参数**不流式**、用户要等一次性 flush 才看到全部。调研实证 SDK 不发 partial-tool-call（5 轮探针、`message` 无法增量流式）。改回：**正文直接走 text-delta 通道输出**（天然逐字流式、`case "assistant"` 实时展示）、`wait_for_user.message` 改填**一句话概括**（给历史 / 标题、不展示给用户）、纯做「逼 composer 先产出正文再挂等」的钩子。premature 兜底相应改为：message 非空（声明已回复）→ 清计数放行；message 空 → 读 events 判（仅「用户在等 + 本轮没 stream 出正文」才拦）。删 `chat_message` 派发整套（`AwaitingSignal` 类型 / `safeNotifyChatMessage` / handler 调用 / chat-runner 展示分支 / task-runner 防御）。**task 模式零影响**：新逻辑全包在 `chatModeTasks.has(task_id) && !action_id` 内、task 永不在 `chatModeTasks`（仅 chat-runner `markTaskAsChat` 写入）；改的 4 个 prompt 片段（`chatWaitProtocolSection` / `chatShellWaitGuideBody` / `replyThenWaitReminder` / `firstTurnReplyThenWaitReminder`）全 chat 专用、task 用的 `waitDisciplineSection` 没动；`wait_for_user` describe 里 task 的硬性规则段一字未改。
- **后置 check 跳过会改写工作区的命令（--fix/--write 类）**：lint 脚本带 `--fix`（`ng lint --fix=true` / `eslint --fix` / `prettier --write`）当 check 跑有两坑（线上 cp-admin 踩过）：① 偷改源码污染工作区、被 `mutatedWorktree` 事后判 failed（误红）；② 用户本地开着 dev server（`ng serve` / `vite` watch）时、lint --fix 跑的几十秒里连环改文件 → dev 连环热重载、终端「一直重启」。新增 `isMutatingScript`（`repo-check-detect.ts`、识别 --fix/--write/--apply、negative-lookahead 排除 --fix-dry-run）+ `willCommandMutateWorktree`（`action-checks.ts`、解析 `<pm> run <script>` 的 package.json script 体、识破藏在 script 内的 fix flag）。检测层（过滤新建 task auto-detect）+ 执行层（拦存量 task 已固化命令）双重拦截、跳过记 `skipped` + 原因、不计入 failed（聚合用 `executed` 排除 skipped、全跳过退回 dirty 判定记 not_configured）。UI（`check-run-summary.tsx`）配了命令但全跳过显示「会改写源码、已跳过」。
- 验证：typecheck + lint 全绿；打包 test 探针实测 ✅ composer 完整正文走 text-delta（1102 chunk）、概括进 message；用户简单跑过。

### v0.8.21：兼容 stdio 命令方式配置的飞书 MCP——新建任务校验不再只认 url（2026-06-24）

- **问题**：同事用 `npx @lark-project/mcp --domain https://project.feishu.cn` 这种 stdio 命令方式配飞书项目 MCP（无 `url` 字段、域名在 args、token 在 env）、task 新建弹窗旧校验只看 `"url" in cfg` → 误判飞书 MCP 未配置、创建按钮一直置灰。
- **改法**（`new-task-dialog.tsx`）：飞书 MCP 校验从「只扫 url 字段」改为新增 `collectMcpHaystack`——把单个 server 配置里 `url + command + args + env 值`全拼成一段、按域名（`mcp.feishu.cn` / `project.feishu.cn`）substring 匹配。两种配法都兼容：① url 远程型（域名在 url）；② stdio 命令型（域名藏 command/args/env）。按域名认、不认 key 名。

### v0.8.20：chat 体验三处打磨——工作目录 Open Recent picker + 对话重命名 + 模型 1M 去「按量计费」（2026-06-23）

- **工作目录选择器（chat footer）改 Open Recent 模式**：原来点开下拉只有一个「选择文件夹」按钮、等于空壳多一步（用户实测嫌赘）。抄 codex / Cursor Agents / VS Code 共识：点开 = 顶部当前完整路径（不截断）+「最近」用过的目录一键切换 +「浏览…」选新目录 +「改用主目录」重置。最近目录走 `src/lib/recent-workdirs.ts`（localStorage MRU、去重 + 上限 5、纯本地便利、不进 config.json）。
- **chat 对话重命名**：chat 模式去掉新建弹窗后没了改名入口、在 `chat-view.tsx` 顶部标题旁加 ghost 铅笔按钮、走 `useDialog().prompt` → 复用 `updateTaskFields(id, { title })` 落盘。
- **模型选 1M 去掉「（MAX、按量计费）」后缀**（`model-select.tsx`）：用户实测是没用的废话、删 `renderParamValue` 里 context=1m 的特判（顺手清掉不再用的 `p` 参数 + 2 个调用处）。
- 验证：typecheck + lint 全绿；test 包重打 + 核验（chunk hash 变、MRU key +「浏览…」在新包里）。

### v0.8.19：auto-detect 跳过 watch 模式脚本、从源头防 typecheck 当 check 卡死（2026-06-22）

- **背景（接 v0.8.18 同一次排查）**：v0.8.18 根因之一是 cp-haomao 的 `"tsc": "node_modules/typescript/bin/tsc -w"`（watch 模式）被自动检测当 typecheck check 拉进来——watch 永不退出、必撞满 120s timeout（meta.json 实证三次 build 全 timed_out ~120s）。v0.8.18 治了「check 卡死 wait_for_user」的架构层；本版从源头治「别把 watch 脚本当 check」。
- **改法（不动正常脚本既有行为、只在脚本是 watch 时走兜底）**：`repo-check-detect.ts` 新增 `isWatchScript`（识别独立 `-w`/`--watch` token、词边界、不误伤 `--ext .tsx`/`--noEmit`）。① 选中的 typecheck 脚本是 watch → 不用脚本、兜底跑一次性 `npx tsc --noEmit` 且 `required:false`（我们替换猜的命令、降级只展示不挡 ship、沿用本模块「宁可少挡不误挡」哲学）；② lint 脚本是 watch → 直接跳过。**正常（非 watch）脚本逐字不变**。
- **影响面（零碰线上已有）**：auto-detect 唯一调用点是 `task-fs.createTask`、**只在建 task 时跑、只影响新建 task**、对线上已有 task 零影响（快照不动）；已踩坑的老 task 需在设置页手动覆盖该仓 typecheck 为 `tsc --noEmit` 或重建。
- 验证：typecheck + lint 全绿、vitest **132 全过**（新增 `tests/repo-check-detect.test.ts`：isWatchScript 正反用例 + cp-haomao 真实案例）。

### v0.8.18：build 后置 CheckRun 改后台异步、修 wait_for_user 被 check 阻塞超时（2026-06-22）

- **问题（线上 task t_…vcft9c 实测）**：agent 调用顺序错乱——「先报完成又继续思考做事」、甚至「不调 wait_for_user」。事件流见 wait_for_user 反复超时、agent 瞎编不存在的 `/wait` 端点 + read events 自救、「Action 产出完成」事件重复刷且跨 action 边界冒出（act_4 的 check 在 act_5 运行期间才落、状态交错）。
- **根因**：build 的后置 CheckRun（用户配的 lint/typecheck、可达 120s）以前在 `awaitingNotifier` 里被 `wait_for_user` MCP 工具**同步 await**（工具 handler → safeNotifyAwaiting → notifier → runActionCheck）。于是 agent 调 wait_for_user 后工具阻塞到 check 跑完才返回、超过 Cursor SDK ~60s 工具超时 → agent 收到「wait_for_user 失败」乱来。对照组 `ask_user` 不跑 check、秒回成功 → agent 误以为只有 ask_user 能用。
- **修法（治本）**：① 后置 check 改**后台异步**（`runActionPostCheck`、task-runner）——notifier 立即返回、agent 的 wait_for_user 秒回引导、第一时间挂 curl long-poll 等 ack；check 在后台跑、跑完再落 postCheck/checkRun + 切 awaiting_ack + 发「产出完成」事件。② `AbortSignal` 贯穿 `runActionCheck → checkBuild → runRepoChecks → runCheckShell`、停止 / 推进 / 重启 / 删除时 `abortRunningCheck` 杀掉 lint/typecheck 子进程树（不让它空跑几分钟）。③ 去重 + 防交错：一个 task 同时只一个在跑的 check（`runningChecks` map）、新一轮 wait 顶替旧的用最新代码重跑；check 落状态前两道校验「仍是当前 check（未被 abort/顶替）+ action 仍 running」、否则丢弃结果不写状态不发事件（根治「旧 action 的 check 在新 action 期间冒『产出完成』」）。
- 遗留（未动）：「不 ack 直接推进新 action」时旧 action 停在 running 僵尸态——原本就在、不影响新 action、待后续评估是否在推进时标 cancelled。
- 验证：typecheck + lint 全绿、vitest 130 全过。

### v0.8.17：修断线重启「多弹窗并发 + 死循环」+ ask 断点续传（2026-06-22）

- **问题（用户实测）**：agent 正 `ask_user` 提问时网络断开、用户点「重启当前阶段」→ 仨弹窗并发横跳关不完：上一轮提问窗 + restart_intent「按原计划继续」窗 + 「Agent 已断开」失效窗；用户答旧问题必 410（旧 agent 没了）→ runStatus 打回 error → 失效窗复活 → 死循环。
- **根因**：重启 / 推进 / 停止时旧 agent 被 cancel、但它发起的那条未答 ask **没被作废**——token 永久失效却仍 pending。前端 `AskUserDialog` 只看「`ask_user_request` 有没有配对 `ask_user_reply`」决定弹不弹 → 这条孤儿 ask 反复复活、答了 410 标 error 死循环。
- **修法（治本、力出一孔）**：① 新增 `supersedePendingAsks`（task-runner）——任何让旧 agent 终止的路径都作废未答 ask（补 `info` 事件标 `meta.supersededAskId`、**不**伪造 reply、**不**走 deferred 这种「用户主动放弃」语义、断网是被动打断）；② `restartCurrentAction` 把作废拿回的「你没答完的那组问题」交给新 agent **断点续传原样重问**（断在干活才走 restart_intent 确认方向）；③ `advanceTask`（推进）/ `stop`（停止）同类孤儿 ask 一并清（换 action / 主动停语义、只清不续传）；④ 判定逻辑下沉 `lib/ask-pending.ts` 单一源（`isAskReplied / isAskSuperseded / isAskSettled / findPendingAskEvent`、原散在前端 pendingEvent + rows + 后端 3 处）；⑤ 事件流失效 ask 显示中性「这组提问已失效（断线重启）」、不再假装「正在等你答」。
- 验证：typecheck + lint 全绿、vitest **130 全过**（新增 `tests/ask-pending.test.ts` 18 条、含断线重启「旧作废 + 新已答 → 不复活」核心回归）。

### v0.8.12：append 已分批的 task 强制出新批次（2026-06-18）

- **问题（实测线上 task t_…is2xsd #15 踩到）**：已分批（b1/b2、2/2 完成）的 task 追加需求时、plan agent 在 artifact 自判「补充小、不分批」没调 `set_plan_batches`（符合旧 §5.3「小可跳过」）→ 追加的 Task 8-10 不进任何批次 → 主页批次进度仍显示 2/2（看着像全完成）、追加需求游离、用户无法按批推进。根因：§5.3「小需求可不分批」对首次 plan 合理、但对「已分批 task 的 append」造成不一致。
- **两层硬约束（治本、保证生效）**：① `prompts/action-plan.md` §5.3 / [REPLAN_MODE append] 段加硬约束「**已分过批次的 task、append 追加需求一律调 `set_plan_batches` 出 ≥1 新批次、不适用『小可跳过』**」、引导 agent 从 NEXT_ACTION 里的「本 task 已拆 N 批」字样判断；② `task-runner.ts` `buildPlanReplanDirective` 加 `task` 参数、注入 NEXT_ACTION 时按 `computeBatchProgress(task).total > 0`（已分批）→ 注入「⚠️ 本 task 已拆 N 批、追加需求必须出 ≥1 新批次」**动态硬指令**（带真实批次数、不给 agent「因小跳过」口子）；没分批历史的 append 维持原弹性按规模自判。`replanDirective` 由 advanceTask / restart 两处算好（都拿得到 task）、透传 `buildNextActionDirective` + `internalStartAgent`、覆盖续接 / 降级 / 新 Run / 重启**全部启动路径**。
- **附带（修中文换行）**：① task 详情页标题行 `h1` + 容器加 `min-w-0`、修长标题把状态 badge 挤换行；② 批次表（`batch-plan-table`）状态列「待实现」被挤成「待实 / 现」——根因 shadcn `TableCell`(td) 默认无 `whitespace-nowrap`（只 `TableHead`(th) 有）、给状态 / 测试策略两窄列 td 补 nowrap + 图标 `shrink-0` + 状态列 `w-20`→`w-24`（v0.8.13 补）。
- 暂缓：系统侧「隐式批次派生」兜底（agent 真违抗时自动把漏报范围归批）评估后暂不做——A 已治本、等观察到 A 不生效再补这层防御性冗余。
- 验证：typecheck + lint 全绿。

### v0.8.11：action timeline 重做 + 修 CI sqlite3 死依赖打包失败（2026-06-18）

- **修 CI 打包失败（v0.8.7~v0.8.10 连挂 4 版的根因）**：`release.yml` electron job 的「修平台依赖」步还 hardcode 探测 + 装 + 验证 `sqlite3`，但 sqlite3 早已是死依赖（源码 0 引用、`pnpm-lock.yaml` 仅剩 overrides 声明、零实际包条目、standalone 产物根本不含它、test 包一直能正常 boot 证明运行时不需要）。standalone 里没有 sqlite3 → `node -p require('./node_modules/sqlite3/package.json')` 第一行直接炸 → win/mac 两个打包 job 全挂、release 卡在 draft。修：① step 8 删 sqlite3 三处（版本探测 / npm install / require 验证）、只留 `@cursor/sdk-<platform>` 平台包处理；② `package.json` 删 `overrides` + `pnpm.overrides` + `onlyBuiltDependencies` 里的 sqlite3；③ `pnpm install` 同步 lockfile（CI `--frozen-lockfile` 要求一致、本地已校验通过）。v0.8.6 之前 standalone 还含 sqlite3（那时有间接依赖引它）所以成功、v0.8.7 起依赖链断了但 CI / package.json 没同步清。
- **action timeline 重做（UX）**：原一排灰字 chip 太素 + 点击抖动。改：① 去类型图标 / 连接段（之前加过、太宽 + 把整行撑到换行临界、点击时右侧文件名变宽触发换行抖动）；② **timeline 独占整行拿满宽度**、文件名从右侧同行挪到**下方单独一行 + 固定行高占位**（根治「文件名挤压 timeline 宽度 → 换行重排 → 抖动」、加载中文件名暂空也不塌行）；③ 选中态 = **靛蓝描边 + 靛蓝字、无填充底 / 无背景色**（ring 是 box-shadow 不占盒模型、不加 border / 不改 padding / 不改字重 ⇒ 选中前后几何零变化、点击不闪不抖）；④ 去掉 workbench header 右侧 action 单步状态指示（运行中 / 失败…用户拍板：历史态意义不大、还抢视线 + 变宽加剧抖动）；⑤ 切换 task 默认选中**最后一个（最近）action**（直接看最新产物、不再跟 `currentActionId`）。涉及 `action-timeline.tsx` / `action-workbench-header.tsx` / `tasks/[id]/page.tsx`。
- 验证：typecheck + lint 全绿、lockfile `--frozen-lockfile` 通过、3 步打包 + test（8776）boot；产物确认无 sqlite3。

### v0.8.10：API Key 进页面自动验证 + 展示账号信息（2026-06-18）

- **进设置页自动验证**：以前 providers 已有 app 级模型预热、但设置页是另一个 `useModels` 实例不读缓存 → 用户进来要手动点「验证」才出模型。改成：配置加载完、有 apiKey 就自动拉一次（模型 + 账号信息、走 SWR 缓存秒出、`didInitValidate` ref 保证只跑一次）；apiKey 改完失焦（`onCommit`）也自动重验。
- **展示账号信息**：新增 `/api/me`（`Cursor.me`、同 `/api/models` 的 10min 内存缓存 + 超时兜底）+ `src/hooks/use-api-key-info.ts`（SWR：localStorage 先返 + 后台刷）；`ApiKeyCard` 在密钥下方显示「姓名 · 邮箱 / 密钥『name』· 创建于 YYYY-MM-DD」（团队 / service key 无邮箱时退回只显示有的字段）。`src/lib/types.ts` 加 `ApiKeyInfo`。
- **删过时文案**：设置页顶「编辑即保存、所有数据仅存浏览器 localStorage、不上传服务器」整句删——桌面端唯一交付、文案误导。
- 验证：typecheck + lint 全绿、3 步打包 + test（8776）boot；产物旧文案 0 命中、`/api/me` route 已进包、`/settings` 200、`/api/me` 空 body 返 400「缺少 apiKey」（路由挂载正常）。

---

### v0.8.9：桌面端「检查更新」按钮（2026-06-18）

- **手动检查更新**：壳本就有自动自更新（启动 + 每 2h 轮询 GitHub releases/latest、发现新版亮右上角「新版本」标识 + 弹一次原生框、mac 壳内下载替换 / win 重启即装），但「没更新就静默」、用户没法主动确认自己是不是最新。补一个按需通道：
  - `electron-app/main.js`：IPC `check-for-update` → `manualCheckForUpdate()`，按需查一次、返回 `{ status: "latest"|"available"|"error", current, latest? }`（mac 查 GitHub latest tag 比对 / win 走 `electron-updater.checkForUpdates`、复用现有 `fetchLatestVersion` / `isNewer` / `notifyPageUpdateReady`）；发现新版同样 set `updateReadyVersion` + 点亮右上角标识、接既有自更新流程。win 下 lazy init `winAutoUpdater`（test / 非打包早退场景兜底、轻监听不重复注册）。
  - `electron-app/preload.cjs`：暴露 `window.__appUpdater.check()`。
  - `src/components/settings/check-update-button.tsx`：设置页版本号旁「检查更新」按钮（仅桌面壳显示、disabled+spinner 防双击）——已最新 → toast「已是最新版本 vX」、发现新版 → toast「发现新版本 vX、点右上角更新」+ 标识亮起、失败 → toast.error。
- 验证：typecheck + lint 全绿、3 步打包 + test（8776）boot；asar 含新 IPC/preload 字符串、设置页文案进 chunk、`/settings` 200；用户在 test 实例点按钮端到端验通（test 版恒低于线上 → 走 available 分支、标识亮起）。

---

### v0.8.8：图片统一组件 + 站内预览 + 提交快捷键全站统一（2026-06-18）

- **图片统一组件 + 站内 lightbox（`src/components/ui/image-preview.tsx`）**：全站「用户内容图」收敛到 `ImageThumb`（缩略图）+ `MarkdownImage`（markdown 内嵌图）、`ImagePreviewProvider` / `useImagePreview` 提供全局 lightbox（挂 `providers.tsx`）。点击站内看大图（点背景 / Esc / X 关、多图 ←→ + 键盘 + N/total 计数、锁 body 滚动、**不跳出 app**）。替换 7+ 处：事件流已发送图（rows chat+log、**去掉 `target=_blank` 跳系统浏览器**）、5 处输入预览（event-stream 岛内 + 独立 / advance / revise / ask-user / context-docs、保留移除 X）、context-docs image doc 行内小图；两个 ReactMarkdown 实例（MarkdownText + artifact-panel）都配 `img: MarkdownImage`、markdown 内嵌图也可预览。痛点根源：原生 img 不能预览 + 新 tab 在 Electron 壳跳出 app 体验差。
- **提交快捷键全站统一**：`ask_user` 弹窗从写死 Cmd+Enter 改成跟设置页偏好走（`useSubmitShortcut` + `shouldSubmitOnKeyDown`）——mod-enter 任意焦点提交 / enter 只在 textarea 内提交（guard `tagName`、避免焦点在选项按钮上裸 Enter 误提交整表）；`shouldSubmitOnKeyDown` 入参放宽 `HTMLTextAreaElement` → `HTMLElement`（能绑 textarea 也能绑 DialogContent 容器）。单行 `prompt` 框保持 Enter 提交（无换行歧义、不套设置）。
- 规则沉淀：`learned-conventions`（图片走 ImageThumb / MarkdownImage、新 ReactMarkdown 必配 img）+ `ui-conventions`（提交快捷键走 useSubmitShortcut、不写死）。
- 验证：typecheck + lint 全绿、3 步打包 + test（8776）boot + 组件进包核验。

---

### v0.8.7：模型选择器全站统一 + 重启选模型 + 追加方案批次总览 + SDK 1.0.19 补 connect-node（2026-06-18）

- **模型选择器统一成 `ModelSelect`（`src/components/ui/model-select.tsx`）**：全站 5 处（设置页 / 新建任务 / 推进 dialog / 重启 dialog / chat footer）收敛到一个组件、删旧 `model-picker.tsx`。一个「trigger + 可搜索 popover + chips 参数」一体：① 顶部搜索框按 displayName/id 实时过滤（几十个模型不再纯下拉翻）；② **popover 内零嵌套弹层**（模型列表是普通 button、params 用 ChoiceButton chips 原地切）——根治旧版「Popover 套 Select / Select 套 Select」导致的「选完点空白要点两次才关」。
- **重启当前阶段加选模型（`RestartDialog`）**：原纯文字 confirm 升级成带 ModelSelect 的 dialog、默认回填该 action 的 `agentModel`（不改沿用、想换更强 / 更省的模型接手就改）。后端 `buildRestartActionInstruction` 加「你可能是被换上来的新模型、先读全上下文」+ 有序步骤 + **读完上下文动手前先 `ask_user` 确认方向**（一个「按原计划继续」选项 + allow_text 自定义）；`restartCurrentActionInner` 改用 `input.model`（前端默认填 agentModel、从源头堵「断线重启掉回默认模型」）、每次回写 agentModel 保证「卡片显示 = 实跑模型」。
- **追加方案「批次总览」（artifact-panel + batch-plan-table）**：补充需求重跑 plan 后、artifact 批次表从「单 action delta（只 b3）」改用全量 `deriveEffectiveBatches(task)`（b1/b2/b3）、跟选批界面 / 进度条同源——加状态列（已实现 / 待实现）+ 进度 badge（X/Y）+ 来源 #N + 「本次新增」标记；追加 / 重建 plan 顶部加「前序方案」跳转入口。设计原则：**数据保持增量、视图做聚合**（不改 agent 行为、不把主方案正文重抄进新 md、避免漂移）。
- **SDK 升 1.0.19 + 补 `@connectrpc/connect-node`**：SDK 1.0.19 运行时 import connect-node（Node transport）却漏在自己 package.json 声明依赖 → pnpm 没装、standalone nft 追不到、打包缺包、chat agent 启动即 `Cannot find package '@connectrpc/connect-node'`。项目侧显式 `pnpm add @connectrpc/connect-node@1.7.0`（对齐现有 connect 版本）补上、nft 自动进包、无需改 assemble 脚本。
- **删除对话不再弹 toast**：`app-sidebar` 删除任务成功的 `toast.success` 去掉（失败仍提示）。
- 验证：typecheck + lint 全绿、3 步打包 + test（8776）端到端（含运行时 `import @cursor/sdk` 验 connect-node 解析通）。

---

### v0.8.3：ask_user 逐题贴图 + chat 流式自动滑底 + announce-then-wait 防漏 + ask-reply race 加固（2026-06-16）

- **ask_user 弹窗逐题贴图（仅自定义回答能带图、用户拍板）**：每道题抽 `AskQuestionItem` 子组件、各 call 一次 `useImageAttach`（hook 不能在 `questions.map` 里循环调、故按子组件拆）、各绑各的图。附图按钮 / 缩略图 / 粘贴 / 拖拽整体收进「自定义回答」区——选固定选项（A/B/C）就隐藏且上报空图（图 state 不清、再切回自定义会重现、不丢用户已贴的图）。后端 `ask-reply/route.ts` 收 `imagesByQuestion`、按 questionId 白名单过滤（防客户端塞无关 key）、单题 ≤6 / 合计 ≤12、**先校验后落盘**（确认 agent 还在等才写、避免僵尸态留孤儿文件）、`buildReplyText` 每题 A 行下内联「本题附图：<basename>」做归属、`meta.images` 扁平给前端 `extractUserReplyImages` 渲缩略图、`allAbsPaths` 透传 agent（文末 `[ATTACHED_IMAGES]`）。图-only（只贴图不填字）也算已答。
- **chat 流式回复自动滑底（修）**：根因——react-virtuoso `followOutput` 只在 data **条数**变化触发、流式是往同一个 `__streaming__` 虚拟 item 追加 text、条数不变（始终 merged.length+1）→ 增长期间不滚。修：`atBottomRef`（Virtuoso `atBottomStateChange` 维护「用户是否贴底」）+ `useEffect([streamingText, items.length])` 贴底时 `scrollToIndex(last, align:"end", behavior:"auto")` + `atBottomThreshold={120}`（默认仅 4px、太敏感、单 chunk 增高就被判离底自废）。EventStream 是 chat / task 共用组件、两边都受益。
- **chat「宣告计划当正文」announce-then-wait 防漏（7 处文案、task 协议 + 硬闸逻辑不动）**：composer-2.5 实测把「我先写一篇 X、写完后再等」这种**计划宣告**当成回答、文章一字没写就直接挂等。把「预告」从「只举查询型（正在检索 / 让我看看）」**泛化**成「任何只宣告要做、不含成品的话都是预告」；交付用「**本轮成品 / 可用分段**」措辞（不逼一条写完整任务、不压制合理分多轮）。同步 7 处（含离每轮最近的 `CHAT_REPLY_REMINDER`、wait_for_user 工具 description、硬闸拒绝文案）。经 reviewAI 多轮确认范围限 chat。
- **chat 纯宣告硬闸（announce-then-wait 第二刀、reviewAI 拍板极窄启发式）**：上一刀（7 处文案）实测对 composer-2.5 仍漏——它「知道规则却执行时跳步」、发一句「我先写…进入等待你的下一条」当正文就直接 curl 挂等、命中硬闸「有正文就放行」分支没拦住（原判定只看「有没有正文」、不看是「宣告」还是「成品」）。纯 prompt 兜不住执行层、在 `premature-chat-wait.ts` 加 `isPureAnnouncement` 窄判定（两档：**强信号**=短正文含内部等待机制词「进入等待 / 挂等 / wait_for_user / 监听你下一」、**不收裸 curl** 防误伤「curl 调接口示例」类技术问答；**组合信号**=短正文同时命中「将来式计划 + 交付动词 + 延后/未完成语义」三件套缺一不算、区分「我先给你结论：可以」（已交付不拦）vs「我先写…写完后再发」（未交付拦））。判定拆 `lastSubstantiveAnswerIdx`：纯宣告不刷新「有效回答」位置、防「答→查→只发个宣告」绕过「答后又查没回报」。误拦靠既有 `CAP=2` 兜底。chat 起手顶部加一句 blockquote 铁律（计划 / 预告 / 等待说明都不是交付物）、waitDiscipline 核心段不动。+10 回归单测。经 reviewAI 两轮 review（揪出裸 curl 误拦 + 纯宣告刷新位置 2 个 P1、已修）终审通过。
- **ask-reply 后端 race 加固（2 个 P1、reviewAI 提）**：① **重排**「先 `submitAskReply` 成功、再写 ask_user_reply 事件 + publish + 切 running」——旧版先写事件再 submit、submit 失败（pending 被顶替 / keepalive 切换）时用户已看到「已答」但 agent 没收到（假已答）；② pending 校验**从 task 级升到 token 级**：`submitAskReply` 加 `expectedToken`、新增 `hasPendingToken(taskId, token)`、route 从 ask_user_request 事件 `meta.token` 取——防旧弹窗答案串进被 force-new-agent / 顶替换掉的新 pending。
- 验证：typecheck + lint 全绿、vitest 118 全过、3 步打包 + test（8776）端到端验证。

---

### v0.8.2：侧栏任务状态 + wait_for_user 误拦修复 + 长连接友好文案 + 重启模型保持（2026-06-16）

- **侧栏任务运行态指示**：任务列表显示 running 转圈 / awaiting_user 脉冲点（`task-list-item.tsx`）+ 条件轮询实时更新（`use-task-list.tsx`、切到 B 也能看到 A 的状态）。
- **wait_for_user 误拦两层修复**：chat-runner 认 MCP wrapper 包的 wait_for_user（从 `msg.args` 提 innerToolName、mirror task-runner）、`premature-chat-wait.ts` 结构化识别握手工具（不再靠展示文本子串、wait-ack 用 `curl` + `/api/tasks/` + `/wait-ack` 三条件）+ 全量读事件（limit=0 防长首轮 fail-open）+ 22 单测。
- **长连接断开友好文案**：长连接被断（status=error / expired 无诊断）→ 事件流换「长连接已断开」友好提示、有诊断的错照旧展详情、dump 仍进 console（`sdk-error.ts` `summarizeRunFailure` + 13 单测）。
- **boot-recovery 文案通用化**：task / chat 共用「重新发起即可恢复」（不再提「推进」、自由模式不合理）。
- **prompt 全局规则 front-load**：`_super.md` 把注入的用户全局规则段前移、提升权重（修「task 模式回英文」、语言无关、不写死永远中文）。
- **重启 action 用实跑模型**：`restartCurrentActionInner` 用 `action.agentModel`（不再掉回创建默认 composer）+ 老数据回填 agentModel（effectiveStartTask/Action 一致返回）；`advance-dialog` 默认沿用本 task 最近 action 实跑模型（settings fallback 移回 open-effect 当次读、不 stale）。

---

### v0.8.1：自更新防残缺包 + 发版改 draft 流程（修 v0.8.0 自更新事故）（2026-06-15）

v0.8.0 发版当场踩了自更新事故：旧 `release.yml` 先建 **published** 占位 release → 用户 app 在 dmg/yml 还没传完时就 `fetchLatestVersion` 查到新版 → mac 自更新下到残缺 dmg（只 1.78MB）→ `ditto` 拷残缺文件报 `Unknown error 1000`、且残缺 dmg 被 `hdiutil attach` 挂成坏卷没卸干净 → Finder 扫描坏卷 I/O 卡死。并发 publish 还撞出 **0 字节 `latest.yml`**（win electron-updater 全靠它、win 同事自更新挂）。

- **mac 自更新加 dmg 完整性校验（`main.js` `macSelfUpdate`）**：下载后比对 `content-length`、`got !== total` 直接 throw——在 `hdiutil attach` / `rename appPath` **之前**拦掉、残缺包根本不碰 app（旧逻辑下完直接 ditto、拷到一半才炸、那时旧 app 已被挪走）。
- **发版改 draft 流程（`release.yml`）**：① build-release 占位建 **draft**（electron-builder `getOrCreateRelease` 优先复用匹配 tag 的 draft、源码 `if(release.draft) return release`）② matrix `max-parallel: 1` 串行打包（防并发 overwrite asset 撞出 0KB yml）③ 新增 **finalize job**（win/mac 全传完才把 draft→published）。draft 期间 `/releases/latest` 不指向它、自更新查不到 → 杜绝「asset 没传完就被下到残缺」；任一平台挂就留 draft、不对外发半成品。
- 功能同 v0.8.0（侧栏导航）、纯发版链路 + 自更新加固的 hot-fix。

### v0.8.0：侧栏任务导航（列表搬进常驻侧栏、多任务秒切）（2026-06-15）

痛点：首页是任务大列表、切任务必须「详情 → 返回 `/` → 进另一个」、多任务并行来回切累。改成 ChatGPT / Cursor 式常驻左侧栏：点侧栏即切任务、可展开 / 收起（收起宽度归零、复杂详情页不被遮挡）。用 `ui-ux-pro-max` + `frontend-design` skill 辅助（落实当前项高亮 / 键盘可达 / push 不遮挡 / 视觉克制）。

- **应用外壳 `AppShell`（新 `app-shell.tsx`）**：包「顶栏 + 侧栏 + 主区」、持侧栏开合态（localStorage `fe-ai-flow:sidebar-open` 记忆）+ `⌘/Ctrl+B` 切换（焦点在输入框时让行）+ 路由切换主区归顶。`layout.tsx` 用它取代旧「header + main」、body `h-screen overflow-hidden`（整体不滚、滚动交给主区）。
- **侧栏 `AppSidebar`（新 `app-sidebar.tsx`）**：顶部「新建任务」实色按钮 + 类型筛选（`ListFilter` 图标点开 Popover 选「全部 / 任务 / 对话」、localStorage 记忆）；列表分「置顶（pin）/ 活跃（updatedAt 倒序）/ 更早（archived 折叠、默认收起）」；行尾 hover「置顶 / 删除」（删除二次确认 + 乐观移除 + 删当前任务回首页）。`open ? w-64 : w-0` 过渡 push 主区。
- **共享列表 `useTaskList`（新 `use-task-list.tsx`）**：侧栏 + 各页面共享 `TaskSummary[]`、`refresh`（mount + window focus）/ `upsertTask`（新建即时插入 / 状态同步、Task 自动收窄 Summary 剔除 events）/ `removeTask`（乐观）。挂 `providers.tsx`。
- **任务行 `TaskListItem`（新）**：侧栏 / 欢迎页共用、一行 = 行首**类型图标**（对话 = 气泡 `MessageCircle` / 任务 = 清单 `ListTodo`、所有行左缘对齐）+ 标题 truncate（hover `Tooltip` 补全长标题）+ 行尾 hover 操作（置顶 `Pin` / 删除）、当前任务高亮（左 primary 竖条 + 底色）。**状态不再用色点表达**（2026-06-15 用户反馈：开发中是常态、满屏色点是噪声、且 shell 保活超时几乎每个任务最终落 error 标红误导）——`getTaskStatusDot` / `TaskStatusDot` 已删。
- **置顶 pinned（全栈）**：`Task.pinned`（types + `task-fs` schema/hydrate + PATCH `/api/tasks/[id]` + `setTaskPinned` client），侧栏置顶组排最前。
- **类型筛选**：侧栏顶部 `ListFilter` 图标点开 `Popover` 下拉选「全部 / 任务 / 对话」（状态 localStorage 记忆、非「全部」时图标高亮 + 列表顶部显示当前类型标题 +「清除筛选」），避免用户以为任务丢了。
- **新增 `Tooltip` 组件**（`ui/tooltip.tsx`、base-ui、长标题 hover 补全）。
- **首页 `/` → 欢迎页**：删大列表（在侧栏）、改 hero（一句定位 + 新建 CTA + 继续最近、logo 柔和光晕 `/8`）+ 最近任务入口。
- **去手动归档**：首页「已归档」视图 + `TaskCard` 整个组件删、归档退化为侧栏「更早」折叠（沿用后端 7 天 auto-archive、不再让用户手动操心）。
- **顶栏 / 详情页适配**：侧栏展开 / 收起 toggle 常驻**顶栏红绿灯右侧**（`app-header.tsx`、位置固定不随开合跳）+ scrolled 改外壳传入；详情页 task + chat 两模式去 `h-[calc(100vh-3.5rem)]` 改 `h-full`、去冗余「返回」按钮（侧栏常驻 + logo 已能回首页、对标 ChatGPT/Cursor）；`LoadingState` block 同步去 calc。
- 验证：typecheck + lint 全绿 + 3 步打包（`BUILD_STANDALONE=1 pnpm build` → `assemble-electron-server.mjs` → `electron:dist:test`）+ test 包（8776）端到端验证。

### v0.7.23：light/dark 主题 + 自定义同色标题栏 + 包瘦身 + chat 运行态重构（2026-06-15）

本轮一次会话堆了 7 块改动（均已 test 实例验证、未单独 tag）：① **Electron 包瘦身（~600M 起步）**：`next.config.ts` `outputFileTracingExcludes` 显式剔除 file-tracing 误拖进 standalone 的死重（`sharp`/`@img` libvips、`typescript` devDep、`caniuse-lite` 构建期专用、合计 ~26M、grep 实证运行时零 require）+ `electron-builder.yml` `electronLanguages` 只留中英 locale（Chromium 默认塞 ~220 国 ~47M、本应用 UI 全自绘中文、只 Chromium 原生右键菜单用 locale；不影响 icudtl.dat）。② **light/dark 三态主题（一步到位、默认跟随系统、codex 灰调）**：`providers.tsx` next-themes 从 `forcedTheme=dark` 改 `defaultTheme=system + enableSystem`；`globals.css` 补 light 色板（codex 风浅灰底 oklch(0.967) + 白卡浮起、全局极微冷调 hue264 避免死灰）+ dark 提亮柔化（纯黑 0.145→0.17、card 拉层次、border 10%→12%）+ prism token / 滚动条色全主题变量化（light 压暗保白底可读）；新增 `theme-toggle.tsx`（顶栏三态 popover：浅色 / 深色 / 跟随系统）；`artifact-diff.tsx` diff viewer 跟 `resolvedTheme`（删 dark-only prism-tomorrow.css）；`mcp-oauth/callback` 结果页 + `main.js` 加载页/窗口底色都跟 `nativeTheme` 系统深浅、消除浅色系统启动闪黑。③ **自定义同色标题栏（Cursor 式一体顶栏、mac+win）**：新增 `app-header.tsx` 替换 `layout.tsx` 旧 header——品牌（logo+「AI工作流」）居中、整条 `-webkit-app-region:drag` 可拖窗 + 交互元素 no-drag、滚动 >0 才浮现 border-b；`main.js` mac `titleBarStyle=hiddenInset` + `trafficLightPosition` 对齐 h-14、win `hidden` + `titleBarOverlay`（height 56、运行时主题切换走 IPC `set-titlebar-overlay` 同步控制按钮条底色/图标色）；`preload.cjs` 暴露 `window.__shell`（platform + setTitleBarOverlay）。④ **app icon 圆角平台分治**：win 用预圆角透明角 squircle `packaging/icon-win.png`（`electron-builder.yml` `win.icon`、任务栏显圆角）、mac 继续满幅方块 `packaging/icon.png`（Tahoe 自己加圆角且不垫白底、共用透明角图会被 Tahoe 垫成白底方块、踩过）；header `public/logo.png` 用透明角 squircle、`<img>` 不再叠 ring/CSS 圆角。⑤ **prompt 修订：先回复再 wait_for_user（线上 money看板 翻车驱动）**：composer-2.5 干完工具/部署直接挂等、正文全空（用户连追 4 次才吐链接）——`chat-mcp.ts` `CHAT_REPLY_REMINDER` 重排成两步且**正文在前**（① 先把结果/链接/结论写进正文 ② 再 wait_for_user）、`wait-protocol-prompt.ts` `chatShellWaitGuideBody` 自检改「正文是否已发出、只调工具≠回答=用户看到空白」；顺手精简该文件冗余（删「收尾语也照样等」整段、step5 去括号、消歧义交叉引用）。⑥ **chat 运行态指示器重构（ui-pro-max、零布局抖动）**：`chat-view.tsx` 删顶栏「AI 正在回 + 停止」簇、`statusHint` 瘦身 error-only；`event-stream.tsx` 运行态收进输入框操作行（loading 转圈 + 红方块停止键替代发送键、点即停）、删输入框下方那条会顶高布局的「agent 正在思考」状态行（content-jumping severity high）、模型选择器与输入加 pt-1.5 间距。⑦ **修 chat「停止后 AI 还回复」冷启动竞态**：`runChatSession` 旧版到 `agent.send` 之后才把 run 注册进 `runningChats`、而 `cancelChatRun` 靠 `runningChats.get` 命中——`Agent.create` / `send` / MCP 健康探测的数秒冷启动窗口里点停止会扑空（连 cancelled 标志都来不及设）、run 照常启动复述 + 回复（用户线上实测、事件流「用户停止了对话」落在「Chat 任务启动」之前为证）；改为**进入即占位注册**（cancel 置 cancelled + 有 run 时真 `run.cancel`、agentId 先空 send 出来回填）、`try/finally` 扩到覆盖全程保证占位 record 必清理（不泄漏 `has=true` 卡死后续启动）、MCP 探测 / create / send 三个 await 后各加 cancelled 检查点提前收尾（idle + done、不重复落停止事件）。附带清理网页版残留（`use-mcp-oauth` 删浏览器预开窗分支、`native-picker`/`update-badge`/`repo-card` 去 web 版兜底注释）+ `learned-conventions` test 实例/包默认不关不删（2026-06-15 用户修订、覆盖旧「测完删包 / 立即关 test」）。

### v0.7.22：自更新加 2h 定时轮询（2026-06-15）

`main.js` 自更新原本只在 app 启动时查一次（`whenReady` → `setupAutoUpdate` 一次性）——同事习惯长期开着不关 app 就一直收不到新版提醒。本版加定时轮询：抽 `runUpdateCheck()`（启动 + `setInterval` 每 2h 各跑一次）、win 的 `update-downloaded` / `error` 事件监听器挪进 `setupAutoUpdate` **只注册一次**（`winAutoUpdater` 模块级单例、轮询只调 `checkForUpdates()`、防重复注册 = 监听器泄漏 + 多次弹窗）、mac 轮询走 `fetchLatestVersion()` 比对版本号。**去重靠既有 `promptUpdateOnce` 的 `wasPrompted`**（同版本只弹一次原生弹窗、跨重启持久化）——轮询查到同版本只刷新页面右上角「新版本」标识、不重复骚扰；app 退出进程自然清 interval。纯 main.js 自更新段改动、不碰其他。

### V0.7.0：Electron 桌面端——双击图标即用、win 自动更新（2026-06-11）

背景：绿色 zip 的「bat→vbs→隐藏 powershell→node」四级启动链静默、易被企业 EDR 拦、挂了零反馈（同事实测「双击闪一下啥都没发生」）。用户拍板换 Electron：同事双击图标 → 独立窗口 → 关窗服务跟着退 → win 自动更新、接受体积代价（约 260MB vs 绿色包 170MB）。

- **改名 ai-flow + 等待协议单一源 + Win 装路径可选 + 禁整页刷新（v0.7.21、2026-06-15）**：① **全局 `fe-ai-flow` → `ai-flow`**（用户拍板「已不局限于 fe」）：agent 上下文（prompts / skills / `.cursor/rules`）+ 项目名 + docs + MCP id（`feAiFlowChat` → `aiFlowChat`、`chat-mcp` 定义 + chat-runner / task-runner / `_super.md` 引用全链一致）全去 fe；**雷区一律不动**（改了裂 app / 丢数据 / 断自更新）——userData 目录（`fe-ai-flow` / `fe-ai-flow-test`）、appId（`com.jianger.fe-ai-flow`）、GitHub repo（`jianger666/fe-ai-flow`）、artifactName（`fe-ai-flow-${version}` exe/dmg）、env（`FE_AI_FLOW_*`）、globalThis key（`__feAiFlow*__`）、localStorage key（`fe-ai-flow:*`）。② **等待协议 prompt 收口单一源**（新建 `src/lib/server/wait-protocol-prompt.ts`、chat + task 四处引用同一份、删三处漂移）：抽共用「写完 → wait_for_user → shell curl 挂等」的纯机制纪律 + 三认知陷阱（turn 矛盾 / 回复完≠收尾、所谓「结束」其实是「断开」/ anti-loop 误报）；chat 侧补「每轮 `[USER_REPLY]` 尾部拼一句 wait 提醒」（recency 注入、抗长上下文把协议冲淡导致漏调）+「工具跑完 ≠ 回答、结果 / 链接 / 结论必须写进回复正文」、`wait-ack` maxDuration 提到 24h。③ **Windows nsis 可选安装路径**：`electron-builder.yml` `oneClick:false` + `allowToChangeInstallationDirectory`、首次手装走向导能选目录（自更新仍静默、per-user 不强制 UAC）。④ **禁整页刷新快捷键**：`main.js` `before-input-event` 拦 `cmd/ctrl+R` / `cmd+shift+R` 强刷 / `F5`（dev+prod 都禁）——桌面 app 不该暴露浏览器整页刷新、误触丢输入草稿 / UI 临时态（持久化态走 server + SSE replay 不受影响）；只拦这几个键、不碰 cmd+C/V/A / cmd+W / cmd+Q / devtools。⑤ **mac/win 自更新故意不统一（已评估、别复用重构）**：共享层已抽好（弹窗去重 `wasPrompted`/`markPrompted`、页面「新版本」标识 `notifyPageUpdateReady`、对话框 `promptUpdateOnce` 文案参数化、入口分流 `installUpdateNow`、版本比较 `isNewer`——改一处两端生效）；真正分两套的只有「下载+安装」核心（win `electron-updater` 一把梭 ≈18 行 / mac 无证书跑不了 Squirrel.Mac、自实现 `fetch dmg + hdiutil + ditto` ≈97 行）——底层是两个不兼容方案、连「查更新」都难统一（win 是查+下载一体的事件回调），强行抽接口反增耦合。**下个 AI 别再尝试复用重构自更新。**
- **chat 漏调 prompt 第一铁律加固 + anti-loop 软提示定调（v0.7.20）**：用户挂超长连接实测（main.log task vn2ckn）出两个结论。① **anti-loop = 软提示、非硬强制**（闭环 v0.7.19 ③ 待验证）：第 1 轮 long-poll 挂 67 分钟（10:28→11:35）curl 不断、run 不退——Cursor「flagged as looping / 处于循环状态」是能无视的软提示、不逼退出、KEEPALIVE 策略不用动。② **wait_for_user 漏调真实存在、概率性、纯 prompt 没根治**（修正 v0.7.17~18「漏调已修」的乐观结论）：12:07:52 用户回「好的」→ 12:07:57 SDK FINISHED、中间 0 次 wait_for_user（和最初 acmri2 同款）；对比 fxjb3s 的「好的」「ok」没漏 = 同输入不同结果、composer 软约束 hold 不住、**收尾语境（好的 / 谢谢 / 收到 / 没事了 / ok）最易触发误判「对话结束」而省 wait**。**用户否决「服务端 resume 兜底」**（原话「我就是不想冷启动、不多启动才搞这套 shell long-poll」——resume 起新 run 正撞「单 run 省计费」硬约束）、定调走 **prompt 加固**：`chat-runner.ts buildInitialPrompt` 改 2 处（精简后单一源、避免冗余）——① 总纲把原『循环往复直到用户主动结束』（给 agent『可自判结束』的错误锚点）换成『无限循环、永不自行结束』+ 新增「🚨 第一铁律：你没有结束对话的权力」整段讲透 turn 机制（emit 后不接 tool call → turn 结束 → Run 永久死 → 冷启动；唯一结束信号 [CANCELLED]；收尾语「好的 / 谢谢 / 收到 / ok」是普通消息、回完照样 wait）；② USER_REPLY 分支补一句指针「收尾语也不例外、见开头第一铁律」。（初版在关键规则 1 / 标准动作也各加过同款警告、后精简掉重复、只留总纲单一源 + USER_REPLY 指针）⚠️ 仍是软约束、composer 可能偶发不听、但决策路径上的错误锚点已清。③ 附带：几个 task long-poll 中途 SDK ERROR（fxjb3s 9.5min / mygeom 24min、message 空）但 vn2ckn 挂 67min 没事 = 非「挂久必挂」、根因待查（疑 test/正式 race 或 SDK 偶发、非 anti-loop）、和漏调两回事。
- **wait_for_user 引导焊死「移后台≠exit」+ 纯 shell 化讨论定调保留 MCP（v0.7.19）**：① 接 v0.7.18——`buildShellWaitGuidance`（chat+task 共享）原「curl 意外 exit 再跑一次兜底」拆成两条死边界：「被 shell **自动**转后台」≠「curl exit」（转后台后 curl 还活着、KEEPALIVE/终态行继续推、**绝不重发**继续等）、只有「真 exit」（shell 明确给 exit code 非 0 且 stdout 一行没有）才重发一次兜底——防 agent 把「被自动转后台」误判成「连接断了」狂发第 2 条 curl。② **纯 shell 化讨论 = 维持 mcp+shell 两段式**（用户问「能否去掉 wait_for_user 的 MCP 跳、直接一条 shell」）：技术可行（wait-ack route 就地建 entry、pendingMap 本就按 taskId 存、token 只是冗余二次校验）但 ROI 不划算——ask_user 必须留 MCP（问题清单结构化 payload、纯 GET curl 传不了）、wait_for_user 自己 chat（无 action_id、URL 固定）能纯 shell 但 task（带 action_id/artifact_path）要手拼 query 易错、还会让 chat/task 裂成两套等待机制违背单一源；省的只是「每轮一次工具调用」不修任何 bug（漏调 v0.7.18 已修）。③ ⚠️ **待验证认知：long-poll 等待期 KEEPALIVE 滚动仍触发 Cursor anti-loop**——用户实测 chat 等待时 composer 收到 Cursor 内置「flagged as looping / 处于循环状态」提示（grep 本仓无此串 = Cursor IDE 层真实提示、非 agent 幻觉）。route.ts 注释当年只记张力一半（**静默**几分钟→agent summarize 退出 bias、所以才改 KEEPALIVE 可见行）、现补另一半（**每 60s 同样的 [KEEPALIVE]**→「循环」bias）；两难 = 静默判卡住 / 滚动判循环。这次 agent 扛住没退（钢铁纪律 hold 住）。**实测闭环见 v0.7.20 ①：长连接挂 67 分钟 curl 不断、run 不退 = 该提示是软提示（能无视）、非硬强制、KEEPALIVE 策略不用动。**
- **test 包补 SDK 平台包 + wait_for_user 禁后台→简化单条 curl + 端口文案（v0.7.17~18）**：① **本地 `electron:dist:test` 缺 SDK 平台包 → 对话全挂**：`@cursor/sdk-<platform>`（含 native `cursorsandbox` + `rg` 二进制）运行时动态拼名加载、Next standalone nft 追不到、CI 靠 `npm install` 补、但本地 test 打包没这步 → SDK 连 API key exchange 端点 `fetch failed` → agent run error（**修正 v0.7.6 那条「本地组包缺平台包但有降级、一直能跑」的认知盲区**——降级只在「整包缺失」时走、test standalone 是「能 require 到 @cursor/sdk 主包、但缺平台子包」、SDK 内部直接 fetch failed 吞不掉、必挂）。修：`scripts/lib/assemble-server.mjs` 加 `addSdkPlatformPackage`、检测到本地 pnpm 符号链接拓扑（`.pnpm` 存在）时把当前平台 SDK 包从根 `.pnpm` 拷进 server 布局 + 建 symlink、CI hoisted 布局自动跳过、不影响发版链。② **wait_for_user 后台 bug**：composer-2.5 把保活 long-poll curl **放后台跑**（实测截图原话「Shell 在后台运行」）→ shell 秒返回不阻塞 turn → SDK run 提前 FINISHED → 每条消息重启新 run（违背「单 run 保活省计费」、对话「自己结束」要重发）；引导文本 / chat prompt 反复强调「前台」却**没一条显式禁后台**——`buildShellWaitGuidance`（chat+task 共享单一源）+ chat-runner `buildInitialPrompt` 三处加「必须前台、禁 `&`/nohup/disown/is_background」禁令。⚠️ 纯 prompt 软约束、composer 仍可能偶发不听、不行再上服务端兜底（检测「调了 wait_for_user 却 run 提前 FINISHED + entry 未 resolve」的误退信号自动续接 / 改文案）。**v0.7.18 用户拍板走简化路线（不上服务端兜底）**：旧引导给的是 `while + curl --max-time 1800 + tee + grep` 的「无限重连」命令（V0.6.21 防连接断的过度设计）、但「循环命令」本身就在诱导 agent 放后台 / 自己重连——用户原话「我让它 shell 一直保持就是不想 resume 冷启动、你反而要用禁令防它」。砍掉 while/max-time/tee/grep/mktemp/set+e、引导改**单条 `curl -sN`**：本地回环长连不会断、靠服务端 60s KEEPALIVE 维持（防 SDK shell idle-timeout 杀连接）、用户 ack 时 resolve 写终态行 + 关流、curl 自然 exit。命令越简单 agent 越难带偏（删 `terminalSignalGrepPattern`、`TERMINAL_SIGNAL_TOKENS` 留作协议清单 + 一致性测试；chat-mcp / chat-runner / wait-ack 三处实现注释同步去掉 while/max-time 旧描述）。**实测又修正一个认知**：单条 curl 跑起来后、**Cursor SDK shell 工具会因「命令长时间不返回」自动把它转后台**（超时机制、非 agent 主动——events.jsonl 实证 shell args 无 is_background 但 composer thinking「发现被后台启动了」）——所以 v0.7.17「禁后台」的因果其实错了（不是 composer 主动放后台导致 run 退、是 SDK 自动转后台 + composer 被「禁后台」禁令带得误以为违规、纠结/重调/退出）。prompt 再改：明确区分「agent **主动**加 `&`/nohup/is_background = 禁」vs「SDK **自动**转后台 = 正常、别慌别重调别退出、继续等后台 shell 推来的 KEEPALIVE/终态行」、chat（chat-mcp + chat-runner）+ task（_super.md 3 处旧 while 描述）全覆盖。实测 task acmri2：单条 curl + 被自动转后台、但 run 没退、连接稳挂、用户回复后 agent 正常接上（main.log 无 FINISHED/abort = 之前「对话自己结束」的病已好）。③ Electron 端口冲突 dialog 文案硬编码「8876」改 `${PORT}`（test 模式显示 8776、底层检测 / 清理逻辑本就用对了 PORT、纯文案误导）。⚠️ **同机两个 SDK app 实例（test 8776 + 正式 8876）并发跑 run 会 race**（[官方已知 bug](https://forum.cursor.com/t/concurrent-headless-cursor-agent-invocations-fail-without-delay/142677)：cursor-agent 多进程 session 初始化 / 文件锁冲突、一个正常一个秒 ERROR 无 message）——同进程内多 agent 不受影响、跨进程才撞；铁律 test 验证期间别和正式同开、验完即关（已入 learned-conventions）
- **配置 localStorage → config.json 无感迁移（v0.7.16、用户拍板「不能影响已有用户、要无感」）**：桌面端配置原存浏览器 localStorage（Chromium leveldb）、硬伤多——按 origin 含端口隔离（换端口 / 同步 test 读不到旧配置）、不透明 leveldb、Electron 主进程读不到。改存 `data/config.json`（新 `/api/settings`：GET 读 / PUT 原子写 tmp+rename、跟 `FE_AI_FLOW_DATA_DIR`、主进程可读、备份 / 同步 test 直接拷文件）。**无感迁移**（老用户零操作零丢失）：`local-store.ts` 内存缓存 cache（模块加载即用 localStorage 兜底、启动无空窗、`getSettings()` 同步签名不变、9 处调用方零改）+ `initSettings()`（启动 await 一次：文件在→用文件权威 / 文件不在→把旧 localStorage 配置写进文件完成迁移；`initPromise` 单飞、并发共享 + 失败清空可重试、防 SPA 不刷页永久卡 localStorage）+ `saveSettings` 双写（文件权威 + 过渡期 localStorage 回滚保险）；`providers.tsx` + `use-settings.ts` 启动 `await initSettings` 再读。⏰ **15 天清理任务**：`REMOVE_LOCALSTORAGE_AFTER = "2026-06-28"`、过期后 dev 控制台红字提醒——确认同事都升过本过渡版后做「清理版」：删掉 localStorage 读 / 写 / 迁移、saveSettings 改纯文件、只留 config.json + 缓存（**后续 AI 接力时若已过此日、请提醒用户做清理版**）。⚠️ apiKey / gitToken 仍明文存 config.json（同旧 localStorage 安全级别）、后续可上 Electron safeStorage 加密
- **飞书 @ 测试人员切 user_key 体系（v0.7.14、官方 MCP 服务端变更逼迁）**：06-09 还能用的 lark_user_id mention 06-12 起被官方 MCP `add_comment` 拒（`bytedance.bits.collect_public:userKey cross tenant`、对照实验确诊服务端改按 user_key 校验）——`feishuTesterUserIds` 改名 `feishuTesterUserKeys` 存 user_key、`set_feishu_testers` 入参 `user_ids → user_keys`、action-ship.md §2 探测省掉 search_user_info 转换步（role_members 的 member.key 直接用）、§4 mention/notify 全换 user_key。⚠️ **官方通知链路同时坏了**（user_key 评论能发、@ 蓝色渲染、但不推飞书通知；AT_USER_BLOCK / blockType:user / 纯文本 + notify 全组合实测不推、UI 手动 @ 正常——评论 mention 数据模型已迁 blockId 引用、MCP 拼不出）：§4 已标注「通知可能未送达」、artifact 提示用户必要时 IM 手动知会、等官方修复
- **壳原生 picker + 钥匙串静默 + dialog 防误关（v0.7.14 同批、test 实例 CDP 验证过）**：① 桌面端文件 / 目录选择改走 Electron IPC（`electron-app/preload.cjs` 暴露 `window.__nativePicker` → 主进程 `dialog.showOpenDialog`、秒弹 + 自动聚焦）、`native-picker.ts` 优先壳通道、HTTP + osascript 链路留作浏览器 dev 兜底（用户拍板大方针「全部用原生」、已入 ui-conventions）；② `use-mock-keychain` 开关绕开 mac 钥匙串——ad-hoc 签名每版 cdhash 变、Safe Storage 钥匙串条目对新版失效、同事每装新版必弹「想要使用钥匙串中的机密信息」（本机工具、数据本就明文落盘、磁盘加密无意义）；③ 带草稿表单的 dialog（new-task / advance、revise 原有）加 `disablePointerDismissal`——用户实测关「目标仓库」下拉点空白把整个弹窗带没、草稿全丢
- **代码跳转双 IDE + 多仓路径兜底 + picker 反馈（v0.7.14 同批）**：① `buildCursorLink` 改名 `buildIdeLink` 支持 `idea://open?file=...&line=...` 协议、设置页「个人信息」卡加「代码跳转 IDE」选项（Cursor / IDEA、`settings.jumpIde`、展示组件用轻 hook `useJumpIde` 读）；② 多仓 task 的 artifact 路径**首段不是仓短名 = agent 漏写仓名前缀**（实测 36-ship 写 `apps/...` 点击弹「路径不存在」）——`hasValidRepoPrefix` 校验不过的降级纯文本不给假链接（page 传 `repoShortNames` 给 ArtifactPanel）、`_shared.md` §3 同步补多仓反例正例；③ composer 附文件 / 附目录按钮 picking 时转 spinner（mac osascript 冷启动 ~1s、用户反馈「点了没反应」）；④ 顺手修「学员交接2.1」meta.json 尾部多 8 个 `}` 的损坏（写入事故、boot recovery 每次启动刷错）
- **产品显示名「AI工作流」（v0.7.2 用户拍板）**：`productName` + 页面 title + header + 用户可见提示语全改；**内部标识一律不动**——localStorage key（`fe-ai-flow:settings`、改了用户配置全丢）、MCP client name、appId（`com.jianger.fe-ai-flow`、改了 win 升级裂成两个 app）、release 产物文件名（artifactName 写死 ascii、latest.yml 下载链路稳）；壳里 `app.setPath("userData", appData/fe-ai-flow)` 钉死数据目录、显示名以后随便改数据不漂移
- **壳落盘日志（v0.7.2）**：打包后没终端、`main.js` 全部 console 输出 + server stdout/stderr + 生命周期事件（启动 / server spawn / 退出 / 端口清理）双写 `userData/logs/main.log`——同事那边「双击没反应」之类问题直接要日志文件、不再盲猜
- **win 更新交互升级（v0.7.3 用户拍板）**：弃 `checkForUpdatesAndNotify` 的英文系统通知 → 下载完弹原生中文对话框「立即重启更新 / 稍后」（同版本只弹一次、`userData/update-prompted.json` 记账）；点稍后或下次进来 → 页面 header 亮「新版本 vX」标识（壳 `executeJavaScript` 注入 `window.__appUpdateVersion` + 事件、`did-finish-load` 重注入防刷新丢）、点标识 confirm 后页面导航 `app-update://install` 伪协议、壳 `will-navigate` 拦截 `quitAndInstall`；浏览器 / mac 环境壳不注入、badge 恒不显示。注意 **v0.7.2 → v0.7.3 这次升级走的还是老体验**（弹窗逻辑在新壳里、装上 v0.7.3 后下次升级才见到）
- **MCP OAuth 改走系统浏览器（v0.7.4 用户拍板）**：桌面端不再开应用内子窗——`use-mcp-oauth.ts` 用 UA 判 Electron、跳过 about:blank 预开窗（预开保手势是浏览器才需要的）、直接 `window.open(authUrl)` 被壳 deny + `shell.openExternal` 转系统浏览器；postMessage 回传链路在该场景天然断、授权完切回应用窗口靠已有的 focus 刷新兜住；壳 `setWindowOpenHandler` 删 about:blank allow 分支、浏览器路径行为不变
- **mac Dock 不再多绿色 exec 图标（v0.7.5）**：主二进制 as node 跑 server 会被 LaunchServices 标成 Foreground app（lsappinfo 实锤 next-server 上 Dock、显示通用 exec 图标）——改用 bundle 内 `AI工作流 Helper.app`（LSUIElement=1、永不上 Dock）跑 server、VS Code extension host 同款方案；helper 路径用 `app.getName()` 拼、改显示名不裂；hooks 孙进程链不受影响（server 的 execPath 变 Helper、同样 as node）。⚠️ 用户本机日常跑着这个 app 当生产用——**别在本地 open 打包 app / 占 8876 验证**（学到 learned-conventions）
- **四连修（v0.7.13、用户一次反馈五条）**：① 裸链接尾部 `_` 被 GFM autolink 当标点剥掉、点开 404——新增 `src/lib/remark-keep-trailing-underscore.ts` remark 插件（只缝「裸链接」、显式 `[x](url)` 不动）+ 4 条回归测试、两处 ReactMarkdown 挂上；② 全局滚动条 dark 化（globals.css：thin + 半透明拇指、webkit + Firefox 双写）；③ 模型列表到处拉、每次 5-15s——双层缓存：客户端 localStorage SWR（TTL 24h、命中秒出 + 后台静默刷新、`use-models.ts`）+ server 内存 TTL 10 分钟（`/api/models` 按 apiKey）；④ 文件 / 目录选择全换系统原生 picker——新 `/api/fs/pick-native`（mac osascript 多选 / win powershell：文件多选、目录单选 / linux 501）+ 客户端 `src/lib/native-picker.ts`、repo-card 选仓库 + composer 附文件 / 附目录（拆两个按钮、原生没有混合模式）全接入；**自绘 FsPickerDialog + /api/fs/{list,home,pick-folder} 全删**；⑤ wait_for_user 用户问「能否简化成一条长链接」——现状 while+curl 重连机制效果上就是单长连接、MCP 工具直接阻塞会撞 idle 5 分钟被砍的老坑（V0.3.5 立机制的原因）、维持现状
- **mac 应用内自更新（v0.7.12、免证书）**：用户实测痛点「每版更新都要去 系统设置→隐私与安全性 放行 + 输密码」——根因：浏览器下载带 quarantine 标记 + ad-hoc 签名每版 cdhash 都变、Gatekeeper 把每个新版当全新可疑 app。解法：壳自己 fetch dmg（**壳进程落盘的文件没有 quarantine、Gatekeeper 不评估**、实测 xattr 只有 com.apple.provenance）→ hdiutil attach → 旧 app rename 暂存（同卷原子）→ ditto 新 app 就位（保留签名 / xattr、失败回滚）→ 弹「立即重启」relaunch；下载进度走 Dock 图标 setProgressBar；非常规安装位（/Volumes/ 里直接跑）或任一步失败降级开下载页。win electron-updater 链路不变。彻底零确认 + 首次安装也免弹窗仍需 Apple 开发者证书（99 美元/年）、用户暂不买
- **chat 模式对话 UI 重做（v0.7.11、参照 Cursor agent window、用户点名）**：EventStream / EventRow / StreamingAssistantRow 加 `variant="log" | "chat"`——chat 形态：窄列居中（max-w-3xl）、AI 回复无容器平铺 prose、用户消息浅色圆角块（附件随块内）、thinking / tool_call / info 压成单行细条目（小图标 + 摘要、hover 显时间、点击展开、连续过程行紧凑堆叠）、composer 重做成圆角输入岛（Textarea 去边框嵌入、focus-within 岛框反馈、左下模型选择、右下 icon 附件钮 + ArrowUp 圆角发送钮）、顶栏轻量化（状态文案仅异常 / 发送中出现、awaiting badge 不再常驻）；task 模式 log 形态零变化（默认 variant）；headless Chrome 截图自查过整体形态
- **本地 test 实例机制（v0.7.9 用户拍板「可以本地测、但隔离」）**：`pnpm electron:dist:test` 打「AI工作流test」包；壳按**可执行文件名**含 test（或 env `FE_AI_FLOW_TEST=1`）探测 → 端口 8776 / userData `fe-ai-flow-test` / 跳过 updater、单实例锁按 userData 天然独立——agent 本地验证不再碰用户正式实例（8876 + fe-ai-flow）。踩坑沉淀：`-c.productName` 不改 asar 内 package.json、`app.getName()` 探测不可靠；mac Helper 路径不能 getName() 拼、改扫 `Frameworks/* Helper.app`；spawn 加 `error` 事件监听（ENOENT 此前静默挂死 pid=undefined）
- **导航 / 链接规范化 + 版本号显示（v0.7.8、全站 UX review）**：① 设置页「返回」从写死 `href="/"` 改 `router.back()`（无历史兜底首页）——用户实测「任务详情→设置→回不去」；② chat 模式顶部条补「返回」按钮（跟 task 模式同款、此前只能点 logo）；③ 壳 `setWindowOpenHandler` **零白名单**——站内 URL 开 Electron 子窗的 allow 分支删掉（AI 给的 `127.0.0.1:8876/...` 绝对链接点击「应用内闪一下」、用户实测差评）、所有 window.open 一律系统浏览器；④ 壳注入 `window.__appVersion`、设置页标题旁显示版本号（用户「不确定装的是不是最新版」）；⑤ task-card 标题真 Link 化（键盘 tab 可达）；⑥ 新规则文件 `.cursor/rules/ui-conventions.mdc`（导航 / 链接 / 反馈 / 设计 skill 用法四节）+ 引入 `frontend-design`（Anthropic 官方）和 `ui-ux-pro-max` 两个设计 skill 进 `.cursor/skills/`
- **mac 更新提醒 + markdown 链接统一新窗口（v0.7.7）**：① mac 壳启动时请求 GitHub `releases/latest` 拿 302 location 抠版本号（不走 API 不吃 rate limit）、比 `app.getVersion()` 新则弹「打开下载页 / 稍后」+ 复用 badge 链路（注入 `__appUpdateMode: install|download`、UpdateBadge 按 mode 切 confirm 文案、`app-update://install` 壳侧分流 win quitAndInstall / mac openExternal 下载页）；② AI 回复 / artifact 里 markdown 原生链接此前是裸 `<a>` 同 frame 导航、桌面端点相对路径链接整窗跳 404（用户实测「点了没反应」）——新增 `src/components/markdown-link.tsx` 统一渲染：http(s) → target=_blank（浏览器新 tab / Electron 转系统浏览器）、相对路径 / 其它协议（AI 幻觉链接）→ 等宽纯文本不可点；事件流 MarkdownText + artifact-panel 两处 ReactMarkdown 接入；cursor:// 跳转（artifact code 组件 / 事件流附件）与 MR 外链行为不变
- **安装包平台依赖修正（v0.7.6）**：win 同事「获取模型列表」报 `Unexpected token '<'`（前端拿到 HTML 500 页）、排查实锤两个 ubuntu 组包带来的平台 bug：① `sqlite3` 的 `.node` 是 linux ELF、win/mac 上 require 直接 `ERR_DLOPEN_FAILED`（mac 同源布局 sqlite3 整包缺失反而没事——`MODULE_NOT_FOUND` 走 SDK 降级、「存在但错架构」吞不掉）；② SDK 平台工具包 `@cursor/sdk-<platform>`（ripgrep + 沙箱 helper）运行时动态拼名加载、nft 追不到、全平台缺失——修法：electron win/mac job 解 tar 后在**目标平台 runner** 上 `npm install --no-save` 补对应平台的 sqlite3 + SDK 平台包、再 `node -e "require('sqlite3')"` 实加载验真防带病发版。⚠️ 欠账：绿色包 win zip（ubuntu 组）同样带 linux sqlite3、待跨平台拉 prebuilt 修；本地 dev 组包（isolated trace）sqlite3 / 平台包整包缺失但有降级、一直能跑、不动

- **server 数据目录可注入**：新增 `src/lib/server/data-root.ts`（`FE_AI_FLOW_DATA_DIR` env 优先、回落 `process.cwd()/data`）、task-fs / mcp-oauth / uploads route 三处硬编码全部改走它——Electron 下 data 落系统 userData、dev / 绿色包行为不变
- **Electron 壳 `electron/main.js`**（纯 JS、不过 tsc）：单实例锁；`spawn(process.execPath, [server.js])` + env 三件套（`ELECTRON_RUN_AS_NODE=1` 让 execPath 表现为 node 且被 hooks 孙进程继承 / `PORT=8876` + `HOSTNAME=127.0.0.1` / `FE_AI_FLOW_DATA_DIR=userData/data`）；起 server 前探 8876 端口、被占（旧绿色包还在跑）弹 dialog 确认后杀占用进程；轮询就绪后开 1280x800 窗口（记忆上次尺寸）；关窗杀 server 子进程；win `autoUpdater.checkForUpdatesAndNotify()`（mac 未签名跳过）
- **electron-builder**：壳进 asar、组好的 server 布局（standalone + prompts/skills/scripts、**删 data/ 防隐私泄漏**）走 `extraResources` 进 `resources/app-server/` 不进 asar；**不再打便携 node**（Electron 自带运行时）；win `nsis`（oneClick、装用户目录免管理员）+ mac `dmg`（arm64）；`publish: github` 自动产 `latest.yml` 喂 electron-updater；图标 `packaging/icon.png`（buildResources 指 packaging、builder 自动转 ico/icns）
- ⚠️ **electron-app 依赖必须用 pnpm 装**：electron-builder 按根 lockfile 判定 pm=pnpm、npm 装的 node_modules 收集不到、会 fallback 把主项目 production 全家桶打进 asar（实测 271M → 修后 2M）
- **CI**（v0.7.15 起绿色 zip job 已删、唯一发版链 = electron）：electron win/mac 矩阵 job **复用 ubuntu job build 的 standalone**（tar artifact 传递——纯 JS 跨平台、且 win runner 上 next build 撞 `EPERM scandir "Application Data"` junction 必须绕开）；组 server 布局逻辑从 `package-release.mjs` 抽公共函数 `scripts/lib/assemble-server.mjs` 复用；v0.7.0 tag CI win 失败、v0.7.1 修复重发
- 已知风险（用户已确认）：未签名 exe 首次装 SmartScreen 要点「仍要运行」；mac 无公证 autoUpdate 不可用；桌面端 localStorage 独立于浏览器、设置要重配；旧 data 迁移 = 手动拷 `data/` 到 userData（mac `~/Library/Application Support/fe-ai-flow/` / win `%APPDATA%\fe-ai-flow\`）

### V0.6.34：win launcher 一键自动更新——有新版自动停旧进程（2026-06-11）

背景：原 launcher 流程「端口在跑 → 直开浏览器退出」、更新永远轮不到——同事得先去任务管理器杀 node.exe 才能吃到新版、对非前端复杂度太高。

- **`packaging/launch.ps1` 流程重排**：先查 GitHub latest（fail-open）→ 端口在跑且**无新版** = 直开浏览器（日常零感知）；在跑且**有新版** = `Stop-ServerOnPort`（`Get-NetTCPConnection -LocalPort` 拿 PID + `Stop-Process`、老系统 fallback netstat 解析；只杀监听本端口的进程、不误伤其它 node）→ 等端口释放 → 走原更新 + 重启
- 同事体验：发新版后**只需再双击一次桌面图标**、停进程 / 更新 / 重启全自动
- ⚠️ 鸡生蛋：这个新 launcher 本身要随包分发——**同事吃 v0.6.34 这一次仍需手动停一次服务（或重启电脑后点图标）**、从下一版起才是真·一键
- 取舍：点图标时 agent 正在跑任务会被中断——主动行为、可接受；mac launcher 未同步改（主要用户是自己、需要时再说）

### V0.6.33：「再聊聊」改非模态停靠弹窗（2026-06-11）

背景：Windows 同事反馈——plan tab 点「再聊聊」、模态弹窗遮罩把方案文档整个挡住、写 revise 反馈时没法对照文档「摸瞎写」。所有 action 的再聊聊共用同一个 `revise-dialog.tsx`、一处改全生效。

- **`ui/dialog.tsx` 新增 `DialogDockedContent`**：非模态「角落停靠」变体——无 Backdrop 遮罩、固定视口右下角（`w-[min(28rem,100vw-2rem)]` + max-h 内部滚动）、典型 UI 组件下沉 ui/ 单一来源
- **`revise-dialog.tsx`**：Root 加 `modal={false}`（不锁滚动 / 不拦点击 / 不 focus trap——弹窗开着可滚动、选中左侧 artifact 文本）+ `disablePointerDismissal`（点外部不关、草稿不丢；Esc / X / 取消仍可关）、Content 换 `DialogDockedContent`
- ⚠️ base-ui 1.4.1 的 prop 名是 `disablePointerDismissal`、不是新文档里的 `dismissible`（typecheck 踩过）
- 输入框 / 贴图 / Cmd+Enter / memo 防抖那套全不动；AskUserDialog（AI 选择题）保持模态不动——选项在弹窗内自洽、不需要对照文档
- **.1 补丁（用户实测指出）**：非模态后弹窗开着「通过」等按钮仍可点、ack 走掉后弹窗悬空指向已结束的 action——task page 把 canAck 提为 useMemo + effect「canAck 一丢自动收弹窗」、任何路径（通过 / 停止 / agent 推进 / 重启）都兜住

### V0.6.32：path-utils Windows 路径适配（2026-06-11）

背景：Windows 同事（V0.6.30 绿色包用户）反馈 artifact 里的文件路径不可点击跳转。根因：agent 在 Windows 业务仓写的路径是 `D:\IdeaProjects\...\Api.java` 盘符 + 反斜杠形态、`src/lib/path-utils.ts` 整套只认 `/`。

- **`looksLikePath` / `buildCursorLink` / `pathBasename`**：计算前把 `\` 归一化成 `/`；盘符绝对路径（`D:\` / `D:/` 起手）视作绝对路径不拼 baseDir；cursor 链接拼成 `cursor://file/D:/...`（同 VS Code `vscode://file/c:/...` 约定、**盘符段 `:` 不 encode**、encode 了 Cursor 不认）
- **`getCommonParentDir` / `getEffectiveCwd` / `getRepoShortNames`**：同样归一化、Windows 多仓（`D:\IdeaProjects\` 下三仓）能算出 `D:/IdeaProjects` 公共父目录（原来算出空串、SDK run cwd 直接坏）；跨盘符返 `""` 走 fallback；裸盘符公共段补 `/`（`D:` 是盘相对语义）
- 输出统一正斜杠：Node spawn cwd / Cursor 协议在 Windows 都接受 `/`、下游字符串比对单一化
- 单测 +9（盘符链接 / 带行号 / 反斜杠相对路径拼 baseDir / basename / Windows 多仓 cwd）、全量 64 测试过

### V0.6.31：revise 跳处理自动纠正 + mac 绿色包（2026-06-10）

**A. 「未处理 revise」服务端自动纠正（用户实测踩坑、harness 硬化）**：

- 实测事故：用户对 review #23 点「再聊聊」问了个问题、agent 收到 [ACTION_ACK revise] 后**什么都不干**（没答疑没弹窗）、直接重调 wait_for_user 且不带 action_id → 服务端入待命态、pendingAck 被清、UI 只剩「推进」、用户没法再对该 action 说话。prompt 协议写了「处理完带同一 action_id 重新等」、但纯软约束、模型这次没遵守
- 修法（chat-mcp、GLOBAL_KEY bump V10）：`unansweredRevises` Map（taskId → {actionId, artifactPath}）——revise ack 时置位；agent 重调 wait_for_user **不带 action_id 且标记在** → 服务端**强制按原 action 注册 ack 态**（UI 的 通过/再聊聊 不丢、用户可继续追问）+ 引导文本头部加「🚨 协议违规已被纠正」段责令先补处理（问类 emit 答疑 / 改类弹窗）再跑 shell
- 标记清除：带 action_id 重新等（正轨闭环）/ approve / 用户推进新 action（submitNextAction）/ cancelPending（取消、重启 action）。内存态、服务重启丢——重启本来就断 run、合理取舍
- 配套 prompt 收紧：_super.md / action-{plan,build,review}.md 的「处理完再调一次 wait_for_user」补「**必须带同一 action_id**、不带 = 服务端判协议违规自动纠正」
- 状态一致性由服务端兑付：agent 听不听劝只影响答复质量、UI 不再被带坏

**B. mac 绿色包（darwin-arm64 / darwin-x64）**：

- `package-release.mjs` 加平台位置参数、CI 一次出 3 包；darwin 便携 node 从官方 tar.gz 只抽 `bin/node`、zip `-y` 保留可执行权限
- `packaging/launch-mac.command`：双击即跑、逻辑同 win 版（已跑直开 / releases 自动更新 rsync 覆盖留 data / nohup 起 server / 等端口开浏览器 / 桌面软链快捷方式）；启动时 `xattr -rd com.apple.quarantine` 自解包内 node 的 Gatekeeper 标记、**首次需右键 →「打开」过门**（README 已写）；更新下载按 `uname -m` 选对应架构 asset
- mac 实机验证：解 zip → launcher 语法 ✓ → 便携 node 起 standalone server（首页 / API 200）✓

### V0.6.30：Windows 绿色包发版链——零 node 环境同事解压即用（2026-06-10）

背景：后端同事机器没 node / pnpm、源码跑门槛太高。方案 = 绿色 zip（standalone + 便携 node + 静默 launcher）+ GitHub Release 自动发版自动更新。用户拍板不做 Docker（本地优先架构：agent 改本地仓 / cursor:// 跳本地 IDE / hooks 注绝对路径、容器全断）。

- **standalone 构建**：next.config 按 `BUILD_STANDALONE=1` 开 `output: "standalone"`（日常 dev / `pnpm serve` 的 next start 不受影响、env 隔离）；`outputFileTracingRoot` 固定项目根——home 下有杂散 lockfile 时 Next 把 workspace root 推断到 `~`、standalone 产物嵌套整段 `Documents/my/...` 路径（实测踩到）
- **组包脚本 `scripts/package-release.mjs`**：standalone 平铺为包根（server.js 启动自带 `process.chdir(__dirname)`、prompts / scripts / data 等 `process.cwd()` 路径全命中）+ 显式拷 prompts / skills / hook 脚本 + 便携 node（latest v22.x、只抽 node.exe 一个文件）+ launcher + VERSION。**隐私剔除**：file tracing 会把本机 `data/`（任务数据 + mcp-oauth 凭证）拖进 standalone、组包无条件删
- **launcher（`packaging/`）**：`start.bat` → `launch.vbs`（wscript 零闪窗）→ `launch.ps1` 四步：已跑则直开浏览器；启动前查 GitHub releases/latest、有新版下载 robocopy 覆盖（`data/` `logs/` 排除保留、网络失败 fail-open 不挡启动）；起包内 node 跑 server（隐藏窗、日志落 `logs/`）；等端口 → 开浏览器 + 首次自动建桌面快捷方式。⚠️ ps1 / vbs / bat 故意纯 ASCII 注释——Windows PowerShell 5.1 对无 BOM UTF-8 中文会乱码、可能破坏解析
- **hook 注入 node 改 `process.execPath`**（stop-hook-inject）：绿色包机器 PATH 可能没 node、裸 `node` 命令两道闸必挂；execPath 正好指向包内便携 node.exe、源码跑 = 系统 node、行为不变
- **CI 发版 `.github/workflows/release.yml`**：push `v*` tag → build + 组包 + 传 GitHub Release（仓库 public、匿名可下）。发版 = 打 tag 一步、同事侧 launcher 下次启动自动更新

验证：mac 本地 standalone 组包后实际起包（首页 / API / 静态资源 200、data/ 运行时自建）✓；typecheck / lint / 55 测试 ✓。⚠️ Windows 实机（bat / vbs / ps1 / 快捷方式 / 自动更新）待同事验。

### V0.6.29：learn action 实装——三层知识架构 + 防臃肿铁律（2026-06-10）

learn 从 V0.6.0 stub 转正、用户拍板设计（对标 Spec Kit constitution / OpenSpec living docs / superpowers skills 理念）：

**三层知识架构（learn agent = 知识路由器 + 园丁）**：

| 层 | 载体 | 加载方式 |
|---|---|---|
| L1 约定 / 习惯（短判断式） | 业务仓 `.cursor/rules/<主题>.mdc` | 通用 `alwaysApply`、专题 `globs` 定向（碰到匹配文件才注入） |
| L2 过程知识（step-by-step 手册） | 业务仓 `.cursor/skills/<name>/SKILL.md` | 按需唤起、复利最高 |
| L3 业务域知识（名词表 / 模块地图） | `business-glossary.mdc` | 常驻、条目极简 |

第 4 类 harness 建议（ai-flow prompt 缺陷）**只 propose 不落地**（agent 自改自己 prompt 有自污染风险）。

**核心机制**：
- **证据驱动**：挖全部 artifact + 事件日志的四类高价值信号（用户 revise 原话 / ask_user 拍板 / review bug + 用户裁决 / check 失败）——凭印象编造被后置检查 fail
- **两段式 HITL**：propose 表 → ask_user 逐条筛（落地 / 否决、复用 review §6 模式、零新 UI）→ 批准的才写知识载体 → wait_for_user
- **防臃肿铁律（用户拍板的一等约束）**：4 道准入闸（跨任务复用 / 证据强度 / 代码自明 / 预算 ≤7 条）+ 园丁义务（写前 read 目标文件、重复 merge 不新增、过时条目出修订、文件超 150 行提拆分）+ 0 条是合格结果
- **写入边界**：只许 `.cursor/rules/**` / `.cursor/skills/**` / `AGENTS.md`、不碰业务代码、不碰 .git（改动停工作区、用户顺手带进下次提交）

**准入放宽**（对老草稿）：merged-only + 一次性 → 「≥1 个 completed action 即可、可多次跑」（沉淀点在 review 阶段就暴露、第二轮先读上一轮不重复提炼）；merged 后推进 dialog 默认选 learn。

**改动面**：`action-learn.md` 全量重写；task-runner 准入解禁（`AVAILABLE_ACTIONS` + learn 前置条件）+ `loadActionPrompt` 补 `{{eventsLogPath}}` 供值（占位符对账测试当场抓到漏供）；`checkLearn` 后置检查（必备段 + 证据路径逐条验真 + 落地记录闭环）；advance-dialog 解禁 learn。⚠️ 真机跑一轮 learn 待用户验。

**同日实测追加（用户连续反馈）**：
- **ask_user 弹窗问题 markdown 渲染**：`MarkdownText` 从 event-stream/rows export、ask-user-dialog 问题文本从裸 `<p>` 换 markdown（原来 `` `code` `` / 列表全是字面量）
- **MCP 开关弹回 bug**：mcp-toggle-list 自管模式 PATCH 成功后丢弃返回 task、干等 SSE——而改黑名单只写 meta 不产生事件、SSE 永不推、开关「闪一下弹回」。修法对齐 ContextDocsPanel：PATCH 返回 task 经 `onUpdated → onTaskUpdate → setTask` 回传
- **learn 卡片副标题残留**：advance-dialog 副标题原是嵌套三元、fallthrough 把「沉淀」也显示成「提 MR 到 test」——抽 `ACTION_SUBTITLE` 常量表；顺带清掉 chat-mcp / page / finalize route 里「V0.6.3 起 / V0.6.0 不实现」的过期 learn 文案
- **批次选择加「自由改动」选项卡**（用户提议的形态）：批次列表末尾加显式选项卡「自由改动（不绑定批次）」、跟批次勾选互斥——三态全显式：选批（按批做计进度）/ 自由改动（`buildBatchDirective` 注入「不绑定批次」指令：范围以指令为准、不顺手开做未完成批次、不计批次进度）/ 都没选（拦提交、语义不明）。老语义「空=全做」废弃、想全做点「全选」
- **增量 build artifact 布局**：本轮动过的 task 置顶详写、沿用项收拢成段尾「### 沿用 / 未触及」一行清单（原来按 plan 顺序穿插、增量被夹在沿用中间）；沿用引用写行内代码 `` `build #18` ``、`looksLikeArtifactRef` 扩展识别 `<type> #<n>` 形态 → 点击跳转对应 action
- **hook 脚本 .sh → Node .mjs**（同事 Windows 实测踩坑）：hooks.json command 指 .sh 时 Windows 没 shebang 机制、按文件关联把脚本「打开」到 IDE（每次 hook 触发弹一次）、且两道闸（stop 交卷 / shell-guard）在 Windows 从未生效。改写 `stop-hook.mjs` / `shell-guard.mjs`（node 内置 fetch、去 bash/curl 依赖）、注入 command 改 `node "<绝对路径>"`；`upgradeFeHooksJson` 改「全量重写」——fe 自建的 hooks.json 跟期望（buildHooksJson 单一源）不一致直接覆盖、老 .sh 形式拉代码重跑任务即自动迁移；.sh 删除不留兼容

typecheck ✓ / lint ✓ / 55 测试 ✓。

### V0.6.28：cursor 链接多段行号宽容解析 + task 中途追加仓库（2026-06-10）

**A. cursor:// 链接多段行号（同事 + 用户双实测踩坑）**：

- agent 在 artifact 里写 `index.tsx:54,81-84,99` / `SendOrderDetail.vue:20-88, 189-210` / `TaskInfo.vue:147-154、1350-1363` 这类**逗号 / 顿号多段行号**——违反 `_shared.md` 路径硬约束第 4 条（每段补完整 path）、但 prompt 防不住、前端接管：
  - `path-utils.ts`：`parsePathWithLine` 正则放宽（逗号 / 顿号 / 分隔符后空格都认）；`looksLikePath` 空格校验只查路径部分（原来整条含空格直接拒、多段写法整条丢链接）；新增 `parsePathSegments` 把每段完整拆解（text / 起始行 / 前置分隔符）
  - `artifact-panel.tsx`：多段行号渲染成**每段独立 cursor:// 链接**、点哪段跳哪段（原来只能跳首段）、分隔符原样保留视觉跟原文一致
  - 新增 `tests/path-utils.test.ts`（16 用例、两次实测踩坑 case 全覆盖）
- 旧症状备查：多段后缀被当文件名 encode 进链接 → Cursor 弹「路径不存在」（前台）或静默无反应（Cursor 在后台、用户感知「点了没反应」）

**B. task 详情可中途追加仓库（同事需求「做着做着发现依赖另一个仓」）**：

- **只增不删**（用户拍板：删仓涉及已建分支 / MR 残留引用、边界多收益低）
- `edit-task-dialog`：已绑仓只读、下方新增「追加仓库」MultiSelect（候选 = settings.repos 减已绑）、提交时从 settings 现取新仓 per-repo 快照（线上 / 测试 / dev 分支、命名模板、check 命令）随行传——跟建 task 同款逻辑、server 读不到 localStorage
- `task-fs.updateTaskFields` 加 `addRepoPaths` + 5 个 `addRepoXxx` 快照字段：并集语义、快照只 merge 新增仓 key 不覆盖老仓固化值；PATCH route / task-store 同步
- **关键配套：`ActionRecord.cwd` 快照**——追加仓库会让 `getEffectiveCwd` 从单仓自身变公共父目录、artifact 相对路径基准漂移；`appendAction` 现在快照创建时 cwd、详情页 `baseDir` 优先用快照（老数据回退实时计算）、改仓后老 artifact 链接不失效
- 生效语义跟切模型同款：正在跑的 run 不受影响（cwd 启动时绑死）、下一个 action 生效；新仓下次 build 自动建分支（`planBranchesForBuild` 对无条目仓新建、零额外处理）

### V0.6.27：全面 review 落地——3 bug 修复 + harness 硬化 + 测试基建（2026-06-10）

外部 review AI 全面审计（代码健壮性 / 流程设计 / prompt 闭环性）后用户拍板「全部都改」、一次性落地：

**A. 确认 bug 修复（3 条）**：
- **B1 跨 chunk 锁失效**：`task-fs.taskLocks` / `task-runner.advanceChains` 是 module-level Map、没挂 `globalThis`——跟 chat-mcp（V9）/ runningTasks（V4）的既有策略矛盾、Next.js dev 下不同 route chunk 各持一份锁、`withTaskLock` / `runAdvanceExclusive` 跨 route 不互斥。两个都改挂 `globalThis`（`__feAiFlowTaskFsLocksV1__` / `__feAiFlowAdvanceChainsV1__`）。
- **B2 DELETE 漏停 chat agent**：`DELETE /api/tasks/[id]` 只调 `cancelTaskRun`、漏 `cancelChatRun`（stop route 两个都调）——删运行中的 chat task 泄漏 agent。补上。
- **B3 finalize 不停运行中 agent**：`finalizeTask` 在 agent running 中（无 pending）时 `submitTaskTerminate` 返 false 只 log——abandon 后 agent 继续改代码、之后长挂到超时。改成 terminate 失败且有活 run → `cancelTaskRun` 硬停。
- 顺带：`appendEvent` 去 O(N²)——原来每条事件 `readMeta + writeMeta + hydrateTask(全量重读 events.jsonl)`、事件高频时是平方级写放大。改成轻量路径：追加事件行 + meta.updatedAt 节流写（>5s 才落盘）、不再 hydrate 返回 Task（调用方只用 event 本身）。

**B. harness 硬化（prompt 软约束 → 确定性约束）**：
- **shell 命令策略引擎**：`beforeShellExecution` hook（`scripts/shell-guard.sh` + `src/lib/server/shell-guard-rules.ts` 单一规则源）拦高危命令——`--fix` / `git push -f` / `git reset --hard` / dev server / 全局安装等、`_shared.md` 同款规则从「祈祷」升级「硬拦」。hooks.json 注入扩展为 stop + beforeShellExecution 两条（`stop-hook-inject.ts` 改名义保留、内容升级、已存在的旧 hooks.json 自动升级补缺）。
- **review 只读硬校验**：review action 启动时 `captureActionStartBaseline` 记录各仓 `worktreeFingerprint` 到 `action.startBaseline`、`checkReview` 重算比对——agent 在 review 期间改了任何仓即 check fail（原来纯 prompt 约束）。
- **plan / build artifact 小节 lint**：`checkPlan`（需求理解 / Task 拆分）/ `checkBuild`（全量校验 / 修改记录）加必需小节 regex 检查（抄 `checkReview` 现成做法）。
- **协议信号常量化**：新增 `src/lib/protocol-signals.ts`——`[NEXT_ACTION]` / `[ACTION_ACK ...]` / `[KEEPALIVE]` 等全部信号的单一常量源、`chat-mcp.ts` / `wait-ack route` / task-runner 全部引用它、防三处手写漂移。
- **多仓兄弟仓污染检测**：build action 启动时对 effective cwd 下「非本 task 的兄弟 git 仓」记 `git status` hash 基线、checkBuild 重算比对、变了在 details 记 warning 不拦（agent 越权改兄弟仓可见）。

**C. 流程演进**：
- **F1 每 action 新 agent 默认化**：原默认「单 SDK Run 跑全 task、forceNewAgent 是例外」反转为「**每 action 默认新 agent**、续用是例外」——context 膨胀是跑偏的物理根源、artifact 本来就是 action 间唯一通信媒介（review forceNewAgent 已验证可行）。连带 super prompt 不再全量注入 7 个 action playbook、只注入当前 action 的（体积 -60%+）；同 agent 续接收到 `[NEXT_ACTION]` 时由 server 在载荷里附带新 action 的完整 playbook。UI「换新 agent」勾选改为「续用当前 agent」（语义反转、默认不勾）。
- **F3 ship 未 review 提示**：ship-precheck 返回「最新 build 之后没有 review 记录」信号、推进 dialog 非阻断展示。

**D. 测试基建（0 → 1）**：
- 引入 vitest、`pnpm test`（37 用例、4 文件、tests/ 目录）。只测安全关键纯函数（不追覆盖率）：`shell-guard-rules` 拦截矩阵（每规则必拦 + 必放）、`validateSubmitMr` 越权矩阵 + remote URL 解析、`sanitizeCheckCommands` 清洗约束、`protocol-signals` ↔ `_super.md` 信号一致性 + 全部 prompt 模板占位符 ⊆ 渲染端供值表（防 placeholder 漏渲染 / 信号漂移）。历史上 checkShip 正则漏检 / review diff hash 死代码两个 bug 都是这类 5 行单测能当天抓住的。
- 一致性测试当场抓到真问题：`INTERNAL_ERROR` 在 grep 终态表里、`_super.md` 却从没教过 agent 这个头（review 发现的漂移）——prompt 补「重调一次 wait_for_user、连续 2 次才退 Run」。
- `validateSubmitMr` 从 task-runner 挪到独立 `src/lib/server/submit-mr-guard.ts`（task-runner 瘦身第一步、顺带抽 `parseProjectPathFromRemoteUrl` 纯函数）。
- `TaskMetaV06` 校验从手写 4 字段升级 zod schema（zod 已在依赖、chat-mcp 工具早在用）、含 actions[] 逐条 ActionRecord 校验、失败打前 5 条 issue 路径。

`pnpm typecheck` ✓ / `pnpm lint` ✓（0 warning）/ `pnpm test` 37/37 ✓。⚠️ 真机实测待用户验（重点：F1 默认新 agent 的推进体验、shell-guard 误伤率、review 指纹校验）。

---

### V0.6.26：CheckRun 自动检测常见检查命令（默认免配置、2026-06-09）

V0.6.25 CheckRun 上线后 check 命令全靠用户 per-repo 手填、没填的仓 build 后记 not_configured（如 crm-web 明明有 lint/tsc 却显示「未配置」）、手填心智负担高、不符合 harness「降低流程负担」。本版改成**自动检测为主、手动配置为 override**：

- **新增 `src/lib/server/repo-check-detect.ts`**：`detectRepoCheckCommands(repoPath)` 按 repo 文件结构识别常见检查命令、**只读不执行**、任何异常兜底返 `[]`（绝不挡建 task）。第一版保守覆盖：
  - **Node/前端**：读 `package.json.scripts`，`scripts.lint` → `<pm> run lint`、`scripts.typecheck`(优先)/`scripts.tsc` → `<pm> run <script>`、均 required=true + 120s。包管理器按 lockfile 判（pnpm-lock/yarn.lock/bun.lock(b)/package-lock、无则 npm）。**故意不输出 test/build**（test 慢 / 依赖 DB·Redis / CheckRun 期间卡用户；build 太重）——保留识别能力 + placeholder（`no test specified`/`exit 1`）过滤逻辑写在注释里、后续放开。
  - **Maven**：有 `pom.xml` → `mvn -DskipTests compile`（required=true + 10min；后端单测常依赖 DB/profile、默认跑 compile 最稳；kind 复用 typecheck、不为文案扩 enum）。
  - **Gradle**：有 `build.gradle(.kts)`/`settings.gradle(.kts)` → `<wrapper|gradle> compileTestJava`（**required=false** + 10min；reviewer 拍板——compileTestJava 在 Android[无此 task→报错]/纯 Kotlin[不编译 .kt→假绿] 不通用、不当自动 required gate、不自动挡 ship、用户可手动覆盖；选它而非 compileJava[多模块漏检]/`build -x test`[重型打包]——gradle 自动传播全子模块、覆盖完整且轻；优先 `./gradlew`、没有才退系统 `gradle`）。
- **合并优先级 `manual override > auto detect`**（`task-fs.createTask`）：抽 `sanitizeCheckCommands(cmds, source)` helper 让手动 + 自动两条来源走**同一道约束**；建 task 遍历 `repoPaths`——input 显式给了该仓命令数组 → 用手动(source=manual)、否则 `await detectRepoCheckCommands`(source=auto)。
- **数据语义**：`CheckCommand` 加 `source?: "manual" | "auto"`（不影响执行、审计 + 未来 UI 徽章、由 sanitize 统一打标不信 client）。
- **边界（第一版保守）**：只影响**新 task**（老 task 快照不动、后续可加「重新识别」按钮）；只看 **repo root**（不做 monorepo workspace 粒度）；**「空数组 = 禁用检测」暂不从 UI 暴露**——现状 settings→dialog→route→createTask 四环节都 `length>0` 过滤、空数组跟未配无法区分、语义就是「有手动用手动、没手动则检测」（createTask 层 `Array.isArray(manual)` 已为将来 route 放开空数组留好路）。
- **UI**：设置页 repo-card 文案改「检查命令（留空自动识别、可手填覆盖）」；不做「自动识别结果预览」复杂 UI（数据先落、build 后 `CheckRunSummaryCard` 已能看实际跑了啥）。
- `pnpm typecheck` ✓ / `pnpm lint` ✓。detect 模块 9 用例 smoke test 全过（Node 三 pm / Maven / Gradle wrapper·无 wrapper / 空仓 / placeholder 不输出 / 幽灵路径不抛错）。⚠️ 真机建 task 实测待用户验。

---

### V0.6.25.1：CheckRun review 二轮加固（ship gate 严密化、2026-06-09）

第二个 review AI 审 CheckRun 后提的 5 条 gate 语义问题、全部成立全修（typecheck + lint 全绿）：

- **工作区指纹绑定**：原 ship gate 只看 `checkRun.status === passed`、证明不了「ship 时工作区还是 check 过的内容」（build 改动停在工作区、HEAD 不变）。每仓加 `worktreeFingerprint = sha256(headCommit + git diff HEAD + untracked 逐文件 hash-object)`、check 结束记录、`checkShipCheckGate`（改 async）ship 前重算比对、不一致即使 passed 也要 override。新增 `GET /api/tasks/[id]/ship-precheck` 让 client 拿 server gate 结论展示 override 区（client 算不了 git 指纹、不自己猜）、`/advance` 仍重算 gate（precheck 仅 UI 不授权）。
- **多仓 not_configured 不再误判 passed**：原「全仓 not_configured 才算 not_configured」会让「A 仓过 + B 仓没配（但被改）」整体算 passed、掩盖 B 没检查。改成识别每仓是否被本次 build 改过（dirty）：没配但 dirty → not_configured（拉低整体、ship 要 override）、没配且 clean → skipped（不影响）；run 级**任一** not_configured 即整体 not_configured。
- **mutated 无视 required**：工作区污染是独立安全语义、`required=false` 可表「失败不挡 ship」但不能「改了源码还绿灯」。聚合改 `mutated || requiredFailed → failed`。
- **checkCommands 硬上限**：命令被 server 自动执行、加防呆——每仓≤10 条 / name≤80 / cmd≤2000 / timeoutMs clamp[5s,30min]；`runCheckShell` output 累积 >512KB 截断打 `[output truncated]`。
- **修注释漂移**：`action-checks.ts` 顶部「build V0.6.3 撤掉」旧注释更新为 V0.6.25 CheckRun 复活。
- **契约收口**：删除 `CheckOverride.headCommit` 字段（server 已不信 client 传 headCommit），override 只绑 `buildActionId + checkRunId + reason`；工作区内容是否仍有效统一由 server 重算 `worktreeFingerprint` 判定。

**踩坑记**：本轮改大文件（task-runner.ts 2200+ 行）时 StrReplace 多次「幻影成功」（报 updated 但没落盘）、Read/Grep 偶发返回错乱内容。最终靠 `pnpm typecheck` 当唯一可信 oracle 逐项验证 + 小块改 + 改完即 Grep 复核才收敛。教训：大文件改动必须 typecheck 验证、别信工具的「成功」回执。

### V0.6.25：review 5 连修复 + Build CheckRun（确定性校验、2026-06-09）

本轮两件事：先修另一个 review AI 审出的 5 条问题、再落地讨论收敛的 **Build CheckRun**（build 后置确定性校验、补 V0.6.3 撤掉的 build check 空白）。

**A. review 5 连修复**（验证事实后修、2 条「跟设计冲突」不修）：
- **P0-1 action ack 不绑 pending**：`chat-mcp.submitActionAck` 校验 `actionId` 命中 pendingMap 当前条目且未 resolved；`acknowledgeAction` 强制 `action.status === "awaiting_ack"`——防 agent 拿旧 / 错 actionId ack 蒙混。
- **P0-2 submit_mr 全信 agent 入参**：`task-runner` 加 `validateSubmitMr`——`repo_path` / `actionId` / `target_branch` / `source_branch` / `project_path` 全部跟权威 task 数据 + git remote 派生值核对、不信 agent 自报。
- **P1-1 ship 漏未提交改动**：`action-ship.md` 把 `git add -A && commit` 提到 `git diff` 判断**之前**——否则未提交改动会被「diff 为空 → 跳过 push」误跳。
- **P1-2 review diff hash 死代码**：旧正则找「git rev-parse hash: <x>」字面、跟骨架「基底 commit：`<x>`」对不上、从不命中。改正则抠「基底 commit」真值跟 `git rev-parse HEAD` 比对、prompt 同步澄清（review 不动工作树、无 diff hash 字段）。
- **P1-3 agent 启动并发竞态**：`advanceTask` 包一层 per-task 串行锁 `runAdvanceExclusive`——同 task 并发推进请求排队执行、防两个 agent 抢起。
- **不修**：P0-3（build 确定性 check 缺失——本轮用 CheckRun 正式补）、P1-4（fs / 附件任意绝对路径——HANDOFF 明确「server 同机、绝对路径是 feature 不是 bug」）。

**B. Build CheckRun**（门槛 2 的 build 实现、设计见 HANDOFF「当前架构快照 · Build 后置 CheckRun」段）：
- **复用现有钩子不新建机制**：CheckRun 是 build 的 side effect、走现成 `runActionCheck` → `action.postCheck`（红绿条）+ 新增 `action.checkRun`（结构化明细）、**不**新增用户可见 action 步骤。
- **per-repo 配命令 + 快照链**：`RepoConfig.checkCommands`（设置页 repo-card 配）→ 建 task 时快照进 `Task.repoCheckCommands`（server 读不到 localStorage）→ runner 按快照跑。绕开 V0.6.3「写死 pnpm 搞死多栈」：没配命令的仓按 dirty/clean 分 `not_configured` / `skipped`、不把未改仓误报失败。
- **执行健壮性**：`sh -c` 跑（支持 `&&` / `cd` / 管道）· `detached` + 进程组 kill（超时连 `pnpm test` 起的子进程一起杀、防孤儿）· PATH 继承 runner + 补常见 bin · 每条命令**跑前后比 git tracked 状态**、命令偷改源码（如手滑 `--fix`）判 `mutatedWorktree = failed` · 完整日志落 `actions/.checks/<actionId>/<slug>.log`、摘要进 meta。
- **ship gate + per-ship override**：ship 读最新 completed build 的 `checkRun`、没过 / 没配 / 没跑时拦、要求用户在提测 dialog 勾「仍继续」+ 填原因（`CheckOverride` 绑 `buildActionId` + `checkRunId`、重 build 自动失效）；reason 进事件流 + ship action 审计字段（HITL 底线：永远能 override、但留痕）。
- **顺手修 pre-existing bug**：`tasks/route.ts` POST 漏接 V0.6.7 的 `repoTestBranches` / `repoDevBranches` / `repoBranchTemplates`（new-task-dialog 快照了但 route 没透传 → 提测目标分支一直回退默认 test）、一并补上。
- **展示**：build 产物面板正文上方挂 `CheckRunSummaryCard`（每仓 / 每命令红绿 + 失败日志末尾 + 完整日志路径）；设置页 repo-card 每仓加 `RepoCheckCommands` 编辑器（name / cmd / kind / 失败是否挡提测 / 超时）。
- **暂不做**（阶段二+）：全量 artifact graph schema · LLM 判定类 analyze gate · 自动 lens 选择 · 自动跑重型 test · task 级永久忽略 check。
- `pnpm typecheck` ✓ / `pnpm lint` ✓（0 warning）。⚠️ 真机实测待用户验。

### V0.6.24：分批 build 打磨——批次显示 bug 修复 + 进度条 chip 化 + 文案（2026-06-09）

V0.6.23 批次功能上线后的真机打磨（用户拿大需求边跑边修）：

- **批次不显示 bug（RCA 锁定）**：`getLatestPlanBatches` 原要求 plan `completed` 才认其批次。但 plan 重跑场景——act_1 拆了批次却因 serve 重启被标 `error`、act_2 接续 `completed` 却没重调 `set_plan_batches`——两个都被跳过、批次读不到（advance-dialog 选批没选项）。**读取侧**去掉 `completed` 限制（planBatches 是 agent 主动落库的有效数据、run 中断不影响）；**写入侧** `action-plan.md` 加 ⚠️「重跑 / 接续 plan 必须重调 set_plan_batches」（批次绑当前 action、不从上一版继承、系统兜底回退但别依赖）。
- **进度条 chip 化（UI）**：原 timeline 下常驻进度条用户嫌占高度 + 挡。改成详情页头部「上下文文档 / MCP」chip 行里的 chip + 点开 Dialog（对齐那两个的 chip+dialog 模式）——拆了批次=实色「批次进度 N/M」、没拆=灰色「未分批」chip 占位（点开也有引导）。`batch-progress.tsx` 重写。
- **选批默认值 + 全选**：advance-dialog 默认勾从「全部未完成」改「只勾下一个未完成」（remaining[0]、用户拍板）+ 加「全选 / 全不选」按钮。
- **A' plan 无批次提示条**：plan 产物顶部、该 plan 无 planBatches 时显示「本方案未分批 · 大需求可再聊聊让 AI 拆批次」（`artifact-panel.tsx`）——给「AI 漏调 set_plan_batches」一个可见信号 + 兜底入口。
- **测试策略文案**：`after`「事后测」（用户反馈费解）→「实现后测试」、`tdd`「TDD(先写测试)」→「先写测试(TDD)」对仗；全局 5 处统一 + `batch-plan-table.tsx` 脚注改走 `TEST_STRATEGY_LABEL` 单一源（修之前硬编码漂移）。
- **加固决策**：讨论过给 build 加「测试必须真跑且绿才算完成」硬 gate、结论**暂不加**（前端多 after/none 会误伤 / 跨框架检测复杂 / 跟 review 重叠 / 符合分阶段验证 ROI）——靠 prompt 引导 + review 把关。
- `pnpm typecheck` ✓ / `pnpm lint` ✓。

### V0.6.23：大需求「批次 + 分批 build」（已实装、2026-06-08）

**动机**：一个大飞书需求、`plan + 单次 build` 跑完不保险——上下文越跑越长、agent 改着改着就乱了、质量滑。

**对齐四大库调研**（详见 `docs/PRODUCT-COMPARISON.md`）：
- **Superpowers / GSD = 真分批 + 多 Agent**：每批换 fresh subagent + 每批自动复查（防上下文污染）。Superpowers 还强制 TDD + 两阶段 review；GSD 波次 gate + 目标倒推 verify。
- **Spec Kit / OpenSpec = 单 Agent 顺序跑清单**：靠「实现前把 plan/spec 拆够细 + 人审到位」保证质量、不靠多 Agent。
- **我们的位置**：无 subagent 原语（`@cursor/sdk` 不支持）、用 **「新启 Agent」**（`forceNewAgent`、换全新上下文 + 读前序 artifact）当等价物。**清单结构化我们已做了一大半**（plan §5 task 已带 精确文件路径 + 依赖 + 验收点 + 关键参考、约等于 Spec Kit）。

**方案**：全程**一个 task**（不拆多任务、满足用户硬要求）、plan 多产出「批次」层、build 可选「全做 / 挑批」、每批可新启 Agent、review 两层。

**数据模型**（`types.ts`、最小化、**进度纯推导不存计数器**）：
- `TestStrategy = "tdd" | "after" | "none"`——自适应 TDD：逻辑批 TDD / UI 批实现后测试 / 纯样式免测（**不强制**、对齐 Spec Kit「TDD 可选」、契合我们前端为主的现实）
- `PlanBatch { id; title; testStrategy; taskRefs: string[] }`——批次 = 可独立交付功能块、下挂 plan §5 的 task
- `ActionRecord.planBatches?: PlanBatch[]`——plan action 落；plan agent 写完 artifact 调 **MCP `set_plan_batches`** 上报（跟 `submit_mr` / `set_feishu_testers` 同套路、**不靠解析 markdown**）
- `ActionRecord.requestedBatchIds?: string[]`——推进 build 时**用户在 dialog 勾的批次、后端 advance 时直接存**（不靠 agent 上报、省掉第 2 个 MCP 工具）
- **进度 = 派生**：已做批 = ∪(completed build 的 `requestedBatchIds`)、总批 = 最新 plan 的 `planBatches`——不存「已完成 N 批」、避免漂移

**四块改动**：
1. **plan**（`action-plan.md`）：§5 task 拆分上加一层「批次」分组、每批标 `testStrategy` + 一句话目标 + independent test；写完调 `set_plan_batches` 上报
2. **build**（`action-build.md`）：开头从 `[NEXT_ACTION]` 指令读「本次做哪批」（用户 dialog 选的）；只做选中批次的 task；**TDD 批先写测试看失败再实现**；build artifact 记「本次完成批次 X」（给人看）
3. **review**（`action-review.md`）：两层——**增量**（只审本批 build 的 diff）/ **集成**（所有 planBatches 都 built 后、审批次间是否打架、借 GSD「目标倒推」）；判用哪层 = 看 `requestedBatchIds` 并集是否已覆盖全部 `planBatches`
4. **UI**（`advance-dialog.tsx` + `batch-progress.tsx`）：推进 build 时若最新 plan 有 `planBatches`、用 ChoiceButton 卡片列批次让用户勾（**默认勾未完成批次**、已做的带角标）+ 显示「X/Y 批」进度；详情页 timeline 下常驻 `BatchProgress` 进度条（M/N + 每批 chip、纯派生、没批次不渲染）

**关键决策**：批次结构走 MCP 上报（不解析 markdown）· 进度纯派生不存状态 · TDD 自适应不强制 · 批次不是独立 task（全程一个 task）· review 增量 / 集成由后端派生进度注入 `[REVIEW_SCOPE]`（agent 不自己猜）。

**数据流闭环**（实装）：plan agent 调 MCP `set_plan_batches`（chat-mcp 第 5 工具）→ runner `taskActionHandler` patchAction 落 `planBatches`；build 推进时 advance-dialog 勾批 → `/advance` 透传 `requestedBatchIds` → 落 build action → runner `buildBatchDirective` 拼 `[BUILD_BATCHES]`；review 推进时 `buildReviewScopeDirective` 注入 `[REVIEW_SCOPE]`；进度全程走 `task-display.computeBatchProgress` 派生（前后端共用）。

`pnpm typecheck` ✓ / `pnpm lint` ✓（0 warning）。⚠️ 真机大需求实测待用户验。

### V0.6.22：无限重连实测修复（errexit 坑）+ chat 回答截断兜底（2026-06-08）

**背景**：V0.6.21 上线后真机测「离开 >30 分钟」——shell 在 30 分钟时退出码 28 断开、while **没重连**。实测推翻 V0.6.21「本地验证 ✓」结论（本地 mock ≠ 真机）。

- **根因（实测锁定、非推测）**：terminal 显示单轮 KEEPALIVE 连续 30 个（30 分钟）零重连、`exit_code=28`（curl 超时码、**不是**强杀 137/143）、elapsed 正好 1800s。→ **SDK 跑 shell 默认带 `set -e` + `pipefail`**：首轮 `curl --max-time 1800` 超时（28）→ pipefail 让管道返回 28 → errexit 直接终止整个脚本 → while 永远进不了第二轮。**不是 SDK 有 30 分钟硬上限**（那会是 137）、idle-timeout 也没看错（KEEPALIVE 撑满 30 分钟没被空闲杀）。
- **修复（`chat-mcp.ts: buildShellWaitGuidance`）**：脚本开头加 `set +e +o pipefail`、curl 行加 `|| true`——curl 首轮超时不再终止脚本、while 真正进下一轮重连。+ AI 兜底：异常 exit 段从「直接报告退出」改「先再调一次本 shell 兜底、连 2 次才报告」。
- **⚠️ 待验证**：本次只证明 errexit 是 bug、**没测到「修了能跨 30 分钟」**（脚本第一轮就崩、没机会进第二轮）。退出码 28（非 137）强烈暗示能、但得改完再实测一轮 >30min 才算数。
- **附带：chat 回答截断兜底**：另一个 chat task 踩坑——AI 把「一句概述」误当完整答案、提前调 wait_for_user、完整接口说明没发出去（用户「发我」才补全）。两层防：① `buildShellWaitGuidance` 给 chat 场景加「跑 shell 前自检：完整答案发了吗？没发现在补、跑 shell 前仍可 emit」近提示（纠正「调了 wait 本轮发不出」的错误认知）；② `chat-runner.ts` 标准动作强化「emit 完整答案、不是一句概述就停」+ 反模式警告。
- `pnpm typecheck` ✓ / `pnpm lint` ✓。

### V0.6.21：wait-ack 长连接「无限重连」——离开多久都不断（2026-06-05）

**背景**：用户离开 >30 分钟（午饭 / 开会）、`curl --max-time 1800` 单轮到点断、agent 按引导 emit「连接断开请手动推进」退 run、回来发现 agent 死了得手动点「推进」。

- **方案**：wait_for_user/ask_user 引导给的「单条 curl」改「`while` 循环」——单轮 30 分钟到点 / 网络抖断 → 命令内自动**同 token 重连**下一轮、拿到终态行才退出。用户离开多久都不会断。
- **零记忆依赖**（关键）：重连写进 guide 每次返回的命令本身（最近的提示词）、不是教 agent「记得超时后重连」（放 system prompt 离得远会忘）——agent 只做它一直做的「拿 guide → 跑命令」、循环在 shell 内部。
- **代码基础本就支持**：`subscribeWaitAck` 不消费 token、route abort 不清 pendingMap entry → 同 token 能反复接上同一个 entry（只要没 ack / 没停 / 服务没重启）。
- **keepalive 可见性**：用 `tee` 实时透传 curl 输出到 stdout（agent 持续看到 KEEPALIVE）+ 存文件给 grep 判终态行——避免 `OUT=$(curl)` 全捕获让 agent 30 分钟看不到 stdout 触发「shell 卡了」bias。
- **退出**：`grep -qE` 命中终态行（NEXT_ACTION/ACTION_ACK/USER_REPLY/.../INVALID_TOKEN）才 break；只有 [STALE]/[INVALID_TOKEN]（dev 热重载 / 服务重启丢 pendingMap）或命令异常 exit 才退 run。
- **为什么不被 SDK 杀**（关键验证）：SDK shell 工具是 **idle-timeout（空闲/无输出超时）、不是总时长超时**（bundle 里 shell exec 类带 `idleTimeoutSeconds` 字段 + 现网单 curl 靠 60s KEEPALIVE 已能跑满 30 分钟为证）。while 每轮 curl 经 `tee` 持续透传 KEEPALIVE → 永不空闲 → 不被杀；最终 task 级 24h 硬超时（`TASK_HARD_TIMEOUT_MS`）兜底、即「无限」实际上限 24h。
- 改动：`chat-mcp.ts: buildShellWaitGuidance`（curl→while）+ 文件头注释「不做断线重试」改「断线自动重连」；`_super.md` / `chat-runner.ts` 异常段同步；`wait-ack/route.ts` 连接建立即发首个 KEEPALIVE（把 while 每轮切换的无输出间隙从 ~60s 降到秒级、idle-timeout 额外保险）。
- `pnpm typecheck` ✓ / `pnpm lint` ✓ / 本地循环逻辑验证 ✓（round1 KEEPALIVE 重连 → round2 ACTION_ACK 退出）。
- ⚠️ **V0.6.22 真机实测推翻**：本地 mock 验证 ≠ 真机。真机 30 分钟时 while **没重连**、退出码 28 断开——SDK 跑 shell 默认 `set -e`+`pipefail`、首轮 curl 超时（28）触发 errexit 直接终止整个脚本、while 从未进第二轮。上面「idle-timeout 不被杀」判断对（KEEPALIVE 撑满 30 分钟没被空闲杀）、但漏了 errexit 这道坎。修复见 V0.6.22。

### V0.6.20：build 切错分支加固——checkout verify + 写代码前自检铁律（2026-06-05）

**背景**：实战踩坑——某 task 的 build 因 race + dev 热重载（改 chat-mcp bump GLOBAL_KEY）打断、agent 异常路径下没收到「含 checkout 引导的 NEXT_ACTION」就开干、直接在 crm-web 当时停留的**别的需求 feature 分支**上改了代码（本 task 的分支根本没建）、污染了那个分支。events 全程零 checkout 痕迹。

- **两层加固**：
  1. **runner checkout shell 加 verify**（`task-runner.ts: planBranchesForBuild`）：idempotent checkout 后追加 `CURRENT=$(git rev-parse --abbrev-ref HEAD)` 比对目标分支名、不符 `exit 1` + 报错——防 checkout 静默失败 / 仍停旧分支。
  2. **`action-build.md` 加独立硬铁律**：动任何代码前必须 `git rev-parse` 确认当前在本 task feature 分支、不符立刻停 `ask_user`——**即使 checkout 引导没注入 / 没跑成功也要自检**（覆盖异常路径、这是「代码改到别人分支」的最后一道闸）。
- 根因属异常路径（race + 热重载）次生、非常规 build bug；但 agent「不在正确分支也不自我保护就开干」是真实隐患、值得这道确定性闸。
- 数据修复（手动）：被污染 task 的 act_2 build 删除（meta.json + 2-build.md）、用户丢 crm-web 脏改动后重跑。
- `pnpm typecheck` ✓ / `pnpm lint` ✓。

### V0.6.19：修 build 阶段「NEXT_ACTION 静默丢失」race（挂起队列）（2026-06-05）

**背景**：用户 approve plan 后很快推 build、build 阶段没执行就结束。根因：approve ack 刚 resolve 的 pendingMap entry 还在 60s grace window 里、advanceTask 调 `submitNextAction` 发 build 的 NEXT_ACTION 时命中这个**已 resolved 的旧 entry**、试图二次 resolve 失败但仍返 true → advanceTask 把 build 标 running、agent 却从没收到指令。

- **挂起队列**：`chat-mcp.ts` 加 `pendingNextActions: Map<taskId, ToolReturn>`、`GLOBAL_KEY` V8→V9（热重载清旧结构）。
- **submitNextAction 三态**：① fresh pending entry（存在且未 resolved）→ 直达；② resolved entry（grace window）→ 入队 `pendingNextActions`、等 agent 重入待命态兑现；③ 无 entry（agent 已死）→ 返 false、让 advanceTask 走 forceNewAgent 兜底（保留原自愈）。
- **registerPendingEntry 兑现**：agent 重入「等下一 action 指令」待命态（无 actionId）时、查 `pendingNextActions` 有就立刻 finalize 兑现。
- **防泄漏 + 防抖动**：`cancelPending` 清队列；`wait_for_user` 的 `safeNotifyAwaiting` 加 `!entry.resolved` 守卫——刚兑现 NEXT_ACTION 的别再覆写成 awaiting_user。
- `pnpm typecheck` ✓ / `pnpm lint` ✓。

### V0.6.18：角色加「自适应」+ Label 必填星号封装（2026-06-05）

**背景**：① 角色硬二选一（fe/be）、全栈仓 / 不确定时不好归类；② 角色虽必填但 UI 漏星号、必填逻辑跟星号 UI 脱节（用户指出角色 select 没星号）。

- **角色加 `adaptive`（自适应）**：`TaskRole = "fe" | "be" | "adaptive"`、label「自适应」。选它 = 不锁端、agent 按仓库技术栈（`package.json`=前端 / `pom.xml`=Java 后端 / `go.mod`=Go 后端）+ story 自己定位视角、判不准 `ask_user`。改 `types` + new/edit dialog `ROLE_OPTIONS` + `route.sanitizeRole` 白名单 + `_super.md`/`action-plan.md` 加 role=adaptive 分支引导。**不做默认选中**（保持三选一主动选）。
- **Label 必填星号封装**：`label.tsx` 加 `required` prop、必填字段末尾统一渲染红星号——「必填校验」和「星号 UI」单一来源、调用方只传 `required` 不再各自手写 `<span>*</span>`。清原不一致：角色漏星号→补、类型纯文本 `*`→红星号、标题/仓库/飞书各自手写 span→统一走 required；task 必填有星号、chat 选填无（`required={mode==="task"}`）。new + edit dialog 都规范。

`pnpm typecheck` ✓ / `pnpm lint` ✓。

### V0.6.17：放开 build 必须先 plan + build 读 review「决定链」（2026-06-05）

**背景**：用户问流程灵活性——① 小改 / 修 bug 想跳过 plan 直接 build（当前被硬拦）；② review 提的 bug、build 要**知道**但解不解决归用户、且用户已否决的别重复问。

- **Q3 放开 build gate**：`checkActionPrerequisites` + `inferDisabledReason` 去掉「build 必须先 completed plan」。`action-build.md` 加无 plan 分支：有 plan 按 plan 工单 / 无 plan 按用户指令圈范围（含糊先 ask_user）——准入 / 目标 / 输入文件 / 改动范围约束 / 执行步骤全分两路。
- **Q2 build 读 review + 决定链落 md**：build 步骤 1.2 read 最近 review、把未解决 🔴/🟡 用 `ask_user` 问用户「本次修哪些」（**知道 ≠ 必须解决、归用户**）。**不重复问已否决**：扫两个来源——review artifact 新增「### 用户裁决」段（review ack 时用户对 bug 表态落这）+ 历史 build artifact 留痕（build 弹窗选跳过落这）、已否决的不再问、形成「决定链落 md」（换 agent 也读得到）。
- **review 配套（放开 build 的冰山连带）**：`action-review.md` 准入 plan 改可选、§1 加「无 plan 时差值基准退化为累积意图 + git diff + 飞书、跳过 plan 侧对照」+ revise 加「用户对 bug 表态 → 落『### 用户裁决』段、bug 本体保留」。否则无 plan build 后 review 找不到 plan 会懵。
- **自查闭环（/pua 蓝军）**：放开后 runner branch checkout 不依赖 plan（`planBranchesForBuild` 只吃 task 字段）；`checkBuild` 本就不存在（V0.6.3 撤）；`checkReview` 必备段只验总评 + 飞书对照 + bug 复审（不验 plan 段、无 plan review 不误判）。
- 改动面：1 ts 函数 + 1 UI 函数 + 2 prompt（build / review）。`pnpm typecheck` ✓ / `pnpm lint` ✓。

### V0.6.16：创建 task 强校验飞书两个 MCP（按 url 域名认）（2026-06-05）

**背景**：飞书 MCP + 飞书项目 MCP 是「需求 → PR」全流程命脉（plan 拉 story / build 摸需求 / ship @ 测试人员全靠它）。以前漏配也能建 task、agent 跑起来才发现没工具、白跑一趟。用户要求建 task 必须先配齐。

- **只卡 task 模式**：chat（自由对话）不依赖飞书、放行。
- **按 url 域名认、不认 key 名**（用户拍板）：校验「启用的 server 有没有 url 命中 `mcp.feishu.cn`（飞书 MCP）/ `project.feishu.cn`（飞书项目）」——别人把 key 叫 `lark-mcp` / `my-feishu` 也认、只要连的是飞书。初版按 key 名精确匹配（`feishu-mcp` / `feishu-project-mcp`）、用户指出团队 key 命名不可控、换名即失效 → 改域名判定。
- **「缺失」两种都拦**：① mcp.json 没配；② 配了但本次创建在 MCP 区关了（进黑名单）。
- **交互**：缺失 → 创建按钮置灰 + 底部红字「创建任务需先启用 飞书 MCP、飞书项目 MCP」。`mcpLoading`（首拉中）先按「不缺」、避免没拉回来闪红。
- **实现**：`new-task-dialog` 加 `REQUIRED_FEISHU_MCP`（host→label）+ `missingFeishuMcp` memo（读 `useCursorMcp().servers`、`"url" in cfg` 守卫取 url、滤黑名单后匹域名）、`canSubmit` 接入。复用既有 `"url" in cfg` 访问模式（mcp-probe / mcp-oauth）。

`pnpm typecheck` ✓ / `pnpm lint` ✓。

### V0.6.15：自由对话（chat）加「停止」按钮（2026-06-05）

**背景**：chat 模式详情页 agent 回复中只有「AI 正在回」转圈、没法打断——长篇生成 / 跑偏时只能干等。正经 task 模式早有「停止」、chat 一直缺。

- **根因**：chat agent 注册在 chat-runner 自己的 `runningChats`、不在 task-runner 的 `runningTasks`（两套 runtime state 刻意不混）；而 `/stop` route 只调 `cancelTaskRun`（查 runningTasks）→ 压根停不到 chat。
- **后端**：chat-runner 加 `cancelChatRun(taskId)`（停 runningChats）；`/stop` route 改 `cancelTaskRun(id) || cancelChatRun(id)`（一个 task 只落其一、两个都试、命中即停）；停止 info 文案按 `task.mode` 分「对话」/「action」语境。
- **前端**：`ChatView` 顶部 running 时「AI 正在回」旁加「停止」按钮 → `stopTask` → 清 streaming + onTaskUpdate。chat 打断是高频低风险（不改代码）、不弹二次确认、即点即停（区别于 task 模式 confirm）。
- **复用既有 cancel 收尾**：`run.cancel()` 让 stream 正常结束、`run.wait()` 返回 cancelled → 走 chat-runner cancelled 分支提前 return（不进 catch、不误报 error、跟实战验证过的 task-runner 同构）；该分支顺手去掉原「已被取消」info（和 /stop 的「用户停止了对话」重复）。

`pnpm typecheck` ✓ / `pnpm lint` ✓。

### V0.6.14：ship 提测「合并后删源分支」改可选（默认保留）（2026-06-05）

**背景**：ship 建 MR 写死 `remove_source_branch: true`、合并后源分支必删。用户痛点：合并后常要回看 / 续推该分支、删了得本地重新 push 一遍很麻烦——要求提测推进时能选、且默认保留（用户拍板）。

- **字段**：`Task.removeSourceBranchOnMerge`（缺省 / undefined = 保留、true = 删）。`gitlab-client.ts` 原写死的 `remove_source_branch:true` 改读 `CreateMRInput.removeSourceBranch`。
- **链路**：推进 dialog 选「提测」时冒出开关「合并后删除源分支」（默认按 task 上次选择、缺省不勾 = 保留）→ onSubmit 带 `removeSourceBranch` → `advance` route 起 agent 前 `setTaskRemoveSourceBranchOnMerge` 落 task 字段 → agent 调 `submit_mr` 时 handler 读 fresh task 传 createMR（不碰复杂的 advanceTask、也不单独 PATCH、走 advance 一条请求）。
- **`__conflict` 例外**：一次性解冲突分支由 handler `endsWith("__conflict")` 强制 `true`（必删、不留垃圾分支、不受用户开关影响）。
- **dialog 防抖**：开关初值用 `defaultRemoveSourceBranch` memo（依赖 primitive 字段、非整个 task）、避免 SSE 推 task 引用变时把表单打回默认（同既有 actionType 的处理）。
- **`findOpenMR` 入参精确化**：原图省事直接复用 `CreateMRInput`、加 required `removeSourceBranch` 后被波及 → 改 `Pick<CreateMRInput, config|projectPath|sourceBranch|targetBranch>`、`closeOpenMR` 去掉 title/description 占位。
- **附带 UI 文案精简**（用户「系统里很多文案太啰嗦」）：`forceNewAgent` 开关「强制起新 agent」→「新启 Agent」+ 删副标题；全局删一批自解释控件下的废话 help text（推进 / 新建 / 编辑弹窗的模型 / 角色 / 飞书 / 多仓说明、上下文输入规则——跟 placeholder 重复）；规则固化「控件标题能自解释就别加 help text」（`learned-conventions.mdc`）。

`pnpm typecheck` ✓ / `pnpm lint` ✓。

### V0.6.13：MCP 探测增量化 + 连通状态收敛两态 + 首探竞态修复 + 失败可看日志（2026-06-05）

**背景**：接 V0.6.11 的 MCP 连通可视——先把探测改增量（只探开启的、打开某个时单独探、对齐 Cursor 不浪费那 6s 超时），但留了 bug：进设置页开启的 MCP 不默认探测、一直不出状态。用户顺带提状态太杂（绿黄红灰四态）+ 失败看不到原因。

- **探测增量化**（前半、已落代码）：`useMcpHealth` 只探 `enabledServers`（关闭的不连）；`probeOne` 把某 server 关→开时单独探这一个、per-server `loadingServers` 哪行探哪行转圈；`GET /api/cursor-mcp/health?servers=a,b` 支持子集；`McpToggleList` 加 `onEnableProbe`。ref 存最新开启列表、effect 不依赖它（避免 toggle 触发全量重探）。
- **首探竞态修复**（本轮 bug）：根因——首探 effect 只在 mount 跑一次、但那一刻 `useCursorMcp` 异步还没回来、`enabledServers=[]`、探了空集合；之后 names 到位、ref 模式 + effect 不依赖列表 → 永不重探（设置页 100% 复现、详情页因 dialog 打开晚侥幸正常、本质同源）。修法：调用方保证 `active` 在「列表 ready 后」才置 true——设置页传 `!loading`、详情页传 `open && !mcpLoading`、复用现有 ref 模式不引入重复探测。
- **状态收敛两态**：`McpHealthStatus` 从 `ok/unauthorized/unreachable/local` 四态 → `ok/fail`（用户「不需要连不上、本地什么的」）。401/连不上/非 2xx 全归 `fail`；本地 stdio 没法 HTTP 探、乐观标 `ok`（由 SDK 启动时拉起、`filterHealthyMcp` 随 ok 一起保留）。失败原因不再靠 status 区分、全塞进 `detail`。
- **失败可看日志**：失败徽标渲染成可点 button → 弹 Dialog 展示 `detail`（连接错误原文 / HTTP 码 / URL）。复用现有 dialog、不引抽屉新依赖。两个 runner 的「跳过 MCP」info 提示也改成展示 `detail` 第一行（具体原因、不再只「失败」）。

`pnpm typecheck` ✓ / `pnpm lint` ✓。

### V0.6.12：artifact 产出不刷新事件驱动根治 + 终态任务恢复 + 角色必选 + chat 贴图修复（2026-06-04）

**背景**：用户实测连撞几个体验 bug——① artifact 产出后页面停在「没有产物」、要切 tab / 刷新才出（这是第 3 次修）；② 任务 abandon / merged 后右上角操作按钮全没、想回炉没入口；③ 新建任务角色默认「前端」、后端同学顺手提交错角色；④ chat 贴图不显示 + 回完一轮事件流不更新。

**① artifact 产出不刷新——事件驱动根治（第 3 次、前两次治标）**

- 现象：action 跑完、artifact 文件已落盘、前端面板仍停在「没有产物」。RCA：agent 可能写失败重写、文件落盘晚于它调 `wait_for_user`（signaling 完成）几秒、前端固定退避窗口刚好错过。
- 前两次治标：V0.6.8 SSE 被动断开自动重连；本轮先上「读到空退避重试 800ms×5」——都没根治、因为前端在「猜」文件啥时候落盘。
- 根治：`ActionRecord` 加 `artifactUpdatedAt`；`task-runner.handleSdkMessage` 检测到「写工具命中 `actions/<n>-<type>.md` 且 SDK tool done」→ patch 该字段 + 推 action 帧；`artifact-panel` effect 依赖 `artifactUpdatedAt` → 事件驱动重拉（不再靠退避猜落盘时刻）。退避升级成指数退避（800ms×1.7、单次封顶 5s、8 次）留作 SSE 极端断连兜底。

**② 终态任务一键恢复（reopen）+ 运行时收尾健壮性**

- reopen：`merged` / `abandoned` 任务一键回 `developing`（`reopen` API + task-store helper + 详情页「恢复」按钮）、修「终态任务无任何操作入口」。
- action 收尾一致性：force-new / finalize / cancel / error 统一走 `finalizeStaleActions`、修「提测卡 `awaiting_ack` 划不掉」。
- 事件流：`read` 不再误标「在写 artifact」（`WRITE_TOOL_NAMES` 白名单、只有写工具命中 `actions/` 才算产出）。
- SDK 错误详情：抽 `sdk-error.ts` 补全 code / cause（修 `ConnectError` 的 number code 丢失）、`chat-runner` 对齐。
- 全局兜底：`instrumentation` 注册 `unhandledRejection`、SDK 内部 reject 不再让 Web 进程退出。

**③ 新建任务角色改必选**：默认「前端」→ 初始置空 + task 模式角色纳入必填校验、强制主动选（防后端同学顺手提交错角色）。

**④ chat 体验**：chat 贴图不显示 + 回完一轮事件流不更新修复；推进任务弹窗指令框支持贴图（粘贴 / 拖拽 / 附图、复用 `useImageAttach`）。

`pnpm typecheck` ✓ / `pnpm lint` ✓。

---

### V0.6.11：MCP 容错（连不上不拖垮 run）+ 连通状态可视 + 飞书 @ mention 修复（2026-06-04）

**背景**：用户实测 chat agent「老是启动不起来」、报错只有 `SDK status=error message=(none)`、无从定位。RCA：起 agent 注入的远程 MCP 里飞书项目（`project.feishu.cn/mcp_server/v1`）走 OAuth、fe 这侧没授权（`data/mcp-oauth/` 空）→ enrich 注入不到 token → SDK 连它 401 → **整个 run error**、且 SDK 没透传错误。用户两条诉求：① MCP 异常别影响发问；② 能看到 MCP 启动状态、不能只有开关。

- **MCP 连通性探测**（`src/lib/server/mcp-probe.ts`、新）：`probeMcpHealth` 发 initialize 看 HTTP——2xx=ok / 401·403=unauthorized / 其它·连不上=unreachable；stdio 无 url=local（不探、交 SDK 起进程）。`probeMcpHealthAll` 并发。类型 `McpHealth` + `MCP_HEALTH_LABEL` 落 `types.ts`（前后端共享）。**探测前先 enrich 注入 OAuth token**、否则飞书项目永远 401。
- **容错（需求1）**：chat-runner / task-runner 起 agent 前 enrich → `filterHealthyMcp` 剔除 unauthorized/unreachable 的远程 MCP、agent 照常启动；被剔的写一条 info event「⚠️ 已跳过 N 个不可用的 MCP：xxx（未授权）…」、不再「莫名其妙报错」。复用 agent 不重探（MCP 已在跑）。
- **状态可视（需求2）**：`GET /api/cursor-mcp/health`（enrich 后探）+ `useMcpHealth` hook（enabled 控制、dialog 才探、省无谓请求）。`McpToggleList` 每行加状态点（绿正常/黄未授权/红连不上/灰本地 + hover 详情）；task MCP 面板 + 设置页 mcp-card 都接、带「重新检测」。
- **飞书 @ mention 修复**（接 V0.6.6 飞书通知链）：`action-ship.md` 之前要求 mention 块 id 加 `lark_user_id_` 前缀（照抄 add_comment schema 的坑爹举例）。对照实验确诊（同 story、只改前缀这一个变量）：**带前缀飞书返回 `no permission`（误导、看着像没权限、其实是 mention id 非法）、纯数字才成功**。4 处改纯数字 + 标注 schema 举例是坑（`notify_user_list` 本就纯数字、不动）。

`pnpm typecheck` ✓ / `pnpm lint` ✓。

---

### V0.6.10：review 阶段一对比基准改「累积意图」+ 已授权变更去双重确认（2026-06-03）

**背景**：用户洞察——「第二 / 三轮改 bug 的 build 其实也是合法『方案』、review 不该把所有 diff 都拿去跟初版 plan 对比」。实测 V0.6.9 的 review #17：两条标红的「实现偏差」（组合包名展示、主商品加粗）**其实都来自 build #13 / #15 的用户指令 / 产品反馈**——review 又把它们当偏差 `ask_user` 确认一遍 = **双重确认、是噪音**（用户在 build 轮已经拍过了）。

**机制**：review 阶段一的对比基准从「初版 plan」→「**累积意图** = 最新 plan + 各轮 build artifact 记录的用户指令 / 产品反馈 / ack 决策」。判定规则：

- diff 改动能**追溯到某轮 build 记录的用户指令 / 产品反馈** → **已授权变更**（列进新「## 已授权变更」段供用户知晓、**不重复 ask_user**）。
- diff 改动**无据可依**（plan 没写、任何 build artifact 也没记用户说过）→ **真·实现偏差 / 真·范围扩张** → 标红、走 §6 ask_user。

**关键**：不是「review 不对比 plan」、是「换对比基准」——仍然抓「build 偷偷跑偏、plan 和用户都没说」的未声明漂移（review 阶段一核心价值），只去掉「对已授权改动的双重确认」噪音。对齐 OpenSpec 的 living-spec 理念、但我们的 spec 自动累积、不用人维护。

**落地**（纯 prompt、无代码）：`prompts/action-review.md`——step 1 读取强调拉「各轮 build 记录的用户指令」拼累积意图；step 3 总纲 + 3.1 扩张 / 3.2 实现偏差 加「可追溯分流」；artifact 骨架加「## 已授权变更」段（放 plan 拍板口径复核 后）；总评「建议结论」+ §6 ask_user 触发条件改为「只真偏差 / 未完成 / 飞书未覆盖才触发」。

---

### V0.6.9：review 改 fresh peer 两阶段复审 + per-action 复用/强起 agent 默认（2026-06-03）

**背景**：用户反馈 review「鸡肋」——找不到 bug、只会做「plan vs diff 差值」。根因：当年 review prompt 明确写「不做 AI 自审代码对错」（怕「写代码的 agent 自己审自己」= Cognition 警告的共识盲点 anti-pattern）。调研 Spec Kit / OpenSpec / Superpowers / GStack 后定方向：借 Superpowers 的 **fresh subagent 复审**——复审交给一个没写过这代码的全新 agent、绕开盲点。

**① per-action「复用 / 强起 agent」默认表（机制层、泛化）**

- 因为每步都落 artifact（md）、「聊天记忆」不重要 → 每个 action 可按作用独立决定「复用上一个 agent」还是「强起 fresh agent」。
- `types.ts: ACTION_FRESH_AGENT_DEFAULT`（单一来源）：**review = true（fresh）**、其余（plan/build/ship/test/learn）= false（复用）。
- `task-runner.ts advanceTask`：`effective = forceNewAgent || ACTION_FRESH_AGENT_DEFAULT[type]`——UI「换新 agent」开关是附加覆盖（永远能手动强起）、这表只管「不手动时」的默认。复用现有 forceNewAgent 路由（cancel 旧 agent + 等停 + 兜底强清 + fork 不清孤儿）、零新机制、UI/API 不动。
- 注：**单 SDK run 不再是硬约束**——用户拍板「默认复用一次 run、但 review 这种该换人的就强起 fresh」。

**② review = fresh peer 两阶段复审（价值层）**

- **解锁逻辑**：复审现在是 fresh agent（没参与 build、没写过这代码）→ 是「换人复审 peer review」、不是「作者自审」→ 共识盲点不适用 → **可以也应该判代码对错、找 bug**。当年只禁自审、不禁 peer review。
- **阶段一·差值**（保留）：plan vs diff + 飞书逐条对照（确定性、零误判、基本盘）。
- **阶段二·bug 复审**（新增 §3.5）：需求层 bug（漏实现 / 跑偏需求 / 边界没覆盖、对照飞书验收基准——这是通用 AI review 没有的弹药）+ 代码层 bug（空指针 / 边界 / 错误处理等）、分级 🔴 阻塞 / 🟡 建议、带 file:line。
- **诚实边界写死 prompt（防鸡肋 v2）**：高置信才报 🔴、拿不准归 🟡、找不到就如实写「未发现高置信 bug」、绝不编假阳性、运行时 bug 不强求（那是后续浏览器 QA 的活）、不自己修（只报告、用户拍板回 build）。
- **门禁**：MVP 软门禁——🔴 写进 artifact、用户 ack 时看到、HITL 兜底（不带病 ship）；显式 ship 硬门禁后续再说。

**落地**：
- `types.ts`：+`ACTION_FRESH_AGENT_DEFAULT` map；postCheck 注释补 review bug 段。
- `task-runner.ts`：advanceTask 算 `effectiveForceNewAgent`、三处路由用它。
- `prompts/action-review.md`：重写定位（fresh peer 双阶段）+ step 3 改两阶段总纲（3.1–3.4 阶段一 / 3.5 阶段二 bug 复审）+ 飞书对照降级为 3.4 + artifact 骨架加「## bug 复审」段 + 总评加 bug 结论 + 后置检查加 bug 段非空 + 顺手修历史遗留「§7 ask_user」误写（ask_user 实为 §6）。
- `action-checks.ts: checkReview`：加「## bug 复审」段非空检查（防 fresh agent 跳过阶段二）。

**待办（后续）**：真实浏览器 QA（前端运行时 bug、用户暂缓、价值最大、Cursor 结构上做不了）；显式 ship 硬门禁。

**hotfix（同会话实测发现）**：首条 fresh review 实测产出很好（找到 2 个真 🟡 bug、诚实边界守住），但 postCheck 误判红条「缺少 2 类差异段」。根因：旧 `checkReview` 用松散 grep 强求全文出现「未实现 / 额外」等词、只容忍缺 1；但 review 骨架明确「无内容的差异段整段省略」、一份干净 review（无范围偏离 / 无未完成 / 无超范围）天然不含这些词 → 误判（prompt 自相矛盾、V0.6.9 前就埋着、干净 review 才触发、误判红条直接打击用户信任）。修：`checkReview` 改成只验骨架里「无省略豁免」的两段（总评 + 跟飞书需求对照）+ bug 复审段；`action-review.md` 后置检查 §2 + 骨架引言改成跟骨架一致（条件段无内容可整段省略）。

`pnpm typecheck` ✓ / `pnpm lint` ✓。

---

### V0.6.8：ship 智能解冲突 + 孤儿进程清理 + SSE 自动重连（2026-06-03）

**① ship 提测冲突「AI 智能解决」（不松「feature 保持干净」铁律）**

- 背景：feature→测试分支 提测遇冲突、以前只能 `ask_user` 让用户手动解。需求：像 IDEA 那样让 AI 智能解。
- **铁律不松**：绝不把测试分支合进 feature（test 是整合分支、塞满别人没测完的功能、合进 feature 会污染、还可能把未测功能带上线）。
- 方案：遇冲突 `ask_user` 给两选项「AI 智能解 / 自己解」。选 AI 解 → §3.6：
  - 另建**一次性** `<feature>__conflict` 分支（基于 `origin/<测试分支>`）、`git merge <feature>` 把 feature 合进去（方向 feature→__conflict、**不是** test→feature）、AI 逐个解冲突标记、`git push -f` 这条 __conflict、`submit_mr` 用 __conflict 当 source。
  - feature 分支全程不 checkout / 不改 / 不 push、本体干净——**这是铁律唯一豁免口**（只在一次性 __conflict 分支上 merge + force push）。解完 `git checkout <feature>` 恢复 HEAD（防 re-ship 误把 __conflict 当 feature）。
- **双 MR 自动清理**：`submit_mr` 检测到 source 分支跟该仓上次不同（feature→__conflict）、新 MR 建好后**自动关掉**被取代的旧 `feature→测试分支` MR（`gitlab-client.ts: closeOpenMR` 复用 `findOpenMR` 拿 iid + `closeMR` PUT state_event=close）。测试人员只看到一个干净 MR。`remove_source_branch:true` 早就默认、__conflict 合并后自动删。
- 落地：`gitlab-client.ts` +`closeMR`(内部)/`closeOpenMR`(导出)；`task-runner.ts` submit_mr handler 先读 fresh task 拿该仓上次 source、新 MR 建好后 `closeOpenMR` 旧分支（失败只 warn、不阻塞）；`prompts/action-ship.md` §3.5 改两选项 + 新增 §3.6 智能解冲突流程 + 反例 + artifact 表 + 顶部铁律豁免说明；`chat-mcp.ts` submit_mr describe 同步（第二指令源一致）。

**② 停 task 清理 agent 孤儿子进程（重大 bug）**

- bug：task 已停止、代码仓库还在被疯狂改。根因：agent 经 `npm run lint` 起的 `ng lint --fix` 子进程、agent 停了它没死、reparent 到 init（PPID=1）继续改文件。
- 层2（cure）：`src/lib/server/kill-orphans.ts`——`reapTaskOrphans(repoPaths)` 扫进程、命中「Cursor agent shell 签名」**或**「孤儿(PPID=1) + build/脚本工具名 + cwd 在本 task 仓内」的、SIGKILL 整棵子树（立即 + 2.5s 后各扫一次、抓延迟 reparent）。接进 stop 路由（即时清）+ task `finally`（force-new-agent restart 不清、防误杀新 agent）。
- 层1（prevent）：`_shared.md` §9 + `action-build.md`——禁自动改写命令（`lint --fix` / `prettier --write`）、禁长驻命令（dev server / `--watch`）、跑 lint script 前先 read 看清内部。

**③ SSE 被动断开自动重连（artifact 产出不刷新）**

- bug：artifact 产出了、详情页面板不自动刷新、要手动刷新 / 切阶段。根因：`useTaskWatch` SSE 流被动断开（maxDuration 超时 / 网络）后不重连、漏后续 action/artifact 更新。
- 修：`use-task-watch.ts` 加自动重连循环——被动断开（非 `done` 信号）按指数退避重试、收到 `done` / `reconnectKey` 变（主动断开 / 切流）则不重连。

`pnpm typecheck` ✓ / `pnpm lint` ✓。

### V0.6.7：ship 提测 / dev 分支 per-repo 配置 + feature 分支命名模板化（2026-06-02）

**需求**：① 给「ship 提测分支」「dev 分支」做 per-repo 配置（之前 ship 写死提测到 `test`）；② feature 分支命名从写死算法（`feature/<username>/<storyId>-<title>`）改成用户可配模板、支持前后端不同规范（前端 `feature/{username}/{storyId}-{taskTitle}`、后端 `feature/{date:MM-dd}/{storyId}-{taskTitle}`）。

**模板引擎**（`src/lib/branch-template.ts`、client + server 共用、不依赖 node）：
- 占位符 4 个：`{username}` / `{storyId}`（从 feishuStoryUrl 抠 `detail/<digits>`）/ `{taskTitle}`（原算法的 title 改名）/ `{date:FORMAT}`（FORMAT 支持 yyyy/yy/MM/dd/HH/mm/ss）。`{storyTitle}` 用户明确先不加（server 端没有飞书调用通道）
- `renderBranchName(template, vars, now?)`：每个变量值各自 `sanitizeBranchSegment`（git 非法字符 + 路径分隔 `/` 都换 `-`、模板字面的 `/` 保留 → 层级由模板控制、变量值不撑层级）、渲染后清连续 `//` + 去首尾 `/`
- `resolveBranchTemplate(repoTpl, globalTpl)`：算「有效模板」= per-repo 覆盖 > 全局默认 > 内置默认 `DEFAULT_BRANCH_TEMPLATE`

**配置层级**（用户选方案 1）：全局默认 `settings.branchTemplate` + per-repo 覆盖 `settings.repos[].branchTemplate`。测试 / dev 分支是「仓库属性」per-repo（`settings.repos[].testBranch / devBranch`）、放设置页不放任务编辑弹窗。devBranch 暂无用途、只存配置。

**数据流**（同 `repoBaseBranches` 模式、因 settings 在 localStorage、server 读不到、必须建 task 时固化）：

```
settings.repos[].{testBranch,devBranch,branchTemplate} + settings.branchTemplate
  → 建 task：new-task-dialog 快照（resolveBranchTemplate 算有效模板）
  → task.{repoTestBranches,repoDevBranches,repoBranchTemplates}（meta 落盘）
  → build：planBranchesForBuild 用 repoBranchTemplates 渲染分支名
  → ship：agent 从 super prompt「仓库分支配置」段读测试分支（没配回退 test）
```

**落地**：
- `types.ts`：`RepoConfig` +`testBranch?`/`devBranch?`/`branchTemplate?`；`FeAiFlowSettings` +`branchTemplate?`（全局默认）；`Task` +`repoTestBranches?`/`repoDevBranches?`/`repoBranchTemplates?`；`NewTaskInput` Pick 加这三个
- `local-store.ts`：`DEFAULT_SETTINGS.branchTemplate = DEFAULT_BRANCH_TEMPLATE` + `getSettings` 兜底
- `user-profile-card.tsx`：加「默认分支命名模板」输入框 + 占位符说明 + `useMemo` 实时预览
- `repo-card.tsx`：每仓单行改三行网格、加 test/dev/模板覆盖输入框、通用 `setRepoField(path, field, value)` + `onRepoFieldBlur` 替代原 `setOnlineBranch`
- `new-task-dialog.tsx`：handleSubmit 快照三字段进 createTask
- `task-fs.ts`：meta 加 3 字段 + createTask 清洗（key 限定 repoPaths + trim）+ hydrateTask 映射
- `task-runner.ts`：`planBranchesForBuild` 去 username 硬检查、改 `renderBranchName`(per-repo 模板)；新增 `renderRepoBranchSection(task)` 注入 super prompt
- `prompts/_super.md`：任务基本信息段后加「仓库分支配置」段 + `{{repoBranchSection}}`
- `prompts/action-ship.md`：测试分支不再写死 `test`（6 处）、改「读 super prompt 仓库分支配置段、没配回退 test」
- `chat-mcp.ts`：`submit_mr` 的 `target_branch` describe 同步改（跟 ship prompt 一致、避免第二指令源冲突）
- **hot-fix（接手补跑 typecheck 发现）**：`use-settings.ts` 的 `dirty`（`Record<keyof FeAiFlowSettings, boolean>`）+ `isFieldEqual` 字符串分支补 `branchTemplate`（不补报 TS2741、上一会话工具崩溃没跑成 typecheck 漏的）

`pnpm typecheck` ✓ / `pnpm lint` ✓。

### V0.6.6：详情页编辑任务 + 字段热更（2026-06-02）

**需求**：建完任务后能在详情页改「建任务时填的软配置」——以前填错只能删了重建。后续追加：编辑后若不换新 agent、长生 agent 读不到新值的问题。

**可改字段**（`EditTaskDialog`、详情页标题旁「编辑」按钮、`runStatus === "running"` 时隐藏避免跟正在跑的不一致）：角色 / 标题 / 飞书链接 / per-repo 已有工作分支。

**刻意不可改**：`model`（SDK Run 启动时绑定的硬约束、改了只能换新 agent、要换走推进 dialog 的模型选择）；`mode`（task/chat 两套通路、切了等于换任务）；`repoPaths`（副作用大：变 agent cwd、已建分支/MR 对不上）——只读展示；MCP 开关 / 上下文 doc——详情页已有各自面板。

**字段热更（关键、解决「长生 agent 读不到编辑」）**：单 SDK Run 永生 → super prompt 启动时构造一次、reused agent 推进不重建、编辑的 title/role/feishuStoryUrl 会 stale。解法：
- runner 在 `runningTasks` record 存 agent 启动快照 `startSnapshot = {title, role, feishuStoryUrl}`（内存、不落盘）
- reused 推进时 `buildTaskUpdateHint(最新 task, 启动快照)` diff、**有变才**拼一段 `[TASK_UPDATED]` 注入 `[NEXT_ACTION]` directive（角色变会说「从 X 改为 Y、忽略开头旧角色」）、注入后推进快照避免下次重复告知
- 机制本质：磁盘 meta = 最新真值、内存快照 = agent 已知值、推进时一 diff、差异 = 要告诉 agent 的变更
- `repoFeatureBranches` 不走此机制——build 前 runner 本就读盘拿最新、已 fresh

**落地**：
- `src/components/tasks/edit-task-dialog.tsx`（新）：表单初始化只依赖 `[open]` + `task` ref 化——避免 dialog 开着时 task 因 SSE 更新（引用变）重跑 effect 把草稿重置（advance-dialog 同款教训）；后续移除 model 字段（连带清理 task-store / route / task-fs 的 model 编辑链路、不留死代码）
- `task-runner.ts`：`TaskFieldsSnapshot` + `captureTaskFieldsSnapshot` + `buildTaskUpdateHint`（纯函数 diff）；`RunningTaskRecord.startSnapshot`（启动拍 + reused 注入后推进）；`buildNextActionDirective` 加 `taskUpdateHint` 入参（放 directive 最前、让 agent 先校准再读指令）
- `prompts/_super.md`：任务基本信息段加「以 `[TASK_UPDATED]` 最新值为准」兜底 + `[NEXT_ACTION]` 处理步骤加识别 `[TASK_UPDATED]` 段（角色变立刻切视角）
- `task-fs.ts: updateTaskFields`（新）：`withTaskLock` 包 read-modify-write；改飞书链接时**同步「建任务自动生成的 url 上下文文档」**（否则 agent 读 contextDocs 仍是旧链接、两处漂移）；repoFeatureBranches 同 createTask 清洗（key 限定 repoPaths + trim）
- `api/tasks/[id]/route.ts` PATCH：编辑字段分支（title/role/feishuStoryUrl/repoFeatureBranches、可一次传多个、role 限 fe/be、title 非空校验）
- `task-store.ts: updateTaskFields`（新 client helper、走 `handleJson`、传 `null` 显式清空）
- `tasks/[id]/page.tsx`：接入「编辑」按钮 + `EditTaskDialog`

`pnpm typecheck` ✓ / `pnpm lint` ✓。

---

### V0.6.5：设置页编辑即保存 + 「常用 MCP」开关（建任务取快照）（2026-06-02）

**需求**：设置页给每个 MCP 加「常用」开关、建任务时取这份快照作默认黑名单——常用的默认带、不常用的默认关、建 task 弹窗里仍可临时增减。

**数据**：`FeAiFlowSettings.disabledMcpServers`（全局默认黑名单、跟 task 级 `task.disabledMcpServers` 同形）。`local-store` 的 `DEFAULT_SETTINGS` 补空数组、`getSettings` 读时兜 `Array.isArray`。`use-settings` 的 `isFieldEqual` 给它单独走「排序后逐项比」（数组无序）、`dirty` 纳入。

**建任务取快照**：`new-task-dialog` open 时 `setDisabledMcp(settings.disabledMcpServers ?? [])` 作默认。因为 settings 在 localStorage、server 读不到 → 必须建 task 时由 client 固化进 `task.disabledMcpServers`。

**改即存 → 全设置页（用户拍板「所有保存按钮都去掉、编辑即保存」）**：业界共识（macOS 系统设置 / VS Code / Notion 都改即存）。`use-settings` 加 `saveFieldValue(key, value)` 作**唯一落盘入口**、删 `saveField`：base 取 `getSettings()` 读「落盘最新」（**连续存不同字段不互相覆盖**）、state 只更新该字段（**不冲掉其它正在输入未 blur 的草稿**）、不弹 success toast（仅失败弹）。控件分两类落盘时机——**选择 / 开关 / 增删等离散操作**：`onChange` 直接 `saveFieldValue`；**文本框**（apiKey / username / gitHost / gitToken / repo 名 + 线上分支）：`onChange` 只改草稿（`update`）、`onBlur` 才落盘（避免每敲一字符就写 + 存进半成品）。6 张卡片全去 `SaveButton`、`save-button.tsx` 删。`dirty` / `hasUnsaved` / beforeunload 保留作「文本框输入中途未 blur 就关页」的兜底提醒。

`pnpm typecheck` ✓ / `pnpm lint` ✓。

**另（hot-fix：修同事试用反馈的两个 UI bug、2026-06-02）**：

1. **Select 受控/非受控切换 console 警告**（`A component is changing the uncontrolled value state of Select to be controlled`）——Base UI Select 以「`value` 是否 `undefined`」判定受控/非受控、`value={x || undefined}` 在初次渲染（空 → undefined、非受控）与有值后（string、受控）之间切换触发警告。修：空值统一传 `null`（Base UI 类型 `value?: Value | null | undefined` 明确支持 null 作受控空值、trigger 照常显示 placeholder）。扫全项目 5 个 `<Select>`、改其中 4 处（`model-picker` base + param select / `artifact-panel` diff 版本选择器 / `new-task-dialog` 换模型）；`new-task-dialog` 的 role select 因 `useState<TaskRole>("fe")` 恒有值、本就受控、不动。
2. **推进弹窗「打开后选中跳一下」**——`advance-dialog` 把「表单初始化」和「按需拉模型列表」塞进同一 `useEffect` 且依赖 `availableModels.length`、模型列表异步加载完成（length 0 → N）触发 effect 重跑、把用户已改的 action 选中打回默认（实测：选「提测」跳回「方案」）。修：拆成两个 effect——表单初始化只依赖 `[open, defaultActionType]`、拉模型单独一个 effect（只 fetch、不碰任何表单 state、即便重跑也无副作用）。

### V0.6.4：MCP OAuth（fe 自己跑标准 OAuth、让走 OAuth 的远程 MCP 在 fe 可用）（2026-06-01）

**背景**：飞书项目 MCP（`project.feishu.cn/mcp_server/v1`）走标准 OAuth——Cursor 里点浏览器授权、token 存 Cursor 内部、连接时注入。但 fe 读 `~/.cursor/mcp.json` 只拿到裸 url（OAuth token 不写文件）、SDK 起的 agent 是 headless 弹不了浏览器 → 连 server 直接 401、用不了。

**实锤**（curl 探测飞书项目）：教科书级 OAuth 2.1——401 带标准 `WWW-Authenticate`、Protected Resource Metadata（RFC 9728）+ Authorization Server Metadata（RFC 8414）齐全、DCR 动态注册（**接受 localhost 回调**）、PKCE S256、refresh_token。

**方案**：fe 自己跑标准 OAuth flow（复用 `@modelcontextprotocol/sdk` 自带 OAuth client：`auth()` 一站式做发现 / DCR / PKCE / 换 token / refresh）、token 落服务端文件、起 agent 前注入 `mcpServers[name].headers.Authorization`。一次授权、refresh_token 长期自动续——跟 Cursor 体验一致。**通用**：任何标准 OAuth 2.1 的 MCP 都能用、不止飞书项目。

**落地**：
- `src/lib/server/mcp-oauth.ts`：`FileOAuthClientProvider`（OAuthClientProvider 实现、状态全部落 `data/mcp-oauth/<server>.json`、靠 serverName 跨请求串）+ `startMcpOAuth` / `completeMcpOAuth`（CSRF state 校验）/ `enrichMcpServersWithOAuth`（注入、access 过期先 refresh、提前 60s 续）/ status / revoke。认证方式取舍：飞书 auth metadata 没声明 `token_endpoint_auth_methods_supported`、SDK 在 client 有 secret（DCR 颁发）时默认 `client_secret_basic`、实测 OK
- 4 个 API：`/api/mcp-oauth/{start,callback,status,revoke}`。callback 返回结果 HTML（成功自动关窗 + postMessage 通知 opener 刷新）
- 注入点：`chat-runner` / `task-runner` 的 `filterDisabledMcp` 外包一层 `enrichMcpServersWithOAuth`
- UI：`mcp-card` 加 OAuth 授权区（http/sse 类且没手配 Authorization header 的 server 显示「授权 / 已授权 / 重新授权 / 撤销」）+ `use-mcp-oauth` hook（点击同步开窗规避弹窗拦截、focus/postMessage 刷新状态）+ `task-store` 3 个 helper
- 端口：回调 `http://localhost:8876/api/mcp-oauth/callback`（dev/prod 都 8876、可 env `FE_AI_FLOW_BASE_URL` 覆盖、必须跟 DCR 注册一致）
- **实测**：发起链路（读配置→发现→DCR→PKCE→生成授权 URL）curl 验证通过（返回合法 authorizationUrl、client_id / S256 / redirect_uri / state / resource 全对）；换 token + 注入连通待用户飞书授权后验

`pnpm typecheck` ✓ / `pnpm lint` ✓。

**另（工程：依赖安装跨平台兜底、2026-06-02）**：`@cursor/sdk` 间接依赖 `sqlite3`、`install` 走 `prebuild-install` 默认拉 GitHub releases——国内 / Windows + 新 Node 常踩坑（下载超时 → 退回 node-gyp 源码编译 → 要装 VS C++ 工具链）。三处协同、新人 `pnpm install` 开箱即用：① `package.json` `overrides` 锁 `sqlite3@^6.0.1`（5.x 无 Node24 prebuild）+ `pnpm.onlyBuiltDependencies` 放行 build 脚本（pnpm10 默认拦截）+ `packageManager` 锁 pnpm 版本；② `.npmrc` `sqlite3_binary_host_mirror=…npmmirror…/sqlite3` 把预编译包指向淘宝（win/mac/linux 全平台 napi 包齐、免本机编译）。**坑**：prebuild-install 7.x 按 **package name** 读 env（`sqlite3_binary_host_mirror`）、不是老 node-pre-gyp 的 `node_sqlite3_` 前缀（网上教程多数过时）。实测 pnpm lifecycle 透传该 .npmrc key、URL 精准命中淘宝、win napi-v6 包完整可下（含 `build/Release/node_sqlite3.node`）。

**另（hot-fix：探测式判断哪些 MCP 真要 OAuth、2026-06-02）**：V0.6.4 初版用静态启发式判 OAuth 候选（凡有 `url` 且没手配 `Authorization` header 一律算「要授权」）、把 `figma-desktop`（本地 http）、`feishu-mcp`（url 自带 token）误判成要授权。改后端**探测**：`mcp-oauth.ts` 加 `evaluateMcpOAuthStatuses`——对每个**远程**（排除 localhost/127.0.0.1 本地地址 + 已手配 Authorization 的）server 发 MCP `initialize`、**只有真返 401（OAuth challenge）才算 `needsOAuth`**；探测非 401（公开 MCP / token 在 url）一律不进授权区。`McpOAuthStatus` 加 `needsOAuth`、`mcp-card` 去掉前端静态 `oauthCandidates`、直接用后端 `statuses`、`status` API 改调 `evaluateMcpOAuthStatuses`。

### V0.6.3：stop hook 兜底「保证 agent 交卷」+ 多技术栈兼容（2026-06-01、已落地）

**背景**：质疑链「怎么保证 agent 干完一个 action 一定调 `wait_for_user` 交卷」。这不是小事——fe 所有后置 deterministic check 都挂在 `wait_for_user → runActionCheck` 上、**agent 不交卷、整条检查链（L1-L4）全部落空**。所以「保证交卷」= 保证质量门禁一定被触发。

**探针结论**（`/tmp/fe-hook-probe`、SDK local agent + `settingSources:["project"]` 实测、auto + gemini 两模型都验过）：

- SDK 官方声明 + 实测都确认 **SDK 会执行 repo `.cursor/hooks.json` 的 hook**（SDK skill 文档原文「Both SDKs respect them」）
- **stop hook 的 follow-up loop 成立**（行为 B）：agent 想结束 Run → stop hook 触发（还没真结束）→ 脚本返 `{"followup_message":...}` → agent **同会话**被拉回、带 followup 继续干 → 再次 stop → 放行。loop 上限由 hooks.json `loop_limit` 控制、`loop_count` 由 SDK 维护（stdin 给）
- **成本模型**（实测「2 次 AI 调用」核算）：hook 触发本身是本地 bash、**0 配额**；只有 followup「拉回」逼 agent 多生成一轮 LLM 才 +1 次。所以**正常交卷 = 0 额外、忘交卷才 +1 次把它救回来**、远比「整个 action 失败重跑」省

**落地方案 A（动态注入业务仓库、用户拍板）**：

- hooks.json 必须在 agent cwd（= 业务仓库）的 `.cursor/` 才被加载（`["project"]` 只够 project 层、够不着全局）
- **没 `.cursor/hooks.json` 就建 fe 的、有就不注入**（尊重业务仓库已有的、那种情况 stop hook 不生效、回退「事后标 error」兜底）；建了**留存复用** + 加 `.git/info/exclude` 防误 commit
- **hook 脚本 fail-open + 向 fe 认领**：因为 hooks.json 留在 repo、将来用 Cursor IDE 打开该 repo 时 IDE agent 也会触发它——所以脚本只把 stdin 的 `conversation_id`（= agent_id）curl 给 fe（如 `POST /api/hooks/stop-check`）、**fe 没开 / 不认领这个 agent → 立即放行**、绝不误伤 IDE agent
- **判断「交卷没」**：fe 后端 `agent_id → task_id`（`runningTasks` 已有映射）→ 读 `data/tasks/<id>/meta.json` 最后一个 action 的 `status`（`running` = 没交卷 → 返 followup 拉回 / `awaiting_ack` / task 终态 = 放行）。判断逻辑留 TS、bash 只转发

**双保险**：stop hook（事前强制拉回）+ 现有「Run 结束发现 action 没 ack 标 error」（事后兜底）。

**多层防御 L1-L5 战略**（stop hook 是「触发保证层」、保证下面 L1-L4 一定被跑到）：

| 层 | 防什么 | 实现 | 状态 |
|---|---|---|---|
| L1 静态确定性检查 | 编译 / 风格 / 无改动 | typecheck + lint + git status（门槛 2） | ✅ 已有 |
| L2 测试门禁 | 逻辑错（跑挂测试） | test action 跑真实测试 + 技术栈适配 | 🚧 待 |
| L3 AI review | 偏离需求 | review action 拿 diff × plan 结构化差值 | ✅ 已有、可增强（独立 reviewer） |
| L4 实时 QA | 跑起来才暴露 | 起服务 / 浏览器交互验证 | 🚧 待 |
| L5 HITL ack | 人最终把关 | wait_for_user + 用户 ack | ✅ 已有、**stop hook 加固「保证交卷」** |

**实装落地**（2026-06-01 第二批、随「给 Java 同事用」的多技术栈兼容一起）：

- **stop hook 三件套**：`scripts/stop-hook.sh`（bash 转发 `conversation_id`）+ `src/lib/server/stop-hook-inject.ts`（`ensureStopHookInstalled`：业务仓 `.cursor/hooks.json` 缺则注入 + 加 `.git/info/exclude`）+ `src/app/api/hooks/stop-check/route.ts`（`agent_id→task_id`、末 action `running`=没交卷返 followup 拉回、否则放行）。task-runner `Agent.create` 前调注入。诊断日志已埋、首跑真任务时确认 `agent_id == conversation_id` 映射
- **去 checkBuild（多技术栈兼容）**：`action-checks.ts` 撤掉写死 `pnpm` 的 typecheck/lint/git 检查（对 Java/Go 误报失败）、build action 直接 `passed:true` 跳过；后续把 check build 独立成技术栈自适应模块再加。质量暂靠 agent 自检 + 用户人眼 + stop hook 保证交卷
- **role 加 `be`（后端）**：`TaskRole = "fe" | "be"`、`new-task-dialog` 角色下拉加后端；prompt 去前端化（`action-plan`/`build`/`review` 把写死「前端」改成 role 分支 + 技术栈自适应：JS/TS `package.json`、Java `pom.xml`/`build.gradle`、Go `go.mod`）
- **「线上分支」per-repo 配置（选填、放设置页）**：feature 拉取基线。**why**：feature 必须从「线上分支」拉、后端默认分支常是 `develop`（探 `origin/HEAD` 会误拿）、从 dev/test 拉会把未上线 commit 带进 feature 污染线上。**设计**：线上分支是仓库级固定属性 → 放设置页 `RepoCard` 每仓配一次（`RepoConfig.onlineBranch`）、建 task 选仓时 client 从 settings 快照进 `task.repoBaseBranches`（`Record<repoPath,branch>`、因 settings 在 localStorage、server 读不到、故建 task 时固化）。build 时 `planBranchesForBuild` 按 repoPath 查：配了 → `BASE=<配的>` + 校验远程存在（防 typo）、没配 → 回退探 `origin/HEAD`。多仓不同线上分支天然支持。链路：`types` + `task-fs` + `route` + `repo-card` + `new-task-dialog` + `task-runner`
- **「已有工作分支」per-repo 覆盖（选填、放建 task 弹窗）**：解决「中途接入」——用户（尤其后端）建 task 前已自己 `checkout` 了分支、做了一部分。**问题**：build 的 branchName 是固定算法名 `feature/<username>/<storyId>-<title>`、checkout 只看「这个算法名存不存在」、**不看当前在哪个分支** → 后端手动建的不同名分支会触发重建（基于线上基线另起一个 fe 命名分支）、他已 commit 的代码不在新分支。**设计**：选 B2 显式 > 隐式（b1「自动检测当前分支」在 SDK Run 独立跑 + 多仓下不可控、分支错了代价大）。「已有分支」是 task 级（每需求不同、非仓库级固定属性）→ 放建 task 弹窗 per-repo 现填、快照进 `task.repoFeatureBranches`（`Record<repoPath,branch>`、跟 `repoBaseBranches` 对称）。`planBranchesForBuild` 每仓实际名 = 指定 || 算法、落 `gitBranches[].name`、checkout 命中 → 复用（代码都在）；ship 提测的 MR 源分支也取 `gitBranches[].name` 故自动用对、**不用改 ship**。顺手修了 hint 用顶层 branchName 而非 per-repo name 的潜在 bug。链路：`types` + `task-fs` + `route` + `new-task-dialog` + `task-runner`
- **chat 僵尸态误判修复**：`chat-reply` route 原来「`running` 且无 pending」一律当僵尸标 error、会把「正在说话的活 agent」误杀（前端 SSE 滞后发消息的 race）。改用 `isChatRunning(taskId)` 区分：进程活着=正在说话、返 409 让用户等；进程已死才标 error（410 引导重发重启）
- **prompts 技术栈中立化（给后端用）**：`_shared.md`(§3 路径示例) / `action-build.md`(骨架) / `action-plan.md`(task 示例) 的 `.vue` / `pnpm` 示例加「示例为前端、Java/Go 等同理」说明（规则与语言无关）；角色提示已分 fe/be、build 命令已技术栈自适应

### V0.6.2：跟 Cursor 共用工具（全局配置 fe 读 + MCP 只读化）（2026-06-01）

`pnpm typecheck` ✓ / `pnpm lint` ✓。承接 V0.6.1 的 settingSources、补完「全局层」配置读取 + fe 端 MCP 改只读。ai-flow 不再自己维护 MCP、统一消费 Cursor 配置（单一源在 Cursor、fe 只读不写）。

⚠️ **纠正 V0.6.1 settingSources 子段的误读**：原写「`settingSources:["project"]` 加载目标仓库 **+ 全局** `.cursor/`」——**错**。`SettingSource` 是分层枚举（SDK `options.d.ts`：`"project" | "user" | "team" | "mdm" | "plugins" | "all"`）、`["project"]` **只加载 project 层（repo `.cursor/`）、够不着全局 `~/.cursor/`**（全局要含 `"user"`）。旧探针「skillCount 13 来自全局」是误读：本地 `~/.cursor/skills/` 实测仅 3 个、那 13 大概率是 fixture cwd 自身的项目层 skills。

**最终分工**：repo 层 `.cursor/`（rules/skills/mcp/hooks）→ settingSources["project"] 由 SDK 读；全局层 `~/.cursor/`（rules/skills/mcp）→ **fe 后端自己读注入**。不用 `"user"` 层的原因：它是粗开关、把全局 20-30 个 MCP 全塞进 context、没法 per-task 精简；fe 自己读可控、可按 `task.disabledMcpServers` per-task 过滤。

- **新 `src/lib/server/cursor-config.ts`**（全局配置读取单一源）：
  - `readGlobalCursorMcpServers()` 读 `~/.cursor/mcp.json` 的 `mcpServers`
  - `readGlobalCursorRulesForPrompt()` 读 `~/.cursor/rules/*.mdc`（`alwaysApply: true` 全文注入、其余只列 index 让 agent 按需 read）
  - `getGlobalCursorDirs()` 跨平台候选目录（mac/linux/win 都 `home/.cursor/`、win 额外加 `%APPDATA%/.cursor/` fallback）
  - `filterDisabledMcp(servers, disabled)` per-task 黑名单过滤
- **MCP 注入移到 server 端**：task-runner / chat-runner 的 `mergedMcp` = 全局 mcp（按 `task.disabledMcpServers` 过滤）+ chat-tool；**删 client→server 传 mcpServers 全链路**——`run-args.ts` 不再 parse/filter（只剩 apiKey+model）、`advance` / `chat-reply` route body 去 `mcpServers`、runner input 去 `userMcpServers`。
- **rules 注入 prompt**：`prompts/_super.md` 加 `{{rulesSection}}`（Skills 段前）、`buildSuperPrompt` / chat `buildInitialPrompt` 填全局 rules 段。
- **skills 修订**：`loadSkills()` 改为读平台自带 `skills/` + 全局 `~/.cursor/skills/`（同名平台优先去重）——修正 V0.6.1「只读平台自带」（那样全局 skills 会丢、因 `["project"]` 够不着 user 层）。
- **fe 端 MCP 只读化**：
  - 新 `GET /api/cursor-mcp` 原样返回 `~/.cursor/mcp.json`（**不脱敏**、用户拍板：本地单机工具、跟 Cursor 展示一致）+ `dirs`（读自哪）
  - 新 `src/hooks/use-cursor-mcp.ts`：fetch + window focus 自动刷新（同步用户在 Cursor 改的 mcp.json）
  - `settings/mcp-card.tsx` 从可编辑 CodeEditor 改只读展示（disabled、显示来源路径 + server 数）
  - `new-task-dialog` / `task-mcp-panel` 的 MCP 黑名单候选源从 localStorage 换成 `useCursorMcp` hook
  - **localStorage `mcpServersJson` 整套废弃**：删 `local-store.ts`（DEFAULT_MCP_JSON / readMcpJson / isPlainObject / 字段）、`types.ts`（FeAiFlowSettings.mcpServersJson）、`use-settings.ts`（比较 / dirty 逻辑）、`route-helpers.ts`（isValidMcpServers）
- **后续（用户提过、很后面）**：MCP 来源可配置化——用户自选「用 Cursor 的 / fe 独立的」。

### V0.6.1：ship action 上线（2026-05-28）

**整体**：从 V0.6.0 收尾的 stub 状态、ship 升级成可用的「build 完成 → 自动 push → 提 MR → 飞书评论」端到端流程。设计期 5 个未拍板项跟用户对齐后落地：(1) CLI 选 server-side GitLab REST API、不依赖 glab CLI / 不写新的 MCP server、PAT 通过 settings 配；(2) 多仓 task 每仓 1 条 MR、共用 branch 名、各仓单独 push 单独提；(3) 用户 ack ship 后不再二次 ask_user、直接 push + 提 MR；(4) 同 branch 累计 commit、同仓多次 ship 累加 version、不开新 MR；(5) 自动评论飞书 story（带 PR 链接 + @ 测试人员）、**不**自动改 story 状态。`pnpm typecheck` ✓ / `pnpm lint` ✓。

#### Schema 改造（types.ts）

- `Task.gitBranch?: GitBranchInfo` → `Task.gitBranches?: GitBranchInfo[]`（每仓 1 条同名 branch、base 各仓自探）
- `MRRecord` 加 `repoPath` / `title` / `mergedAt` / `lastCommitHash`、status 字面量 `open / closed / merged`（V0.6.1 ship 时写 `open`、merged / closed 状态待 V0.6.4+ polling）
- `ActionRecord.sideEffects` 改成 `{ mrs?: Array<{ repoPath, mrUrl, mrVersion, branch, commitHash }>; feishuCommentId?: string }`
- `Task.feishuTesterUserIds?: string[]`：飞书测试人员 open_id 列表、首次 ship 自动探测 / fallback ask_user、之后 ship 复用
- `FeAiFlowSettings` 加 `gitHost` / `gitToken`（明文 localStorage、跟 apiKey 同安全级别）

#### Server 改造

- 新增 `src/lib/server/gitlab-client.ts`：`createMR` / `getMR` / `addMRNote` 三个函数走 GitLab REST API（`PRIVATE-TOKEN` header）、内部用 `formatGitLabError` 把 4xx/5xx 拼回 Chinese 错误段、`parseGitLabRemoteUrl` 解析 `git@host:group/repo.git` / `https://host/group/repo.git` 两种 remote 格式
- `task-fs.ts`：`appendMR` 改为 `upsertMR(taskId, repoPath, ...)`、同 repoPath 已存在则 version + 1 且 createdAt 保留首次值、首次创建则 version = 1；`patchMR` 按 `repoPath` 定位（不再按 `version`）；`setFeishuTesterUserIds` 持久化测试人员
- `chat-mcp.ts`：注册两个新 MCP 工具 `submit_mr` / `set_feishu_testers`、它们不直接动 task-fs、而是走 task-runner 通过 `setChatTaskActionHandler` 注册的 `ChatTaskActionHandler` 闭包；这样 chat-mcp 保持「纯协议适配层」、不耦合 GitLab / business 逻辑
- `task-runner.ts`：`internalStartAgent` 启动前注册 `taskActionHandler`、闭包捕获 `gitHost / gitToken`、`submit_mr` 走 `gitlab-client.createMR` + `task-fs.upsertMR` + `task-fs.appendActionSideEffectMR`（原子写 sideEffects.mrs）；`set_feishu_testers` 走 `task-fs.setFeishuTesterUserIds`；agent 退出 / 任务结束在 `finally` 走 conditional unset 注销 handler / notifier
- `action-checks.ts` 加 `checkShip`：①`sideEffects.mrs[]` 每条 mrUrl 非空 ②`task.repoPaths` 里没出现在 `mrs[]` 的、必须在 artifact 内出现「跳过」/「无改动」说明 ③至少 1 个 MR 或全部 repos 显式跳过

#### Prompt 改造

- `prompts/action-ship.md` 从 stub 全量改写：多仓 loop 模板（cd → git diff 检查 → commit if 有改动 → git push → git rev-parse HEAD → parseGitLabRemoteUrl → `submit_mr` MCP）、A+C 飞书 @ 流程（agent 先调 `list_workitem_role_config` + `search_user_info` 探测测试人员、探不到 ask_user 让用户填、结果 `set_feishu_testers` 持久化）、飞书评论模板（PR 链接 + 可选 @ 行）、artifact 骨架
- `prompts/action-build.md`：删 `task.gitBranch.checkedOut` 引用、改成「runner 每次 inject 多仓 idempotent checkout 命令、直接执行不要跳过」

#### UI 改造

- 新增 `src/components/settings/git-card.tsx`：GitLab Host + PAT 两个输入、跟 user-profile-card 同形态、明文 localStorage 注解放在 token 下面
- `src/app/settings/page.tsx`：引入 GitCard、跟其他 card 并列
- `use-settings.ts`：`isFieldEqual` 加 gitHost / gitToken 分支、dirty 计算覆盖
- `advance-dialog.tsx`：解锁 ship 卡片（从 `STUB_ACTIONS` 挪到 `IMPLEMENTED_ACTIONS`）、`inferDisabledReason` 加 ship 分支（缺 gitHost / gitToken 拒绝）、`inferDefaultActionType` review 完默认推 ship、`buildPlaceholder` ship 分支提示「多仓累计 commit 直接提同分支」/「飞书 @ 测试用户首次 ask_user」、`gitConfig` snapshot from settings 给 UI-side 校验用
- `src/app/tasks/[id]/page.tsx`：`handleAdvance` 从 localStorage 取 gitHost / gitToken 塞到 `/api/tasks/[id]/advance` body；详情页 repoPaths 下面加 MR 链接列表（按 repoPath tail + version tag、点击新窗打开、hover 看 title / status）
- `src/components/tasks/task-card.tsx`：首页卡片也展示 `task.mrs[]` 列表（同形态）

#### 关键设计决策

1. **不引外部 CLI / 外部 MCP server**：直接 fetch GitLab REST、PAT 闭包在 server 端、agent 永远拿不到 token
2. **多仓共用 branch、各仓独立 MR**：用户工作流就是「需求改两仓、两仓各发各的 PR」
3. **同仓多次 ship 累计 commit / 同 MR version + 1**：不开新 MR、跟 GitHub PR rebase 习惯一致
4. **A+C 飞书 @ 测试人员**：agent 优先自动探（A）、探不到 ask_user fallback（C）、不抽 helper、纯走 MCP + prompt
5. **不自动改飞书 story 状态**：只 add_comment 带 PR 链接 + @ 测试、用户 vibe 后人工流转状态（避免「自动一改、卡 PR 被拒了反悔很麻烦」）

#### 没做的事

- MR 状态 polling（`mr.status` 当前只在 ship 时写一次 `opened`、merged / closed 状态待 V0.6.4+ webhook / 手动 refresh）
- learn action 拿 MR 反馈做事后清单（V0.6.3）
- test action 走自动化（V0.6.2）

#### review 修复 + 加固（2026-05-29、bug fix）

V0.6.1 交付后一轮 review、修了 5 个真 bug + 5 项加固、`pnpm typecheck` ✓ / `pnpm lint` ✓：

- **bug：force-new-agent race 误清 handler**——旧 SDK Run cancel 卡 >5s 时 `forceClearStaleRunnerState` 只清 runningTasks、新 agent 注册的 `taskActionHandler` / `awaitingNotifier` 会被旧 agent 迟到的 finally 无条件 `set(null)` 误清、submit_mr 拿不到 handler。chat-mcp 加 `unsetChatTaskActionHandlerIf(taskId, expected)` / `unsetChatAwaitingNotifierIf`（conditional unset、比对实例引用）、task-runner 把 inline handler / notifier 具名化、finally 改调 conditional unset
- **bug：submit_mr 工具 schema 的 `target_branch` describe 跟 prompt 冲突**——describe 写「探 origin/HEAD 拿 master」、prompt 写「写死 test」、改 describe 跟 prompt 对齐
- **bug：set_feishu_testers 不带 actionId**——info 事件挂不到 ship action、补 `action_id`（ChatTaskAction type / MCP schema / handler writeEvent / prompt 样例 4 处）
- **bug：action-ship.md git fetch 静默吞**——`git fetch origin test` 失败时 `git diff` 拿空被误判「无改动跳过」、改 fail-fast（fetch 失败 exit 1）
- **bug：checkShip skip 关键词单向扫**——只看「仓名后 200 字」、agent 把关键词写仓名前会漏检、改双向扫
- **加固**：sideEffects.mrs 拼装从 task-runner「getTask→filter→patchAction」三段非原子、下沉成 task-fs `appendActionSideEffectMR`（withTaskLock 原子）；`titleSafe` 补 git ref 非法字符（~ ^ @ / 连续点 / 首尾点）；action-ship.md 补「多仓各用独立 shell」+「飞书 @ 用 lark_user_id 不能直拼文本、走工具 mention 能力」；`feishuCommentId` 注释标注「预留 V0.6.4 polling、勿删」；ROADMAP「6+1 种 action」笔误改「6 种」

#### ship 冲突检测 + test→feature 铁律（2026-05-29、V0.6.1.1）

用户实测发现「提测遇 MR 冲突时 agent 不管、照发飞书评论」。补一条端到端冲突门禁、保守策略（AI 不自己解冲突、`ask_user` 交用户决定）、`pnpm typecheck` ✓ / `pnpm lint` ✓：

- **gitlab-client.ts 新增 `getMRMergeStatus`**：MR 建好后 poll GitLab `detailed_merge_status`（GitLab 异步算 mergeability、最多 5 次 / 1.5s 间隔）、返回 `hasConflicts / mergeable / undetermined`、老实例退回 `merge_status`（can_be_merged / cannot_be_merged）；冲突判定命中 `conflict` / `cannot_be_merged` / `has_conflicts=true` 任一
- **createMR 幂等化**（自查发现的死锁修复）：撞 409/422「已有同分支 open MR」时降级新增的 `findOpenMR`（list MR API 按 source+target+opened 查）复用现有 MR、不再当失败（409/422 都兜、GitLab 版本差异；查不到退回原始错误不掩盖真因）。否则「解冲突后重跑 ship」/「同仓多次 ship」必撞 → `getMRMergeStatus` 不执行 → fe 侧 `hasConflicts` 永远停在 true → 飞书评论永远发不出 → 死锁。chat-mcp submit_mr 说明同步加「再次 ship 幂等」段
- **schema**：`MRRecord` 加 `hasConflicts / mergeStatus`、`sideEffects.mrs[]` 加 `hasConflicts`；task-fs `upsertMR` / `appendActionSideEffectMR` 入参带上（每次 ship 重新检测、解完冲突再 ship 会翻回无冲突）
- **task-runner submit_mr handler**：createMR 后调 poll、有冲突走 **error 事件**（红、醒目）/ 无冲突走 info、返回 JSON 加 `has_conflicts / merge_status / merge_undetermined`
- **chat-mcp submit_mr 工具说明**：写清返回值 +「has_conflicts=true 铁律」（不 merge/rebase/force、不评论、走 ask_user）
- **prompt（action-ship.md）**：push 改 fail-fast（拒推不 force）；工作流加 🔒 铁律「绝不 merge/rebase/pull test 进 feature、绝不 force push、冲突是用户的活」；新增 §3.5 冲突门禁（任一仓冲突 → 跳过飞书评论 + `ask_user` 抛给用户、解完重跑 ship）；§4 飞书评论加前置门禁（所有仓无冲突才发）；artifact §3 表加「冲突」列、反例补 3 条
- **checkShip**：任一 MR `hasConflicts=true` → ship 判不干净（逼用户解完重跑）
- **设计点**：冲突 ≠ 失败（MR 照建、用户才能在 GitLab 上解）、只是不评论 + 不算完成；`undetermined`（GitLab 还在算）保守当无冲突放行、artifact §6 注明待人工复核

#### settingSources 双向绑定实装 + 死代码清理（2026-05-29）

`pnpm typecheck` ✓ / `pnpm lint` ✓ / `knip` 仅剩 shadcn 标准件。

- **settingSources 实装**：task-runner / chat-runner 两处 `Agent.create` 开 `settingSources:["project"]`——加载目标仓库 repo `.cursor/` 的 rules/skills/mcp/hooks（跟 Cursor IDE 一致）；inline mcpServers 仍叠加（同名 inline 优先、不同名共存、脚本探针实测、详见 ROADMAP）。配套 `skills-loader`：只读平台自带 `skills/`、不再扫 repo `.cursor/skills/`（交给 settingSources）、`loadSkills()` 改无参、去掉 `source` 维度。
  - ⚠️ **本条「+ 全局 `.cursor/`」「skills 只读平台自带」已被上方 V0.6.2 段纠正**：`["project"]` 只加载 project 层、够不着全局 `~/.cursor/`；全局 rules/skills/mcp 改由 fe 后端自己读注入（skills-loader 改为读平台自带 + 全局 `~/.cursor/skills/`）。详见 V0.6.2 段 / ROADMAP。
- **删 `lastAgentId` 全链路**：写而不读的死链（Task/Meta 字段 + 2 处 hydrate 映射 + `setTaskLastAgentId` + 2 处调用 + import）；复活一律 `Agent.create` 新建、不依赖此字段。
- **删 V0.6.4 预留**（用户拍板「不预留、用时再写」）：`gitlab-client` 的 `getMR` / `addMRNote` / `parseGitLabRemoteUrl`、`task-fs` 的 `patchMR`、`MRRecord.lastChecked`、`sideEffects.feishuCommentId`（⚠️ 上文 ship 上线段描述的这几个「预留 / 勿删」已删、勿再找）。
- **删 client 死封装 / 无引用 export**：task-store `advanceTask` / `appendEvent`、chat-runner `cancelChat`、task-runner `isTaskRunning` / `markTaskForFork`、local-store 4 个 getter。
- **删未用文件**：3 个一次性探针脚本（probe-mcp-*.mjs）+ 3 个未引用 shadcn 组件（progress / tabs / scroll-area）。
- **收窄 21 个**内部用的多余 export（去 `export` 不删实现）；**保留** `src/components/ui/*` unused export（shadcn 标准件完整 API 面）+ shadcn/eslint 依赖（活工具链、knip 盲区）。

### V0.6.0.1：自由对话模式剥离 + 后置检查体验整改 + 推进时换模型（2026-05-27 / 2026-05-28）

**整体**：用户实测 V0.6.0 发现十个体验断点、本子版本修：(1) action=chat 跟 task 容器混用导致 agent 行为漂（用户问「你好啊」、agent 当成 plan 流程闷头思考调工具）、(2) action 完成后事件流把 deterministic 后置检查的 details 一坨贴出来（用户原话「这更像是调试内容」）、(3) plan 后置检查 V0.5.6.5 黑名单 grep 把「示例 / 或」等业务高频词误报、用户拍板「方案太粗暴、不是有效约束、直接删」、(4) 中途加过 ActionTimeline 失败 chip 的 retry 快捷入口、实测语义混乱（点旧 error chip 反而打断当前 running、起一个全新 action）、用户拍板砍掉、(5) 强制起新 agent 时没法临时换模型、只能去 settings 改全局、本版加 ModelPicker、(6) 多次推 plan / build 后时间线所有 chip 同等显著、看不出哪个是「当前生效版本」、stale 版本视觉降权、(7) review 发现偏差后 edit plan 的 strikethrough 留痕方案 prompt 高摩擦（5 子点 + 位置铁则、agent 经常踩坑）、简化为「原描述不动 + 章节末尾追加 blockquote」唯一姿势、(8) advance dialog 卡片上的「推荐」微标签语义草率（has_bug→build / plan→build 这种「流程顺推」也叫推荐显得 AI 在 narrate）、删微标签 + 删「error→同 type」那条 retry 残留 + 函数重命名为 `inferDefaultActionType`、保留默认选中作为「减少首次点击」的 UX 工具、(9) review artifact 里写「`actions/5-plan.md` §1」点击被当业务仓库路径跳 Cursor、报「找不到文件」、修 `looksLikeArtifactRef` 让它能识别 `actions/N-type.md` 这种带前缀的形式、命中后走 task 内 tab 跳转、(10) review 表格备注「同上：244-248」省略文件名导致整列点不开、`_shared.md §3` prompt 加严禁用「同上 / ↑ / ditto」类简写、表格 row 同一文件多个引用强制合并到一行用顿号分隔。`pnpm typecheck` ✓ / `pnpm lint` ✓。

#### chat 从 action 体系剥离 → 独立 mode

V0.6.0 把 V0.5 的 chat-runner 砍了、chat 吸收为 `action=chat`、用户反馈「自由聊全是问题」（agent 不回 / 走任务式公文体 / 暴露协议细节）。本版本 revert 这个决定、回到 V0.5 心智、但用 V0.6 schema 字段：

- `Task.kind` → `Task.mode`（`"task" | "chat"`、入口在新建任务 dialog 顶部 tab）
- `ActionType` 删 `"chat"`、改回 6 种：`plan / build / review / ship / test / learn`
- 新增 `src/lib/server/chat-runner.ts`：独立 runner、独立极简 prompt（只装 `wait_for_user` + shell long-poll 引导、没有 [NEXT_ACTION] / [ACTION_ACK] / [TASK_DONE] 概念）、agent 启动后第一句直接回应用户、然后 `wait_for_user` 等下一条
- 新增 `src/components/tasks/chat-view.tsx`：单栏 UI（顶部 bar + event stream + 输入框）、内部自己订阅 `useTaskWatch`、task page 按 `task.mode === "chat"` 分支渲染
- 新增 `/api/tasks/[id]/chat-reply`：处理用户消息、`runStatus === awaiting_user` 时 `submitUserMessage` 续接、idle / error / completed 时 `runChatSession` 重启 Run、收到消息立刻写 `user_reply` 事件（避免「我的你好啊没在聊天上」的体验问题）
- 新建任务 dialog：顶部 ChoiceButton tab 切换 task / chat、chat 模式 title / repoPaths / feishuStoryUrl 全选填、空 title 自动补「未命名对话 MM-DD HH:mm」
- 删 `prompts/action-chat.md`、`_super.md` 移除 chat action 段 / 例外规则 / placeholder
- 首页删「快速聊」按钮、统一从「新建任务」入

agent 永远不在 chat 模式 prompt 里看到 [NEXT_ACTION] / [ACTION_ACK] 这些概念、自然不会公文体；`ask_user` 在 chat-runner prompt 显式禁用、agent 想确认就直接 `assistant_message` 问。

#### action 失败后 retry 入口：加过、用户实测后砍掉

V0.6.0.1 中段试过给 `ActionTimeline` 的失败 chip 挂 🔄 retry 按钮、点了打开 advance-dialog、预填 actionType + `forceNewAgent=true`。意图是让 agent 从「Run 挂了 / 错误状态」状态更顺地恢复。

用户实测后反馈语义混乱：

- ActionRecord 是不可变历史、`appendAction` 永远追加新 `n`、不会改老条目
- 所以点旧 `error` chip retry、实际效果 = 「打断当前正在跑的 action」+「起一个新 action（n+1）」、跟用户直觉「修复那条历史」差太远
- task.runStatus = error 时、顶部「推进」按钮本身就是亮的、用户走标准推进 + 勾「强制起新 agent」开关即可恢复、retry chip 是冗余入口
- 多条 error chip 都长得能点、用户在「当前还在跑」时手抖点旧 chip 会把跑得好好的 agent 撞死

最终砍掉：

- `ActionTimeline` 去掉 retry icon + `onRetryAction` prop
- `page.tsx` 去掉 `advancePrefill` state + retry 触发回调
- `AdvanceDialog` 去掉 `initialActionType` / `retryHint` props + 顶部红条提示
- 「强制起新 agent」开关在 advance-dialog 保留、这才是真正从错误恢复的官方路径

教训：**UI 上额外的「快捷入口」不一定省事**——如果背后语义跟入口看起来要做的事不一致、用户会被绕进去。retry icon 看着像「修复这条」、实际是「再起一条」、两层语义冲突、宁可砍。

#### 强制起新 agent 时支持换模型 + 抽 ModelPicker 共享组件

V0.6.0 推进只能用 `task.model` / `settings.defaultModel`、想给某个 task 在不同阶段配不同模型（plan 用 opus 想得清、build 切 sonnet 省 token）只能去 settings 改全局再回来、麻烦且会影响别的 task。

本子版本末段在 `AdvanceDialog` 顶部「强制起新 agent」开关下面加了一段 `ModelPicker`：

- 开关 off：保持原行为、续接 Run、走 `task.model`
- 开关 on：露出 ModelPicker、默认值 = `settings.defaultModel`、用户可以临时换 base + 调 `thinking` / `effort` 等 params
- 提交时把 selection 透传给 `handleAdvance`、`/api/tasks/[id]/advance` body 的 `model` 字段用这个、不改 `task.model`（一次性、不污染 task 级 / 设置页全局）
- 续接 Run 时 SDK 不支持中途换模型、所以 dialog 里这段在 off 时直接隐藏、避免误以为「不开关也能改」

配套抽出 `src/components/ui/model-picker.tsx` 作为 base + parameters 双层 select 的纯 UI（不带 Card / SaveButton 包裹）、`settings/model-card.tsx` 和 `advance-dialog.tsx` 都 wrap 一层用、保证设置页和推进 dialog 行为一致——切 base 自动填默认 params、`thinking` 这种 false/true 参数显示成「关 / 开」等。符合编码约定「典型 UI 组件即使当前只有 1 个 caller 也应该抽到 `src/components/ui/`」、虽然 new-task-dialog 目前只用了 base id 没用 params、本次没急着改它、未来若想让新建任务也调 params、直接换 ModelPicker 即可。

#### 后置检查 details 不再 publish 到事件流

V0.5 / V0.6.0 在 action 切 `awaiting_ack` 时、把 `runActionCheck` 的 `details` 整段拼成一条 `info` / `error` 事件写进事件流。这套对开发期调试有用、但用户视角下：

- plan 这种「策略层」检查容易误报、用户看到一坨「artifact 出现 2 处不确定字眼」会困惑
- 真出问题（typecheck 红、lint 红）的细节也不应该塞在事件流里、agent 自己在下次 revise 时会读 `action.postCheck` 字段去修

本子版本改为：

- `task-runner.ts` 不再把 `postCheck.details` 拼进事件 text、只写一句简版「Action 产出完成、等待用户 ack（artifact=...）」
- `kind` 永远 `info`（不因 postCheck 失败标 `error`、避免红色卡片）
- `action.postCheck` 字段照样落到 `meta.json`（数据完整、想 debug 直接看文件、或后续 UI 加「调试信息」折叠面板）
- console.log 加上 `details` 截断 200 字符的输出、本地开发能从 server log 看到

#### plan 黑名单 grep 彻底删（2026-05-28）

V0.5.6.5 加过一组 13 字眼黑名单（或 / 约 / 大约 / 大概 / 可能 / 应该是 / 待定 / TBD / 暂定 / 节选 / 示例 / 部分 / 后续补全）、artifact substring 命中即 ❌、配套 `_super.md` 强制自检让 agent 自己 grep 一遍。**意图**：防 agent 写 plan 时用含糊词糊弄、build 阶段按模糊 plan 写代码会飘。**问题**：substring 不看语境、对「示例」（表格列名）、「或」（业务规则明确 or）等高频业务词误伤率高、V0.6.0.1 实测 2 条命中全是误报。**用户拍板**「方案太干脆简单了、不是个有效的方案、直接删掉、后面再考虑长远的」。

本子版本删 4 处：

- `src/lib/server/action-checks.ts`：删 `PLAN_BLACKLIST_TOKENS` 常量 + `checkPlan` 第 2 步黑名单 grep 逻辑、plan postCheck 退化为「artifact 文件存在 + 内容长度 >= 100」最低门槛
- `prompts/action-plan.md`：「后置检查」段 1. 黑名单 grep 那条删、「⛔ 严禁带不确定表述写 artifact」段的「黑名单字眼」子条删（语义引导整段保留——「不确定 → ask_user 拍板」「节选 / 示例类偷懒」反例都还在）
- `prompts/_super.md`：「写完 artifact 强制自检」段从 4 步缩成 3 步（黑名单 grep 那步删、保留业务名词全称扫 / ack 留痕位置 / 路径完整性）
- `src/lib/types.ts`：`ActionRecord.postCheck` 注释 plan 行改成「artifact 文件存在 + 内容长度 >= 100」

后续替代方案（**未做、留给将来**）：语义层质量靠 ⛔ artifact 段硬约束 + 用户人眼把关 + revise 兜底。如果以后还想做 deterministic、考虑「语义 diff（plan 跟 contextDocs 信息差）」「agent 自检 ask-LLM」等更靠谱方向、别再凑字符串。

#### `actions/N-type.md` 路径识别 hot-fix（review artifact 引用别的 action）

用户实测发现 review artifact 里写 `actions/5-plan.md §1` / `actions/5-plan.md §2.2` 这种 plan 位置引用、点击后跳 Cursor IDE 报「找不到文件」。

根因：`src/lib/path-utils.ts:looksLikeArtifactRef` 的 regex 是 `^(\d+)-([a-z]+)\.md$`、只能识别**不带任何前缀**的 `5-plan.md`。review agent 按 prompt 强约束写「actions/N-type.md」相对路径形式（_super.md「Artifact 文件路径」段、所有 artifact 互引都这么写）、不命中 `looksLikeArtifactRef`、退化到 `looksLikePath` 命中（含 `/`、最后一段 `plan.md` 有扩展名）、被当业务仓库路径走 `cursor://file/<repoPath>/actions/5-plan.md`、Cursor 找不到自然报错。

修：regex 改成 `^(?:actions\/)?(\d+)-([a-z]+)\.md$`、加可选 `actions/` 前缀；长度上限同步从 50 提到 60（多 8 个字符的前缀）。命中后渲染 / 跳转链路不变（蓝色按钮 → onArtifactRefClick → 切到目标 action panel）。

**仅识别 `actions/N-type.md` 这种相对前缀**——`data/tasks/xxx/actions/5-plan.md` 这种 fs 绝对路径不命中、保留走 `looksLikePath` + cursor:// 跳转兜底（不知道是不是 agent 写错路径、不该 task 内跳）。

#### prompt 加严：表格里不准用「同上 / ditto / ↑」类简写

紧挨上面 hot-fix——review artifact「plan 拍板口径复核」表格 row 1 写了完整 `tch-service-center/src/views/.../DetailDrawer.vue:93-95`、row 2-N 全写「同上：90」「同上：244-248」省略文件名。表格列空间有限、agent 偷懒挤一行、但用户拿这些 path 是要点击跳转的——「同上」不是 inline code、前端的 `looksLikePath` 自然识别不出来、整列全失效。

`prompts/_shared.md §3` 加严：

- **规则段加第 6 条**：明确「严禁同上 / 同前 / ↑ / 上同 / ditto 类省略词」、给出 fallback（同一文件多个引用合并成一行用顿号分隔多个 `path:line`）
- **反例段加一条 V0.6.0.1 实测的真实截图原文**：`review 表格备注：「同上：90」/「同上：244-248」/「↑ 同前」 ← V0.6.0.1 实测、表格 row 用「同上」指代上一行的文件名、用户没法点击跳转`
- 原反例里 `← 同上` 这种 inline 标注同步改成「← 没目录前缀」、避免「反例里也写同上」的歧义

reviewer agent 跑 V0.6.0.1 之后的下一份 review 时观察是否还会偷懒——如果继续踩、再考虑 review prompt 单独加显式说明。

#### 删 advance dialog「推荐」微标签 + 清掉 retry 在推断逻辑里的残留

V0.6.0 advance dialog 卡片右上角挂了一个「推荐」微标签（`type === recommended && !reason && <span>推荐</span>`）、底层逻辑 `inferRecommended(task)`：

- repoStatus = has_bug → build
- repoStatus = merged → plan（V0.6.3 起改 learn）
- 无 action → plan
- 最近 completed action：plan → build / build → review / review → plan
- **last action 是 error → 同 type**（V0.6.0.1 中段加的 retry 兜底）

用户实测后嫌「推荐」二字过重——「这个推荐逻辑太草率了太简单了、没什么意义」。逻辑本身其实是「业务状态映射 + 流程顺推」、谈不上智能：

- has_bug → build 是「业务状态决定」、不是推荐
- plan → build 是「下一步常识」、不是推荐
- 标了「推荐」反而暗示「我跟你说要走这个」、自抬身价、误导用户「这条路有什么特别理由」

V0.6.0.1 末段拍板：

- **删 UI 微标签**：`<span>推荐</span>` 整段渲染逻辑去掉、卡片右上角空着
- **删 last error → 同 type 那条**：跟「砍 retry 入口」的精神冲突（错误后不该让 dialog 默认走「再来一次」、用户应该手动决策要不要换 type）、删掉之后 error 状态默认仍走流程顺推
- **重命名 `inferRecommended` → `inferDefaultActionType`**：消除「推荐」二字的语义、明确这是「dialog 打开时默认选哪个 chip」、纯 UX 工具
- **保留默认选中本身**：dialog 打开时仍有一个 chip 是 selected、按上面 5 条逻辑算、用户每次省一次点击；这跟「推荐」不是一回事、是「初始焦点」

`new-task-dialog.tsx` 顶部注释里「任务（推荐）」也顺手清成「任务」、跟「不站队」语义一致。`action-timeline.tsx` 注释里提到「智能推荐」也改成「按 task 状态选默认 chip」。

涉及文件：`src/components/tasks/advance-dialog.tsx`（删 UI span + 改函数名 + 改 useState 变量名 + 改注释 + useEffect 依赖跟着改）、`src/components/tasks/new-task-dialog.tsx`（注释字面）、`src/components/tasks/action-timeline.tsx`（注释字面）。

#### review 改 latest plan 留痕策略简化（strikethrough → 末尾 blockquote）

V0.5.12 起 review action 走 §6 ask_user 闭环时、用户答 b（接受偏差并更新 plan）→ review agent 用 `edit` 改最新 plan artifact、`prompts/action-review.md` §6.2 b 写了 5 个子点 + blockquote 位置铁则：

- 段落 / 单层 list item 改 → `~~strikethrough~~ 新描述（review ack 补录、原计划 X）`
- 表格 cell 改 → 直接改新值 + 表末加 blockquote
- 嵌套 list item 改 → 上层字符串用 strikethrough、子 list 整体变更用 blockquote
- 反例若干 + blockquote 位置铁则（不能插表格行间 / list 项间 / 要留空行）

实测踩坑率高：

- agent 把 strikethrough 塞表格 cell 里破坏列对齐 + markdown 不渲染
- blockquote 插表格行之间、表格断成两段
- 嵌套 list 改时上下层位置拿不准、prompt 5 个子点反而越看越乱

V0.6.0.1 用户拍板「我们走敏捷开发、后面发现问题再说」+ 视觉焦点心智（latest plan = 用户在关注的、review 改它合理）下、prompt 简化为**统一一种姿势**：

- **原描述绝对不动**（保持 stale 之前那一刻的字面原文不变）
- 在**被改章节末尾**追加 ⚠️ blockquote、格式固定 2 行：

  ```
  > ⚠️ review #N 补录：原「<原描述 ≤ 25 字>」、build 跳 plan 上、改为「<新描述 ≤ 25 字>」。
  >    原因：<build agent 原因 / N/A>。详见 actions/N-review.md §用户决策 → 偏差 X。
  ```

- 位置铁则简化为 3 条：紧贴下一级标题前、留一空行；绝不插表格行间 / list 项间 / 被改字段那一行后面；多条按时序往末尾叠加、不合并

骨架「§ 用户决策」段例子同步重写、**强制要求贴「改前 / 改后片段」**（包含被改章节原文 25 字摘录 + 完整 blockquote 原文）、用户在 review artifact 一个文件能看清楚 plan 改了什么、不用切 tab 对照 plan diff。

未做（敏捷迭代留观察）：

- 同一 latest plan 被 review 修订 N 次的阈值提醒
- ArtifactPanel 加「快看 latest plan」按钮（ArtifactPanel 已支持选 chip 切 artifact、加专用按钮过度设计）
- `_shared.md §8`「review 例外可 edit plan」那条保留不动、与 Z' 思路一致

#### Action timeline stale 视觉降权

V0.6.0 时间线上所有 action chip 同等显著、只有 `currentActionId` 加一圈 ring。多次推进同 type（plan #1 → plan #3 / build #2 → build #4）后、用户看不出哪个 chip 是「当前生效版本」、哪些是「已被新版本取代的历史快照」、artifact 切回历史版本只能凭 n 大小硬记。

`src/components/tasks/action-timeline.tsx` 加 `computeLatestByType` helper、按「同 type n 最大的算 latest、其他都 stale」算 isStale：

- **stale chip**：`opacity-50 + text-muted-foreground`、状态点本身也淡化（不再用 `bg-emerald-500` 这种饱和色撞眼）
- **latest chip**：正常颜色、有 `currentActionId` 加 ring 高亮
- **hover title**：stale chip 后缀「（已被 #N type 取代）」、用户能确认是被哪个新版本顶掉
- **可点性不变**：stale chip 仍可点选中、ArtifactPanel 切到历史版本读 artifact 不受影响

跟 status 解耦——error / cancelled chip 在 stale 时同样淡化、不再用 status 跟 stale 双重打架。视觉表达原则：「opacity 表达时间维度（旧版本被取代）、status 点颜色表达本次执行结果」。

注意没引入「latest 但 status === error」的特殊外圈、跟原有视觉一致：状态点的红色已经能把 error 顶到顶层注意力、不需要再叠 ring。

**hot-fix（V0.6.0.1 末段、用户反馈 ring 视觉读不出意图）**：`isCurrent && !isSelected` 那圈 ring 用户 hover 完才反应过来是「当前 action」、看着像 hover 残留态。chip 的 title 由「单一信息」改成「多状态拼装」、把 isCurrent / isStale 各自的语义都拼进圆括号——例如「#8 复核 · 等用户确认（当前 action、点可跳回、已被 #9 取代）」——hover 一眼看清楚多个修饰来源、不用猜。

#### 不做的事

- chat 模式 task 不写 `actions/` 目录（没有 artifact 概念）
- chat 模式 task 不能走「推进」dialog、`advance` route 防御性 reject `task.mode === "chat"`
- 不写 V0.6.0 → V0.6.0.1 migration（开发期 / 本机清 `data/tasks/*` 即可）

---

### V0.6.0：核心重构（2026-05-27）

**整体**：按 `docs/V0.6-REFACTOR.md` 落地核心模型重构。从 phase chain 切到 task 容器 + action 历史、动了 30+ 文件、删 4 个旧路由 + 4 个旧组件、新增 ActionTimeline 等组件。V0.5 兼容代码 / 数据彻底删（不写 migration、开发期清空 data/tasks/*）。`pnpm typecheck` ✓ / `pnpm lint` ✓。

#### Day 1：Schema + Runner 骨架

- `src/lib/types.ts` 大改:ActionType / ActionStatus / RepoStatus / RunStatus / ActionRecord / MRRecord / GitBranchInfo 加入；V0.5 LegacyPhaseId / LegacyTaskData / task.legacy 等类型彻底删
- `src/lib/server/task-fs.ts` 大改:appendAction / patchAction / setTaskRepoStatus / setTaskRunStatus / snapshotActionArtifact 等 V0.6 API；isValidMetaShape 取代 isLegacyMeta（不匹配的 meta.json 直接 skip、不再 hydrate 老 task）
- `src/lib/server/task-runner.ts` 新增:整合 plan-runner + chat-runner、统一 advanceTask / acknowledgeAction / finalizeTask
- `src/lib/server/chat-mcp.ts` 大改:phase_* → action_*、submitNextAction / submitTaskTerminate 新增

#### Day 2：Prompt 重组

- `prompts/_super.md` 大改:一次性注入 7 种 action prompt + action history + first NEXT_ACTION 指令
- `prompts/_shared.md` 中改:phase → action 字眼、跨 action 一致性约束
- `phase-1-plan.md` → `action-plan.md`、`phase-2-build.md` → `action-build.md`、`phase-3-review.md` → `action-review.md`、骨架沿用 V0.5.15 改完版本、加准入 / 后置 / anti-patterns 段
- `action-ship.md` / `action-test.md` / `action-learn.md` / `action-chat.md` 新建（前 3 个是 V0.6.1+ 设计草稿、stub）

#### Day 3：UI 改造

- 删 `chat-view.tsx` / `phase-progress.tsx` / `approve-phase-dialog.tsx`（V0.6 不需要）
- 删旧路由:`start-workflow` / `phase-ack` / `chat-reply` / `watch-chat` / `artifact-revisions` / `artifact-diff`
- 新增路由:`advance` / `action-ack` / `finalize` / `watch-task` / `action-revisions` / `action-diff`
- `task-card.tsx` 重写:双状态 badge + 最近 action 简略
- `new-task-dialog.tsx` 重写:删 mode、全字段选填
- `advance-dialog.tsx` 重写:选 action 类型 + 用户指令 + forceNewAgent
- `action-timeline.tsx` 新增:横向 chip + 状态点
- `artifact-panel.tsx` 重写:接收 ActionRecord + 异步加载 content
- `task page` 重写:删 chat-view 分支、单一布局
- V0.5 兼容代码彻底删（LegacyTaskView 没保留、hydrateTaskLegacy 删、各路由 task.legacy 守卫删）
- `revise-dialog.tsx` 适配:phaseLabel → actionLabel
- `event-stream` 系列适配:phase → actionId
- `settings/repo-card.tsx` 加 `mainBranch` 字段输入（注：V0.6.1 重新废弃、base branch 由 agent 自探）
- `settings/user-profile-card.tsx` 新增:`username` 字段

#### Day 4：6 个 Harness 门槛 P0+P1

- `src/lib/server/action-checks.ts` 新增:plan 黑名单 grep / build typecheck+lint+git status / review 4 类段 + hash 一致（plan 黑名单 V0.6.0.1 已删、详见上方）
- `task-runner.ts` 在切 awaiting_ack 前调 `runActionCheck`、写 `action.postCheck`
- `advance-dialog.tsx` 加 `inferDisabledReason` + `inferRecommended` + `buildPlaceholder`、推荐 / 灰掉 / 动态 placeholder 三件套

#### 关键设计决策（不要回头）

1. phase 顺序拆掉、action 任意触发
2. 单 task 多 MR、`Task.mrs` 列表追踪（V0.6.1 ship 上线时填）
3. chat 吸收为 `action=chat`、删 chat-runner（V0.6.0.1 又拉回 chat 模式 / 独立 runner）
4. 单 SDK Run 永生（同 V0.5）
5. V0.6.0 实装 plan/build/review/chat、ship/test/learn 是 V0.6.1+ stub
6. 老 V0.5 task 只读、不写 migration

#### 没做的事

- ship / test / learn action 实际跑通（V0.6.1+ 分版本上）
- 门槛 5 cross-action 一致性自检（V0.6.4+）
- MR 状态 polling（V0.6.4+）
- learn 自动 cleanup（V0.6.4+）

### V0.5.16-design：V0.6 重构设计纪要（2026-05-27、代码未动）

**整体**：跟用户深入对齐工作流（飞书需求 → 多个 MR → 测试反馈 → 改代码再提 → 最终合入）后、确认 V0.5 phase chain 模型存在系统性错配。决定重构为 task 容器 + action history 模型、设计文档落 `docs/V0.6-REFACTOR.md`。**本子版本只产文档、不动代码**——后续 V0.6.0 实际落地代码。

#### 产出

- **`docs/V0.6-REFACTOR.md`**（新文件、~900 行）：V0.6 完整设计文档、14 节 + 3 附录、包含：
  - 0-1 节：接力上下文 + 重构背景（用户工作流复述 + 4 个错配）
  - 2-3 节：V0.5 核心问题 + V0.6 新架构总览（task 容器 + action history + 单 SDK Run 永生）
  - 4 节：task schema 新旧对比 + 文件系统改造（actions/ 目录、N-<type>.md）
  - 5 节：6 + 1 种 action 详细规格（plan / build / review / ship / test / learn / chat）
  - 6 节：6 个 harness 门槛设计
  - 7 节：prompt 文件重组方案
  - 8 节：UI 改造点
  - 9 节：「再聊聊」/ revise / chat 在新架构下的语义
  - 10 节：单 SDK Run 永生策略 + wait_for_user 协议改动
  - 11 节：老 task 兼容（只读 / 归档、不写 migration）
  - 12 节：分版本路径
  - 13 节：未拍板项（7 个动手前必须澄清的）
  - 14 节：新 AI 接力 checklist
- **`docs/HANDOFF.md`** 顶部加「即将到来：V0.6 重构」段、关键文件索引加 V0.6-REFACTOR.md 行
- **`docs/ROADMAP.md`** 顶部「下一阶段」段重写、原 V0.5.16 learn-phase-only 描述替换为 V0.6 重构概览

#### 关键设计决策（不要回头）

1. **phase 顺序拆掉**：plan / build / review / ship / test / learn / chat 是 action 类型、不是顺序约束
2. **单 task 多 MR**：MR 提了 task 不结束、可继续推进、`Task.mrs` 列表追踪
3. **chat 吸收**：删 chat-runner.ts、chat = `action=chat`、统一架构
4. **单 SDK Run 永生**：跟 V0.5 一致、Run 不退（除非 task 标完成 / abandon）
5. **6 harness 门槛补回**：准入 + 后置 + prompt + placeholder + 推荐 default
6. **老 task 只读**：不写 migration、按 project-context.mdc「不写向后兼容」原则

#### 没做的事

实际代码改动**全部留给下一个 AI**——用户拍板「设计这么大量级、单 agent 长对话上下文必塞爆、新 agent 拿设计文档接力更稳」、跟 harness 思想「不依赖单 LLM 连贯性、用结构化文档约束」自洽。

### V0.5.15：chat-runner 对齐 + V0.5.6.2 plan 重构后遗症清理（2026-05-26）

**整体**：接力时一锅做的两类清理。一类是「plan 有、chat 还没」的对齐性 bug（console.log 兜底）；一类是 V0.5.6.2 plan 重构（砍 §3.1 文件清单 + 验收点直接挂 task）只动了 plan、build / review prompt 没跟上的后遗症。无新功能、纯清理 + 对齐。

#### 1. chat-runner `case "status"` 加 console.log 兜底（对齐 plan-runner V0.5.5 增强）

**背景**：SDK 1.0.13 `status=error` 时偶尔不发详细 message、`run.wait()` 拿到的 RunResult 也不带具体描述、chat 模式只能 throw 一个空错误、用户 / dev 看不到任何诊断信息。plan-runner 早就在 case `status` 顶部加了一行无条件 `console.log` 兜底——chat-runner 漏了。

**修法**：`src/lib/server/chat-runner.ts` 的 `case "status"` 头部补一份同款 log。

#### 2. phase-2-build.md 骨架跟 V0.5.6.2 plan 重构对齐

V0.5.6.2 把 plan §3.1 文件清单砍掉、验收点直接挂在每个 task 上、但 build 骨架那时没跟上、留了「## 改动文件清单」+「## 验收对照」两个独立段、跟 task 自带字段重复 100%。同时 V0.5 加 review phase 后由 review 出 commit msg、build 还在出一份、也重复。本轮一次性清掉：

- **task 子条加「验收处理」字段**（4 → 5 字段）
- **删独立的「## 验收对照」段**
- **删独立的「## 改动文件清单」段**
- **删「## 给用户的交接」段**
- 同步更新顶部「⚠️ 路径写法」警告

#### 3. plan-runner.ts loadPhasePrompt 删 4 个 unused 占位符

历史残留：`title` / `feishuStoryUrl` / `description` / `artifactsDir` 注入了但 phase prompt 没一处引用、按「开发期不写兼容代码」原则清掉。

#### 4. phase-1 artifact 写入工具引用表述统一为 phase-2/3 同款（去括号注解）

`prompts/phase-1-plan.md` 的引用比 phase-2/3 多带括号注解、详细信息 `_super.md`「跨 phase 共享规范 §1」里已经说清楚、不需要每个 phase 都重复。

#### 5. ROADMAP.md V0.5 段「plan phase 校验前移」描述跟 V0.5.6.1 同步

ROADMAP 还写「plan agent 在 01-plan.md 里写『我的理解 vs 飞书原文』对照」、V0.5.6.1 已经撤了这个段、改成「跟原文有差异一律 ask_user 闭环」、ROADMAP 没跟。

#### 验证

`pnpm typecheck` ✓ / `pnpm lint` ✓

#### 没做的事（用户拍板「保持手动重启」）

接力文案里另一个小 bug「chat 模式加 `NGHTTP2_ENHANCE_YOUR_CALM` 自动降级（plan 已有、chat 还没）」**暂不做**——用户拍板「就还是用户手动重启」、保留 chat 模式现状。

---

### V0.5.14：事件流虚拟滚动 + memo（彻底解决「事件流多了卡」）（2026-05-26）

**背景**：用户实测发现事件流多了之后明显卡顿、滚动 / 输入 / 折叠展开都有延迟感。分析根因：

- 几百条 events 一起 render、每条一个 EventRow（card div + memo state + 可能的 markdown 渲染）
- SSE 一推 chunk → `task.events` 引用变 → 整个事件流子树 reconcile
- `react-markdown` parser 不便宜、几百条 assistant_message 一起 re-render 一下就堵 main thread

**方案 A+B 落地**（用户拍板「彻底解决」）：

1. **`react-virtuoso` 虚拟滚动接管主体**
   - 装 `react-virtuoso@4.18.7`
   - `<Virtuoso data={items} itemContent={...} />` 替代原 `<div onScroll>` + 手动 scroll ref
   - DOM 节点封顶 ~30 个（viewport + buffer）、几百条 events 性能持平
   - `followOutput={(isAtBottom) => isAtBottom ? "smooth" : false}` 一行替代老的「贴底跟随」逻辑：
     - 库自己维护「是否贴底」、不需要 `stickToBottomRef` + `handleScroll` + `useEffect`
     - 删了原本 ~25 行的滚动控制代码
   - `initialTopMostItemIndex={items.length - 1}` 初始定位末尾
2. **`streamingText` 拼成虚拟末尾 item 参与虚拟化**
   - 之前是「特殊渲染在事件列表之后」、需要单独 Footer 组件 + scrollIntoView
   - 现在：`__streaming__` 假事件 push 到 data 数组末尾、跟其他 event 一起 virtualize
   - `followOutput` 自动跟着追加滚动、不需要额外触发
3. **`React.memo` 包裹 row 组件**（`rows.tsx`）
   - `EventRow` / `AskUserRequestRow` / `StreamingAssistantRow` 全部 memo
   - SSE 频繁 setTask 时已渲染 item 跳过 reconcile、ID 稳定的 row props 不变就不重渲染
   - 配合 Virtuoso 的 item 复用、整体 reconcile 工作量降一个数量级

**bundle 影响**：`/tasks/[id]` First Load JS 270 KB → 290 KB（+20 KB / +7%）、`react-virtuoso` ~15 KB gzipped、可接受。

**V0.5.13.4 自动滚动 bug**（顺带修）：

之前 `useEffect` 依赖 `renderEvents.length`、但合并算法（thinking + tool_call）把多条合一条、length 不变、贴底也不滚——用户反馈「自动滚动经常失效」。

修法：dep 换回原始 `task.events.length`（单调递增）。**V0.5.14 接 Virtuoso 后该 useEffect 被整体删除**、bug 自然消失（库自己管贴底）、不需要单独 fix。

**验证**：`pnpm typecheck` ✓ / `pnpm lint` ✓ / `pnpm build` ✓（23 routes 全编译、`/tasks/[id]` First Load 290 KB）

**待联测**：跑一个事件多的真任务（几百条 events）、看滚动 / 切折叠 / 推 chunk 是否丝滑、贴底跟随是否正常。

### V0.5.13.2：所有 dialog 加 Cmd+Enter 提交（默认快捷键）（2026-05-26）

用户拍板「Cmd+Enter 成为所有 dialog 的默认提交快捷键」、跟 event-stream 输入框 / chat 应用通用习惯（Slack/Cursor/ChatGPT）对齐。

**4 个 dialog 一锅都加**（Textarea onKeyDown handler 模板：`Cmd/Ctrl+Enter` 阻止默认 + 调 `handleSubmit`）：

| Dialog | 改动 |
|---|---|
| `revise-dialog.tsx` | Textarea + onKeyDown、placeholder 加「（Cmd+Enter 发送）」 |
| `ask-user-dialog.tsx` | Other 模式 Textarea + onKeyDown（placeholder 不动、原本就很长） |
| `new-task-dialog.tsx` | description Textarea + onKeyDown |
| `advance-dialog.tsx` | fork reason Textarea + onKeyDown |

**安全保证**：每个 `handleSubmit` 内部已有 `!canSubmit` / `!allAnswered` 短路保护、未填完时 Cmd+Enter 无副作用（按钮 disable 也走同样校验）。

**单 `Enter` 保持换行**、避免误发。

**验证**：`pnpm typecheck` ✓ / `pnpm lint` ✓

### V0.5.13：事件流密度优化（summarize 全文压缩 + tool_call 合并）（2026-05-26）

**背景**（用户跑完 V0.5.12 第三轮联测后即时反馈）：

1. 思考块折叠态文本「没占满一排就省略 + 没省略号」、用户看到一句短话不知道下面还有几行
2. review 阶段 agent 频繁 edit `01-plan.md` / `03-review.md`、tool_call 一连十几条卡片刷屏（review 闭环的副作用）

**改动**（全在 `src/components/tasks/event-stream/`）：

1. **`summarize` 改全文空白压缩 + 200 字截**
   - 原本：取 `text.split("\n")[0]` 首行、80 字截、首行短不加省略号
   - 现在：`text.replace(/\s+/g, " ").trim()` 拍平、200 字兜底
   - 配合 truncate class：容器宽度截到哪算哪、自动 `…`、用户看到尽量满的预览
2. **`mergeAdjacentToolCall` 新增（V0.5.13.1 hot-fix 后）**
   - **初版**：同 phase + 同 `meta.name`（tool 名）连续 ≥2 条 tool_call 合一卡
   - **hot-fix 放宽**（用户实测拍板）：去掉「同 tool name」约束、改成「同 phase 连续 tool_call」就合并
     - 原因：AI 探索式调用经常 `read → grep → read → edit` 交错、严格相邻不触发、压不了几条
     - 折叠态：「工具调用 ×N」+ 最后一条 `summarize(ev.text)` 摘要（给用户看「收尾在干嘛」）
     - 展开态：每条子条带 `[tool name]` prefix（蓝色 badge）、看得清谁是谁
   - `meta.batch = [{ id, ts, text, name }]` 保留所有子条
   - `meta.count` 给折叠态显示「×N」后缀
   - 类似 `mergeAdjacentThinking` 不动 events.jsonl 落盘内容、只在 UI 渲染前合并
   - `event-stream.tsx` 的 `renderEvents` useMemo 两道 pass：thinking 合并 → tool_call 合并
3. **`EventRow` batch 折叠态展示**
   - 折叠态文本：`${summarize(ev.text)} ×N` 后缀
   - 展开态：列表展示每条 `[name] {text} {ts}`、字号 [11px] 紧凑 mono
   - 不可展开的 single tool_call 走原逻辑

**用户拍板未选**：C 方案「显示工具调用 / 思考 / phase 边界」过滤器 toggle——每次都要用户操作太烦。B 方案被动降密度、跟 Cursor IDE 行为一致。

**验证**：`pnpm typecheck` ✓ / `pnpm lint` ✓

---

### V0.5.12.3：review prompt 5 点精修 + 第二轮联测 hot-fix（2026-05-26）

**背景**：用户实测 V0.5.12.2 闭环后跑了一道任务 `t_1779688487844_9kzpdc`、闭环 work（agent 调 ask_user / 用户选 b / agent edit plan / 追加用户决策段）、但发现 5 个不完美点。本轮先做 prompt 精修、再跑一轮联测、发现 2 个新边界 case 一并修。

#### 第一轮：5 个 prompt 改动（全在 `prompts/phase-3-review.md`）

1. **P0 strikethrough 分场景规则**（§7.2）：表格 cell 里加 `~~xxx~~` 会破坏列对齐 + markdown 不渲染、agent 会偷偷绕过。改成分场景规则：
   - 段落 / 单层 list item → strikethrough 划掉旧描述、新值跟在后面、末尾加补录标记
   - 表格 cell → 表格直接改新值、用 blockquote 留痕「⚠️ review ack 补录：<字段> 原 X、改为 Y（用户在 ask_user 答 b 接受偏差）」
   - 嵌套 list item → 上层是字符串用 strikethrough、整体清单变更用 blockquote
   - 反例明确禁掉「`| field | ~~old~~ new | ... |`」
2. **P1 飞书未覆盖项纳入闭环**（§7 触发条件 + §7.1 第 3 个 question 模板 + §7.2 落地路径）：之前只闭「实现偏差 + 未完成 task」、漏了「跟飞书需求对照」表里 ❌ 未覆盖 项（飞书原文有、plan 漏列了、build 也没做的）。加 question 模板 `options = [a 加进 plan 作 follow-up / b 接受不做（plan §6 留痕）/ c 跨角色跨仓库不留痕]` + 三条落地路径
3. **P2「§ 用户决策」段位置固定**（骨架加 HTML 注释 + §7.4 第 1 条）：明确放在「未完成 task」段后、「跟飞书需求对照」段前、不要追加到 artifact 末尾。打破阅读流的 anti-pattern 列出来
4. **P3「§ 修改记录」段语义严格**（§7.4 第 2 条）：明确「§7 闭环动作（ask_user 问 / edit plan / 追加决策段）**不属于** §修改记录、§修改记录段只在用户 ack=revise 后按 feedback 改时才追加」。防止双写
5. **P4 plan 拍板口径显性复核**（§1 表格备注 + 骨架加 ## plan 拍板口径复核 段 + §6 提醒）：plan agent 内联的 `> ✅ ask_user 已确认 X` 备注、每条都得列到这个新段、给「✅ 一致 / ⚠️ 跑偏 / N/A 没用到」三选一结论

#### 第二轮：联测发现的 hot-fix（同日跑下来的边界 case）

跑了第二轮真任务（`t_1779688487844_9kzpdc` 回滚 plan + 重跑 review）、5 点行为全部按新规则执行——但发现 2 个新边界 case：

6. **P0.1 blockquote 位置铁则**（§7.2 新增第 4 条）：agent 把 blockquote 插到表格行之间 / list 项之间、破坏 markdown 结构。实测：
   - §2.1 表格被改的 `questionData` 那行紧下方插 blockquote、后面 `mathLevelV2` / `studyPurpose` 两行被切到 blockquote 后面、render 时表格断、那两行变成普通文本
   - §5 Task 1 子列表「`- 改动:`」和「`- 依赖:`」之间插 blockquote、`- 依赖` 起头一个新 list、不再是 task 子项
   - 修：明确「blockquote 必须放在**整个表格 / 整个 list 块结束之后**、不能插中间」、加正确做法 + 反例
7. **P4.1 拍板口径复核段职责严格**：agent 把 review ack 补录的项也列到「plan 拍板口径复核」段（混淆「plan 阶段拍板」和「review 阶段拍板」）。修：明确「本段只列 plan 阶段 `> ✅ ask_user 已确认` 备注、review ack 补录（`> ⚠️ review ack 补录`）归『§ 用户决策』段、不重复列」

#### 第三轮：start-workflow fork 模式漏 ack 上游 phase（代码修复）

8. **`plan-runner.ts` fork 路径自动 ack 上游 phase**（V0.5.12.3 hot-fix）：实测发现 `start-workflow` 路由的 fork 模式（用户在 AdvanceDialog 选「推进 → fork → fromPhase=review」）**只 reset 下游 phase 到 pending、不 markPhaseAcked 上游 phase**——build 状态永远卡在 `awaiting_ack`、UI 显示「BUILD 待确认」、但 review 已经基于 build 跑完了、状态机和实际进度脱节、用户视角懵。
   - 修：fork 路径加循环、对 fromPhase 之前的所有 phase 调 `patchPhase status=ack` + 写 `phase_ack` 事件（meta.autoAck=true）
   - 语义：「fork from X」= 「用户认可 X 之前所有 phase 的产出」、自动 ack 符合直觉
   - 区分 `phase-ack` 路由 fork：那条路径已经在自己路径里调 markPhaseAcked(ackPhase)、走到 plan-runner 时上游已 ack；本修复覆盖的是 `start-workflow` 路由直接 fork 的场景

**验证**：`pnpm typecheck` ✓ / `pnpm lint` ✓

**待联测**：跑新任务（或 fork 老任务再来一轮）、看 review agent 在新 prompt 下是否避开 blockquote 中插问题；fork 从 review 时上游 build phase 状态自动变 ack。

### V0.5.12.2：全局遗留清理（开发期不写兼容代码原则的一次集中执行）（2026-05-26）

**背景**：上一轮做 review phase ask_user 闭环时一度加了 `recommended` 字段、用户实测后拍板「都删、删赶紧、我不希望代码有各种遗留」、顺势让我扫整个项目把其它「向后兼容代码」也清一遍。项目规则原话「开发期不写向后兼容代码、改 schema 直接删旧」、这次集中兑现。

**删的四块**：

1. **`recommended` 推荐机制全链路**（`AskUserQuestion` 字段 + chat-mcp zod schema + ask-user-dialog 一键接受按钮 + 推荐徽章 + prompts/phase-3-review.md 推荐文案）
2. **`task-fs.ts` V0/V1 老 artifact 兜底**：
   - `readArtifact` / `writeArtifact` 不再回退到 task 根的 `<phase>.md`、只走 `artifacts/<NN>-<phase>.md`
   - `phaseArtifactFilename` idx<0 改成抛错（不再返 legacy `<phase>.md`）
   - 删 `sanitizeCurrentPhase`（V0 时代 `spec` phase 兜底）、`currentPhase` 直接读 meta
   - 文件头注释从「spec.md / plan.md / build.md 平铺在 task 根」改成 V0.5 的 `artifacts/01-plan.md` 子目录布局
3. **`repoPath` 单值字段**（V0.5.9 改 `repoPaths: string[]` 数组、当时留了 hydrate `[repoPath]` 兜底）：删 TaskMeta `repoPath?` 字段 + 删 hydrate 双向兼容、`repoPaths: meta.repoPaths ?? []` 一行搞定
4. **`start-workflow` mode 缺省 = restart**（V0.5.7 加的「老 UI 不传 mode 时默认 restart」）：mode 改成必传、不传返 400；`StartWorkflowOptions.mode` 改非可选；`task-store.startWorkflow` 签名 options 改非可选
5. **`local-store.ts` 老 schema 兼容**：删 `migrateDefaultModel`（早期 string → ModelSelection）+ `migrateMcpJson`（早期裸 server map → 带 wrapper）的迁移逻辑、改成纯校验「字段形态不对就回默认值」

**副作用** （用户拍板接受）：

- V0.5.9 之前的 task 打不开（meta.json 里只有 `repoPath` 单值的）——本地 data/tasks/ 老任务作废
- V0 时代 currentPhase=`spec` 的 task 打开会崩——更老的、应该已经没了
- localStorage 里存的老 schema settings 读不出来、用户需重配 API key + 模型 + MCP（5 分钟）
- 外部脚本不带 mode 调 `/start-workflow` API 会 400（项目内 UI 全部走 AdvanceDialog 显式传 mode、无影响）

**验证**：`pnpm typecheck` ✓ / `pnpm lint` ✓ / `pnpm build` ✓

### V0.5.12（迭代二）：review phase 闭环（ask_user + 直改 plan）（2026-05-25）

**背景**（用户实测 V0.5.12 迭代一 diff 视图后提的问题）：跑了一道任务、review phase 列出「实现偏差」段建议「接受偏差并更新 plan」、但用户在 ack 时不知道怎么落地——「更新 plan」这个动作没人做、review 不能动 plan、build 已结束、用户「再聊聊」也不一定能 trigger 改对 plan。流程**没闭环**。

用户拍板路径：「让 AI 通过 ask_user 主动问、像 plan phase 一样」、避免不熟悉的用户面对 artifact 里的 a/b/c 选项盲选。

**核心改动**（`prompts/phase-3-review.md` 重写流程）：

```
§6  写 03-review.md 初稿（不含「§ 用户决策」段）
§7  ⭐新增：如果有「实现偏差」or「未完成 task」段、必须调 ask_user 把所有条目一次性问完
     - 实现偏差 question：options=[a 改回 plan / b 接受偏差并更新 plan]
     - 未完成 task question：options=[a 现在补做 / b 建 follow-up / c 接受不做]
     - ⚠️ AI 不在 prompt / question 文本里偷偷暗示「建议 X」「推荐 Y」、HITL 是底线
§7.2 ask_user 答完后落地：
     - 答 b（接受偏差）→ edit 01-plan.md 对应段落、用 ~~strikethrough~~ 划掉旧描述 + 加 review ack 补录标记
     - 答 c（未完成 task 接受不做）→ edit 01-plan.md §5 task 加注解
     - 答 a → 不动 plan、用户 ack=revise 时回 build / 再走改回 plan 路径
     - 自定义文本 → 不落地、记到决策段、必要时 assistant_message 提示用户再回弹窗选
§7.3 把每条决策追加到 03-review.md「§ 用户决策」段（agent 自己 edit、不在初稿里）
§8  调 wait_for_user 等用户最终 ack

约束扩展：
  - review phase 允许写入 01-plan.md（破例、只在 §7 ask_user 答完 b/c 后、只动描述 / 注解）
  - 其它一切只读不变
  - V0.5.12 limitation：edit 01-plan.md 时**不自动 snapshot 旧 plan**、所以这次 review ack 改动不进 diff 历史、V0.5.13 再补
```

**验证**：`pnpm typecheck` ✓ / `pnpm lint` ✓

**待联测**：跑一道有「实现偏差」段的真任务、看 review agent 是否调 ask_user 弹偏差选项 / 用户选 b 后 01-plan.md 是否被改 + 留下 strikethrough 痕迹 / 03-review.md「§ 用户决策」段是否追加。

### V0.5.12（迭代一）：artifact diff 视图（snapshot + 内嵌 diff）（2026-05-25）

**背景**（用户痛点）：每次「再聊聊」让 AI 改 md 后、不知道哪些地方动了、需要重读长 artifact 找差异。

**核心设计**（用户拍板「第一版先简单」）：

```
后端 snapshot 机制：
  - phase-ack revise 分支、submitPhaseAck 前先 snapshotArtifact(taskId, phaseId)
  - 复制当前 artifact → data/tasks/<id>/artifacts/.revisions/<NN>-<phase>.<ISO>.md
  - meta.revisions[phaseId] 末尾追加 { timestamp, path, size }
  - 每 phase 上限 10 个、超出 GC 删最老（fs 文件 + meta 记录）
  - 仅覆盖「用户主动 revise」单一路径、agent 内部 edit 不触发——第一版聚焦最高频场景

前端 artifact-panel toolbar：
  - 加「正文 / Diff」切换（mode state、默认 content、保持 V0.5.11 hot-fix 简洁感）
  - Diff 模式下显示快照 dropdown（对比上次 / 初版 / 任意快照）+「行内 / 并排」切换
  - 顶部黄色 banner「✨ AI 刚修订了 N 处 [查看修改] [×]」在「有未看 revision」时浮现
  - banner「已看」状态走 localStorage（key: fe-ai-flow:artifact-revisions-seen:<taskId>:<phaseId>）
    不污染 task meta、不同浏览器各自独立（V0.5.12 第一版可接受妥协）

Diff 视图实现：
  - react-diff-viewer-continued 4.2.2、useDarkTheme=true（项目 next-themes forcedTheme="dark"）
  - compareMethod=WORDS_WITH_SPACE（词级 diff、对 markdown 段落级修改友好）
  - showDiffOnly=true 折叠未变行、hideSummary=true 隐藏 lib 自带顶部 bar
  - next/dynamic 懒加载（~36KB 库体积）、用户不切到 Diff 就不拉、First Load JS 270KB（V0.5.11 持平）
```

**新增 API**：

- `GET /api/tasks/[id]/artifact-revisions?phase=plan` → `{ revisions: ArtifactRevision[], current: { content, filename } | null }`
- `GET /api/tasks/[id]/artifact-diff?phase=plan&from=<ts>&to=<ts|current>` → `{ from: { content, timestamp }, to: { content, timestamp | null } }`
  - from / to 都用 timestamp 索引、不接 path 入参、防路径穿越

**新增组件 / 文件**：

- `src/components/tasks/artifact-diff.tsx` —— react-diff-viewer-continued 包装、props: oldText/newText/leftTitle/rightTitle/splitView
- `src/lib/server/task-fs.ts` 新增 `snapshotArtifact` / `listArtifactRevisions` / `readArtifactRevisionContent` / `readCurrentArtifact`
- `src/lib/task-store.ts` 加 `fetchArtifactRevisions` / `fetchArtifactDiff` client helper

**schema 扩展**：

- `Task.revisions?: Partial<Record<PhaseId, ArtifactRevision[]>>`
- `ArtifactRevision = { timestamp: number; path: string; size: number }`
- 老 task 没此字段、hydrate 时按 undefined 兜底、API 路由按 [] 兜底

**不做**（评估后 ROI 低、用户已拍）：

- ❌ rendered markdown + 段级高亮（手写段对齐算法易错、ROI 低）
- ❌ 双视图 split-view（artifact-panel 本就不大、拆栏挤）
- ❌ SDK toolCall 事件流 diff 卡片（事件流已拥挤、bash sed 拿不到 diff 不可靠）
- ❌ 覆盖「agent 自主 edit」（一版只覆盖用户主动 revise、最高频场景搞定就行）

**验证**：`pnpm typecheck` ✓ / `pnpm lint` ✓ / `pnpm build` ✓（23 routes 全编译、`/tasks/[id]` First Load 270 KB 跟 V0.5.11 持平）

**待联测**：跑一道真任务、plan 出方案 → 「再聊聊」改一处 → 等 AI 改完、看 banner 是否浮现、切 Diff 是否清晰看到红绿对比

---

### V0.5.11：系统瘦身 + 提示词重构 + 文档拆分（2026-05-23）

**背景**：用户拍板「整理 + 瘦身系统」三件事：①清死代码 ②重构 plan-runner 提示词拼接的三目运算地狱 ③扫不合理可优化的代码。

**Tier 1：死代码清理（5 处）**

- 删 `prompts/test-checklist-v0.3.5.md`（自标记 V0.3.6 该删、孤儿文件）
- 删 `src/app/api/tasks/[id]/run-plan/` / `start-chat/` / `rerun-phase/` 三个空路由目录（V0.2/V0.4 已迁走、目录留壳）
- 修 `plan-runner.ts` L847 死三目 `nextPhase ? "running" : "running"` → `"running"`

**Tier 2：plan-runner 提示词模板化**

- 新建 `prompts/_super.md`（~340 行、super-prompt 全模板化）
- `plan-runner.ts`：1651 → 1432 行（-219、-13%）
- `buildSuperPrompt()`：~443 → ~100 行（仅变量拼装）
- 抽 `buildForkBanner()` helper、`renderSuperPromptTemplate()`（空字符串保留字面、区别于 `fillTemplate`）
- 收益：以后改 prompt 文案改 `_super.md` 一处、不用碰 .ts

**Tier 3：event-stream.tsx 模块拆分**

- 原 890 行单文件 → 主文件 427 + `event-stream/utils.tsx` 188 + `event-stream/rows.tsx` 343
- utils：EVENT_LABEL / renderEventIcon / formatTs / mergeAdjacentThinking / summarize / meta 解析等纯函数
- rows：MarkdownText / StreamingAssistantRow / EventRow / AskUserRequestRow

**Tier 3 评估后不拆**（ROI 低）：

- `task-fs.ts`（1067 行）：结构已按功能段清晰分块、拆开需要 export 内部 helper 污染 public API
- `chat-mcp.ts`（1160 行）：核心是 stateful module（pendingMap / sessionTransports / awaitingNotifier 全 module-level）、拆需要把 state 提到 store class、改动面大风险高

**文档瘦身**：

- HANDOFF.md：2018 → ~300 行、拆出「当前架构快照」+「最近演进」窗口
- 新建 `docs/CHANGELOG.md`：1954 行、V0.2 ~ V0.5.9 全部演进档案、时间倒序（新在上）
- 写入规则化：新子版本先写 HANDOFF「最近演进」、再老一轮时迁到 CHANGELOG.md 顶部

**Hot-fix 4：artifact-panel 删「渲染 / 原文」切换（2026-05-25）**

- 用户反馈实际无看 raw markdown 的场景、保留切换徒增心智
- `artifact-panel.tsx`：删 `mode` useState / 「渲染 / 原文」两个 Button / `Code2`/`Eye` 图标 import / source 分支渲染
- toolbar 顶部只剩文件名、永远走 ReactMarkdown
- 净减 32 行

**验证**：`pnpm typecheck` ✓ / `pnpm lint` ✓ / `pnpm build` ✓（21 routes 全编译成功、10/10 static pages）

**下个迭代标记**：V0.5.12「artifact diff 视图」规划已对齐（见 `docs/ROADMAP.md`）、本轮代码 0 改动。

---

##### 补 V0.5.10：revise 交互二分类铁则 + Resizable 分栏（2026-05-23、用户拍板）

**背景**（用户原话）：「再聊聊的结果不可控、有时候 AI 是弹窗过来问问题、有时候是在事件流回答我、有时候甚至都不回答我就直接开始改 md、总之什么情况都有。这个交互需要统一」

V0.5.5 起 prompt 里写的是「A 明确改 / B 明确问 / C 含混 / D 带图」4 分类——动机本是「清晰直接干、模糊才 ask_user 复述」、但实操中标准模糊（什么算"明确改动指令"？什么算"明确询问"？）、AI 判得飘忽：

- 用户写「§3 加一行 X」明确改 → AI 大概率直接 edit（OK）
- 用户写「我觉得 §3 怪怪的」隐含改 → AI 可能弹 ask_user（OK）、也可能闷头改（炸）、也可能在事件流答疑（炸）
- 用户写「为什么这里这么写」纯疑问 → AI 大概率事件流答（OK）、偶尔弹 ask_user 复述（绕）

**用户体验**：每次再聊聊都是抽奖、不可预期。

**V0.5.10 设计**（用户拍板「二分类铁则、用户能预测 AI 行为」）：

```
按 feedback 是否纯疑问句、铁则 2 分类：

- 问类（纯疑问句、不含改动暗示）
  字面含「为什么 / 怎么 / 是不是 / 能否 / 为啥 / 是什么 / 干嘛 / 如何 /
       哪里 / 哪个 / 吗 / 呢 / ?」等疑问标记
  且 不含 改动暗示（无「改 / 删 / 加 / 调整 / 不对 / 怪怪的 / 再补 /
       详细点 / 优化」等动词或暗示）
  → 直接 emit assistant_message 答疑、不弹窗、不动 artifact

- 改类（其他所有 feedback、含模糊 / 兜底）
  含明确改动指令 / 含改动暗示 / 模糊看不懂
  → 先弹 ask_user 复述意图（固定模板「我打算 X、对吗?」、二选一 ✅/❌）
    用户 ✅ → 用 edit 改 artifact、按 _shared §5 留修改记录
    用户 ❌ 重说 → 当新一轮 revise feedback、重新走分类
    用户 deferred → 跳过本轮（不重问）
```

**判定护栏**（兜底偏改类）：判不准就当改类、走弹窗——错弹窗成本 1 click + 重说一句、错答疑成本「用户得再点再聊聊 + 重写指令」、明显改类更便宜。

**讨论过程的关键迭代**（用户多次拍板）：

1. **第一稿**：A 永远弹 ask_user 复述（含答疑场景也弹）。用户质疑「如果是事件流里在回答、突然弹个窗、不是打断用户行为吗」——撤回
2. **第二稿**：「动词白名单 → 改类、其他 → 问类」。用户质疑「我不一定非是动词啊、提示词是不是太刻板了」——撤回
3. **第三稿（落地）**：「疑问句白名单 → 问类、其他 → 改类（兜底偏改）」。判定标准是「疑问标记 + 无改动暗示」、改用「疑问标记」白名单替代「动词」白名单、覆盖更准（动词可能没出现、但疑问标记几乎稳定）

**用户的额外担心**：「prompt 是最不可控的、写不好总能带来些预期外的问题」。

针对性降风险动作（蓝军自检）：

- ✅ deferred 路径保留（用户点「稍后再补充」→ 跳过本轮、不重问）
- ✅ 带图先 read 保留（V0.5.4 治过、[ATTACHED_IMAGES] 必须先 read 转 vision 再分类）
- ✅ ask_user 说人话 / 禁公文体保留（V0.5.5 治过、禁词黑名单「[PHASE_ACK revise] / 反馈过短 / 无具体改进意图 / 待澄清」）
- ✅ 严禁趁机优化保留（问类不能偷偷动 artifact）
- ✅ ask_user options 用 `对` / `重说` 中文 id（不冲突 ask-user-dialog 字母前缀 A/B、它们是 letter prefix 不是 id）
- ✅ phase-1 §5.1（ask_user reply 分级）跟 §3（revise feedback 分类）拆开——之前 prompt 写「跟 §3 用同一套」是错引用、两个场景的「分级」根本不是同一回事

**改动文件**（共 6 处）：

- `src/lib/server/plan-runner.ts:402-456` super-prompt §3 revise 解读段（核心、~55 行重写）
- `src/lib/server/plan-runner.ts:L340 / L484` shell stdout 行解释 / §6 闭环段（同步换 2 分类描述）
- `src/lib/server/chat-mcp.ts:L84-86 / L543` 注释 + stdout 行解释（同步换）
- `prompts/_shared.md:L84` §5 修改记录段开头补「问类不留修改记录、改类才留」
- `prompts/phase-1-plan.md` / `phase-2-build.md` / `phase-3-review.md` 各 1 处 `[PHASE_ACK revise]` 处理段（同步换 2 分类、phrasing 按 phase 微调）
- `prompts/phase-1-plan.md:L141-143` §5.1 删除「跟 §3 revise 解读用同一套」错误引用、明确俩场景拆开
- `src/components/tasks/revise-dialog.tsx:L144-152` placeholder 反映新规则、让用户能预期 AI 行为

##### Resizable 分栏布局（V0.5.10、跟 prompt 改造一并落、用户拍板）

**背景**：「既然事件流要展示内容、那就还得优化优化了、可不可以加一个拖动条、可以拖动事件流模块的宽度」——纯疑问改 event-stream 答疑后、长答案需要更多横向空间、固定 `w-[400px]` 不够用了。

**用户拍板 3 个细节**：
- 默认比例：70 / 30（artifact / event-stream、跟当前接近）
- 边界：左 / 右 minSize 都 20%（双向可拖到极限、maxSize 80）
- 持久化：**存在 task 主体上**（不是 localStorage）——不同 task 可不同布局（调研类 task 偏大 event-stream / 改代码 task 偏大 artifact）

**实现**：

1. 装 `react-resizable-panels@4.11.1`（社区事实标准 5k★、shadcn 也用它、无 base-ui 同类替代）
2. `src/components/ui/resizable.tsx` shadcn-style stub：
   - ⚠️ 4.x API 跟 shadcn 文档（基于 2.x）已经不一样：`Group` / `Panel` / `Separator` 替代 `PanelGroup` / `Panel` / `PanelResizeHandle`、`onLayoutChanged(layout: Record<panelId, flexGrow>)` 替代 `onLayout(sizes: number[])`
   - re-export 三件套、保持 shadcn 命名（ResizablePanelGroup / ResizablePanel / ResizableHandle）方便心智模型一致
3. `Task.uiLayout = { artifactPanelSize?: number }` 加到 `types.ts` + `task-fs.ts` 的 `TaskMeta` + `hydrateTaskSummary`
4. `setTaskUiLayout` 持久化 API（`task-fs.ts`）：
   - 不写事件 / 不动 updatedAt（UI 偏好不算业务进展、避免污染时间线 / 自动归档计时）
   - 内置 [10, 90] clamp（防前端 bug 写出 -1 / 200）
5. `PATCH /api/tasks/[id]` 接 `uiLayout` 字段（返 `{ ok: true }` 不返完整 task、拖动期间高频不需要 round-trip 全量）
6. `task-store.ts` 加 `setTaskUiLayout(id, uiLayout)` client helper
7. `src/app/tasks/[id]/page.tsx` 主区双栏改 `<ResizablePanelGroup>`：
   - `defaultSize` 从 `task.uiLayout.artifactPanelSize` 读、没就 70
   - `onLayoutChanged` 拿 `layout["artifact"]`、debounce 500ms PATCH（双保险——onLayoutChanged 本身只在释放鼠标后触发、debounce 防用户连续点 reset / 快速拖几下也只发最后一次）
   - `key={task.id}`：切 task 时整个 Group 重建、defaultSize 重新生效（4.x 的 defaultSize 只在 mount 时读）
   - `minSize={20}` / `maxSize={80}` 双向约束

**验收点（用户实测）**：

1. 进 task 详情页、看到分栏中间有 1px 灰色 handle、hover 变主色 + 显示中间 grip 图标
2. 拖手柄、左右栏宽度实时变、释放后 500ms 内后端 meta.json 出现 `uiLayout.artifactPanelSize: <number>`
3. 刷新页面、布局保留
4. 切到另一个 task、再切回来、布局保留
5. 不同 task 之间布局独立、切换不串扰

##### V0.5.10 改动汇总

- 共 7 个源文件 + 5 个 prompt 文件、`pnpm typecheck` ✓ / `pnpm lint` ✓
- prompt 改动核心：plan-runner.ts super-prompt §3 + 4 个 prompt md 文件
- layout 改动核心：types.ts + task-fs.ts + route.ts + task-store.ts + page.tsx + ui/resizable.tsx + 新装 react-resizable-panels@4.11.1

##### ⚠️ 验证 prompt 必须新起 task（V0.5.10 验收踩坑、必记）

**super-prompt 在 `Agent.create()` 时一次性灌进 SDK Agent、之后 Agent.resume 不会重发**（plan-runner.ts L1068-69 注释明确）。

所以：

- **改 plan-runner.ts / \_shared.md / phase-X.md 任何 prompt → 已起的 task 永远拿不到新 prompt**
- 想验证 prompt 改动效果、**必须新建一个 task 从头跑**
- 已 awaiting_ack 的旧 task 点「再聊聊」、走的还是 task 创建时灌进去的旧 prompt——不是 prompt 写错了、是 prompt 根本没注入

**误判反例（V0.5.10 真实踩过）**：
- 23 日早上改完 V0.5.10 prompt、用户在 21 日起的旧 task 上点「再聊聊」、AI 行为还是旧 4 分类——用户以为「prompt 改坏了」、实际是旧 prompt 残留
- 排查 30 分钟才意识到 task createdAt < prompt mtime、是「prompt 没注入」不是「prompt 错」

**给接力 AI**：每次改 super-prompt 后、用户反馈「prompt 不生效」前先问一句「task 是改 prompt 前还是后起的？」、改后起的才有意义。

##### Resizable hot-fix 两轮（V0.5.10、用户实测拖不动当晚修）

**hot-fix 1：视觉/selector 问题**（用户：「拖不动」）

症状：用户拖左右分栏手柄拖不动、看不到明显的「拖动条」。

根因（挖到 react-resizable-panels 4.x library 源码）：

1. **Separator DOM 上没有 `data-orientation` 属性**——只有 `data-separator`（active/focus/inactive/disabled）+ `aria-orientation`（且值跟 Group orientation **相反**：horizontal group → separator aria-orientation=vertical）。我原本写的 `data-[orientation=vertical]:...` selector 全部不命中、纯 vertical group 视觉错乱（项目当前只用 horizontal、未踩到这部分）。
2. **视觉宽度太窄**：原本 1px 实体 + 4px hit region、用户根本看不到「这里能拖」、对不准就拖不动。
3. **`<Group>` 自带 inline style `display:flex; flexDirection:row; width:100%; height:100%; overflow:hidden`**——我原本用 className 包了一层冗余 `flex h-full w-full`、Group 还在源码里明确说「The following styles cannot be overridden: display, flex-direction, flex-wrap, overflow」、所以多余。

修复（`src/components/ui/resizable.tsx`）：

- ResizablePanelGroup 直 re-export `Group`、去掉所有 className（让 Group 自己控样式）
- ResizableHandle separator 视觉宽 → 1.5px、hit region → 2px（after pseudo）、grip 图标 `h-8 w-4` 更醒目
- selector 从 `data-[orientation=...]` 改成 `aria-[orientation=...]`、注意 separator 的 aria-orientation 跟 group orientation 相反
- 用 lib 自带 `data-[separator=active]` / `data-[separator=focus]` 走 state 颜色、删自定义 group/handle CSS group selector
- 加 `cursor-col-resize` / `cursor-row-resize` 明示鼠标态

**hot-fix 2：defaultSize 单位错（核心 bug）**（用户：「hover/active 有反应、但拖不动 panel」）

症状：手柄视觉已明显、hover/active 颜色切换正常、拖动时 separator 跟着鼠标走、**但左右 panel 完全没变化**。

根因：**4.x 的 `defaultSize / minSize / maxSize` 数字默认是 `px`、不是 `%`**！（lib.js:19-21：`case "number": return [e, "px"]`）

- 我原本传 `defaultSize={70} minSize={20} maxSize={80}` → 70px / 20px / 80px
- 在 1200px 视口里、panel 初始 70px、拖动范围 20-80px、相对视口只能动 60px、**用户视觉上几乎看不出变化**
- separator 自己 active 状态正常切换（事件正常）、看着「拖了但 panel 没变」是因为 panel size 已经卡在 maxSize=80px 上动不了

修复（`src/app/tasks/[id]/page.tsx`）：

- 改传字符串 `defaultSize={`${pct}%`} minSize="20%" maxSize="80%"` 显式百分比
- 字符串无单位 → `%`、`"70%"` 也 → `%`（lib.js:23 endsWith "%"）
- onLayoutChanged 拿到 `layout[panelId]` 已经是百分比（0..100、d.ts L43-45 确认）、可直接存 task.uiLayout.artifactPanelSize
- 删了 initialEventStreamSize、直接 inline `${100 - pct}%`、变量名 `artifactSizePercent` 更直观

**沉淀（避坑教训）**：

- ⚠️ react-resizable-panels 4.x 是 lib 4.0.0 breaking change（direction → orientation、PanelResizeHandle → Separator、defaultSize 默认单位 px）、跟 shadcn 文档基于 2.x 已经差太远
- 接入任何「数字尺寸」prop 前、必须查 source 确认默认单位、不能凭直觉
- 这种 bug 单测难发现（数字布局看不出错）、只能跑出来肉眼看「拖不动」

##### UX 精简（V0.5.10、用户实测当晚）

**1. 「再聊聊」placeholder 精简**：

之前 placeholder 写了 4 行「问类 / 改类」二分类规则——用户实测「不需要、系统该简洁」。

改成一行：「想改、想问、或者贴图说明（支持粘贴 / 拖拽）」。

沉淀到 `.cursor/rules/learned-conventions.mdc` 「UI 文案 / placeholder / 提示语简洁原则」段：placeholder 不超过一行、不把产品交互规则写进 placeholder、AI 行为规则在 prompt 里、用户用 1-2 次就懂、不要塞输入框。

**2. revise 复述 ask_user options 简化**：

之前固定模板：
- `id=对`、`label=「✅ 对、按你说的来」`
- `id=重说`、`label=「❌ 不对、我重新说」`

用户实测：「不对、我重新说」选了无法输入、要点确认 → 退出 → 再点「再聊聊」 → 重写——4 步换 1 件事、纯属多余。AskUserDialog UI 自带「自定义回答」就是「不同意 / 想重说」的入口。

改成只留 1 个 option（label 进一步精简到 2 字、用户拍板「同意」最中性通用）：
- `id=同意`、`label=「✅ 同意」`

用户想改 / 重说就走 UI 自带的「自定义回答」textarea。

**3. AskUserDialog「以上都不是 / 自定义回答…」→「自定义回答」**：

文案精简、不要「以上都不是」赘述。

**4. 加严 ask_user prompt 约束**：

`plan-runner.ts ask_user 段` 加一条：「严禁在 options[] 里塞『不对 / 不同意 / 重新说 / ❌』这类否定选项——UI 自带『自定义回答』就是入口、你列了 `id=不对` option 用户点了也无法继续输入、纯属多余」。

之前已经有「严禁塞『其他 / Other / 自定义』」约束、这次补「严禁塞『不对 / 否定』」、收紧死按钮陷阱。

**V0.5.10 待办（接力 AI / 用户实测）**：

1. **revise 二分类规则测**（重点、用户最担心的就是 prompt）：
   - ⚠️ **必须新建一个 task**——旧 task 拿不到新 prompt（见上方「验证 prompt 必须新起 task」段）
   - 新 task 跑到 plan ack、点「再聊聊」、试三种话验证 AI 行为：
     - 明确改：`§5 把 useState 改成 useReducer` → 弹 ask_user 复述意图、user ✅ 后改 artifact
     - 纯疑问：`§5 为什么用 useState 不用 useReducer？` → 直接事件流 emit assistant_message 答疑、不弹窗
     - 模糊：`§5 怪怪的` → 弹 ask_user 复述意图（兜底改类）
   - 看 ask_user options 是否只有 `对` / `重说`、question 是否说人话不带协议名
   - 看带图 case：发图 + 简短文字、AI 是否先 read 图再判分类
   - 看 deferred case：弹 ask_user 后点「稍后再补充」、AI 是否跳过本轮 revise、不重问
2. **resizable 拖动测**（hot-fix 后再测）：
   - 拖手柄、artifact / event-stream 宽度实时变
   - 释放鼠标后 ~500ms 内 `data/tasks/<id>/meta.json` 出现 `uiLayout`
   - 刷新页面、布局保留
   - 切 task / 回 task、布局保留
   - chat 模式没有 resizable（设计如此、chat 模式整页 ChatView、不分栏）


##### 补 V0.5.9：task 仓库字段单值 → 数组、多仓 cwd 走公共父目录（2026-05-22 晚、用户拍板）

**背景 / 触发**：

用户实操中遇到「一个需求涉及两个项目都要改代码」的场景。原架构 `task.repoPath: string` 只接受一个仓库、SDK Run cwd 也只能指向一个目录、跨仓需求只能拆 task 或者手动 cd——不够顺手。

经多轮场景澄清确认：用户的两个项目都在 `~/Documents/wukong/` 下、都要 AI 写代码、对边界 case（跨父目录）不想加严格限制。

**架构方案**：

```
Settings 配多个 repo（已有）→ 新建 task UI 多选 → task.repoPaths: string[]
                                                       ↓
                              getEffectiveCwd(repoPaths)
                              （单仓 = 仓自身、多仓 = 公共父目录）
                                                       ↓
                              SDK Run local.cwd = effective
                                                       ↓
                              AI 视角下面挂 N 个 git 子仓、路径首段是仓名
```

**改动**：

1. **数据层**
   - `src/lib/types.ts`：`Task.repoPath: string` → `Task.repoPaths: string[]`、`NewTaskInput` 同步
   - `src/lib/server/task-fs.ts:TaskMeta`：保留 `repoPath?: string` 字段标 `@deprecated`、`hydrateTaskSummary` 兼容兜底（老 meta 自动包成 `[repoPath]`）、`createTask` 新数据只写 `repoPaths`

2. **路径工具（`src/lib/path-utils.ts` 新加）**
   - `getCommonParentDir(paths)`：算多个绝对路径的最长共同前缀目录、用于 effective cwd
   - `getEffectiveCwd(repoPaths)`：单仓 = 仓自身、多仓 = `getCommonParentDir`
   - `getRepoShortNames(repoPaths, cwd)`：算每个仓相对 cwd 的短名（多仓 prompt 列子目录用）
   - `formatRepoSectionForPrompt(repoPaths)`：渲染 super-prompt「任务输入 - 仓库段」、单仓 / 多仓自动切换文案 + 多仓附路径约束 + git 命令 cd 子仓说明
   - `buildCursorLink` 第二参数从 `repoPath` 重命名为 `baseDir`（语义改为「effective cwd」、单仓 / 多仓通用）

3. **API**
   - `src/app/api/tasks/route.ts:POST`：body schema `repoPath` → `repoPaths`、`sanitizeRepoPaths` 校验非空数组

4. **UI（`src/components/tasks/new-task-dialog.tsx`）**
   - `repoPath: string` state → `repoPaths: string[]` state
   - 单 Select 控件 → 自实现 `RepoMultiSelect` 子组件（基于 base-ui Popover）：trigger 视觉对齐 shadcn Select、点击展开 Popover、内部 checkbox 列表多选
   - trigger 显示：0 个 = 占位文案、1 个 = 仓名 + 路径、多个 = 「已选 N 个 + projA + projB」
   - 多仓选中时 dialog 下方显示「多仓场景：agent cwd = 公共父目录」说明
   - canSubmit 校验 `repoPaths.length > 0`
   - **迭代记录**：第一稿做了 `ChoiceButton shape="card"` 2 列网格、用户实测反馈「仓库多时铺满屏、要 Select 那种紧凑」、当天迭代成 Popover-style multi-select

5. **后端 runner**
   - `plan-runner.ts` / `chat-runner.ts`：SDK Run `local.cwd` 从 `task.repoPath` → `getEffectiveCwd(task.repoPaths)`
   - prompt fillTemplate 的 `{{repoPath}}` 值改为 effective cwd（语义改为「agent cwd」、单仓行为不变）
   - super-prompt「任务输入」段用 `formatRepoSectionForPrompt` 渲染、单仓 = 一行「仓库根目录」、多仓 = 公共父目录 + 子仓清单 + 路径 / git 命令约束
   - `loadSkills` 接 effective cwd（多仓时跨仓 skill 后续真踩到再聚合）

6. **UI 显示层**
   - `src/lib/task-display.ts` 加 `formatRepoPathsForDisplay(paths)`：0 个 = 「(未配置仓库)」、1 个 = 完整路径、多个 = basename 用 ` + ` 拼
   - `task-card.tsx` / `app/tasks/[id]/page.tsx` 头部用这个 helper、hover tooltip 显示完整路径列表
   - `artifact-panel.tsx` prop `repoPath` 重命名 `baseDir`、`page.tsx` 传 `getEffectiveCwd(task.repoPaths)`
   - `event-stream.tsx` 文件选择器 `initialPath` 同步用 effective cwd

7. **prompt（`prompts/_shared.md` 小改）**
   - 顶部占位符注解加 V0.5.9 注：`{{repoPath}}` 语义改为「agent effective cwd」
   - §3 path 完整路径写法：第 1 条「从仓库根 ...」改成「从 agent cwd（即 `{{repoPath}}`）...」、段末加一段「V0.5.9 多仓场景：路径首段必须是子仓目录名」
   - §7 命令 / 端口自检：`{{repoPath}}/package.json` 加多仓注「多仓时读对应子仓 `{{repoPath}}/<repo>/package.json`」
   - **phase-1/2/3 prompt 不动**：super-prompt 顶部「任务输入」段已经按单 / 多仓自动渲染、AI 看上下文自然知道仓库结构；遵循「新约束 ≤ 3 行写完」原则、不大改 phase prompt 字眼

**收益**：

- 用户一个 task 能覆盖跨仓需求、不用拆 task / 不用手动 cd
- 单仓行为完全兼容（getEffectiveCwd 返仓自身、prompt 文本「仓库根」字眼仍然准确）
- 多仓时 AI 在公共父目录工作、写 `projA/path/...` 形式的路径、cursor link 自动拼回绝对路径、点击跳转 OK
- 老任务自动兼容（`hydrateTaskSummary` 把 `repoPath` 包成 `[repoPath]`、不删旧数据）

**边界**：

- **跨父目录多仓**（如 `~/Documents/A` + `~/Other/B`）：commonParent 算到 `~` 或更上、SDK cwd 设到这种宽目录、AI 多 read 几层才能看到仓——按用户拍板**走宽松**、不报错（V0.5.9 不做边界检查）
- **多仓 git 命令**：`{{repoPath}}` 是父目录、不在 git 仓库里、AI 跑 `git diff` 必报错——prompt 里 super-prompt 顶部「任务输入」段明确说「git 命令必须 cd 到对应子仓」、AI 看到这段自然遵守
- **多仓 skill**：当前 `loadSkills(cwd)` 只扫一个目录、多仓时只看公共父目录的 `.cursor/skills`——子仓里的 skill 暂时看不到、不阻塞使用（ai-flow 内置 skill 走绝对路径加载、不依赖 cwd）

**总改动**：

- `src/lib/types.ts` / `src/lib/path-utils.ts` / `src/lib/task-display.ts` / `src/lib/server/task-fs.ts` / `src/lib/server/plan-runner.ts` / `src/lib/server/chat-runner.ts`
- `src/app/api/tasks/route.ts` / `src/app/tasks/[id]/page.tsx`
- `src/components/tasks/new-task-dialog.tsx` / `src/components/tasks/artifact-panel.tsx` / `src/components/tasks/task-card.tsx` / `src/components/tasks/event-stream.tsx`
- `prompts/_shared.md`
- 共 ~13 个源文件 + 1 个 prompt 文件、`pnpm typecheck` ✓ / `pnpm lint` ✓

##### V0.5.9 hot-fix（用户实测、当天迭代）

1. **UI 第一稿 card grid 改成 Popover multi-select**：用户反馈「仓库多时铺一大片占空间、要 Select 那种紧凑」——当天换成 base-ui Popover + checkbox 列表、trigger 视觉对齐 shadcn SelectTrigger。

2. **`MultiSelect` 抽到 `src/components/ui/multi-select.tsx`**：用户拍板「典型组件就该抽出来、不要刻板的遵守『复用 ≥ 2 才抽』规则」、当天 generic over `T`、render props API（`getKey` / `renderOption` / `renderTrigger` / `placeholder`）。`new-task-dialog.tsx` 删内部 `RepoMultiSelect`、inline 调用通用版。已写进 `learned-conventions.mdc` 抽象门槛例外段。

3. **Dialog 内长内容溢出 fix**（用户实测踩到、附截图）：上下文文档列表里贴超长 chat 文本时、预览那一行撑破 dialog 右边界、textarea 粘日志也被撑宽。三层根因 + 三层修法（一次到位）：
   - **DialogContent 是 grid、grid item 默认 `min-width: auto` 跟内容撑**：`src/components/ui/dialog.tsx` DialogContent className 加 `*:min-w-0`（Tailwind 4 短写、等价 `[&>*]:min-w-0`）——所有 grid item 自动获得 min-w-0、被 max-w-lg 真正 cap 住。**所有 dialog 调用方自动受益、不用单独加**。
   - **`truncate` 在 flex item 上失效**：`context-docs-panel.tsx` 的 truncate span 加 `min-w-0`（dialog 兜底只覆盖第一层 grid item、嵌套 flex 的 truncate 还要自己加）。
   - **Textarea `field-sizing: content` 撑破父**：`src/components/ui/textarea.tsx` 加 `min-w-0 max-w-full wrap-anywhere`。所有 textarea 调用方自动受益。
   - 同步写进 `learned-conventions.mdc` 「Dialog 内长内容溢出」段、避免下次再踩。第一稿只 fix 后两条、用户实测仍然撑破、追加第一条 dialog 层兜底才彻底解决。

**V0.5.9 待办（接力 AI / 用户实测）**：

1. **多选 UI 测**：新建任务 dialog 仓库段、点 trigger 展开 Popover、点 2 个仓库都能选中、再点取消、trigger 显示「已选 N 个 + projA + projB」
2. **多仓 SDK Run cwd 测**：起一个多仓 task、看 plan-runner 日志里 `Agent.create({ local: { cwd: <commonParent> } })`、cwd 是公共父目录、不是其中某个仓
3. **多仓路径首段仓名测**：跑 plan + build、看 artifact 里 AI 写的文件路径是不是 `<repo>/<rest>` 形式（不是直接 `<rest>` 漏了仓名前缀）、点击能跳 Cursor 打开
4. **多仓 git 命令测**：跑 build / review、看 AI 跑 `git diff` 时是否先 `cd <repo>` 再跑（不是在父目录直接跑 git 报错）
5. **老任务 hydrate 测**：用户之前的单仓 task 详情页应该正常显示、不报「repoPath undefined」
6. **跨父目录多仓 case**：用户主动选 2 个不在同一父目录的仓、看 commonParent 是不是算到 `/` 或 `~`、SDK Run 是否能起（按设计宽松）

##### 补 V0.5.8：artifact 间引用走前端 tab 切换（2026-05-22、上述方案 B 落地）

**背景 / 触发**：

V0.5.7.7 hot-fix 段遗留候选——三 phase prompt 里有约 66 处「01-plan.md」「02-build.md」「03-review.md」裸文件名引用、`looksLikePath`（`src/lib/path-utils.ts`）要求路径含 `/` 才算 path、artifact 渲染时这些文件名只是普通 inline code、点不开。

选方案 B（前端识别 + tab 切换）、不动 prompt——prompt 保持简洁、AI 继续写「01-plan.md §4」就好、渲染层接管识别 + 切 tab。

**改动**：

1. `src/lib/path-utils.ts` 加 `looksLikeArtifactRef(s)`：
   - 正则 `^\d{2}-([a-z]+)\.md$`、匹配后用 `PHASE_IDS`（`src/lib/types.ts`）校验 phaseId 合法性
   - 返 `PhaseId`（让调用方按 phaseId 切 tab）、不返序号——序号会随 workflow 增删 phase 漂移、phaseId 是稳态锚点
   - 长度 cap 50、避免误判超长代码片段
2. `src/components/tasks/artifact-panel.tsx`：
   - `Props` 加可选 `onArtifactRefClick?: (phaseId: PhaseId) => void`
   - `buildMarkdownComponents` 接收同名参数、`code` 渲染时**优先** `looksLikeArtifactRef`、命中 + 回调存在 → 渲染成可点 `<button>`（蓝色 + hover 下划线、跟 cursor:// 链接视觉同款）、`onClick` 调回调
   - 不命中再走原 `looksLikePath` 分支（保留 cursor:// deep link 跳转）
3. `src/app/tasks/[id]/page.tsx`：`<ArtifactPanel onArtifactRefClick={setActivePhase} />` 一行接通

**收益**：

- 用户看 review artifact 里写「详见 `01-plan.md` §4」直接点过去、跳到同 task 的 plan tab、不需要手动切顶部 phase 切换条
- prompt 维持简洁（不引入 `data/tasks/{{taskId}}/artifacts/` 这种又长又丑的路径）、AI 写起来心智负担不变
- 实现成本低（path-utils +30 行 helper / artifact-panel +15 行渲染分支 / page +1 行 prop 传递）、风险窄
- 跟现有 `looksLikePath` + cursor:// 跳转互补——一个识别同 task 内 artifact、一个识别仓库内文件路径、各管一段、不冲突

**边界**：

- 切到 `pending` 状态的 phase tab（例如在 build artifact 里点 `03-review.md`、但 review 还没跑）→ `ArtifactPanel` 已有「该 phase 还未启动」占位、自动兜底、无需特殊处理
- 没传 `onArtifactRefClick` 的纯展示场景 → artifact ref 退化成普通 inline code、不可点、不报错
- 未来 workflow 加新 phase（如 `deploy`）→ 只需要 `PHASE_IDS` 加一项、`looksLikeArtifactRef` 自动识别、无需改 `path-utils` 正则

**单文件改动**：`src/lib/path-utils.ts` + `src/components/tasks/artifact-panel.tsx` + `src/app/tasks/[id]/page.tsx` + `docs/HANDOFF.md`、`pnpm typecheck` ✓ / `pnpm lint` ✓。

**V0.5.8 待办（接力 AI / 用户实测）**：

1. **可点测**：起 task 跑完 review、看 review artifact 里 `01-plan.md` / `02-build.md` 引用是否渲染成蓝色按钮、点击切到对应 tab
2. **样式校验**：button hover 是否带下划线、跟 cursor:// 路径链接视觉同款
3. **prompt 里漏 backtick 的 case**：如果 prompt 写 `01-plan.md`（无反引号）、不会被 react-markdown 当 inline code 渲染、识别不到——`grep '0[123]-(plan|build|review)\.md' prompts/` 看是否所有引用都加了反引号、没加的补一下


### V0.5.7：统一推进入口（合并继续监听 + 重启 workflow、解 ENHANCE_YOUR_CALM 死局、2026-05-20 中午）

V0.5.6.5 跑下一份 plan 时、用户在 build phase 后 wait-ack 长连接断、点「继续监听」→ Cursor backend 返 `NGHTTP2_ENHANCE_YOUR_CALM`（HTTP/2 错误码 0xb、服务端要求降速、典型场景是 agent 在 backend 已被清理）。`/resume-waiting` 路由抛 `agent run status=error`、task=failed。

**死局**：之前的 UI 只有两个按钮 ——「继续监听」（Agent.resume）和「重启 workflow」（Agent.create 从 plan 头）。resume 路径死、剩下唯一可走的「重启 workflow」会从 plan 重头跑、**已经写完的 plan / build artifact 被覆盖**——用户原话「重启只能从第一步开始」。

#### 1. 用户拍板：方案 D（一按钮 + 智能 dialog）

| 旧 | 新（V0.5.7） |
|---|---|
| 两个按钮：「继续监听」+ 「重启 workflow」（用户视角技术细节） | 一个按钮：「推进」、打开 AdvanceDialog 让用户选 mode |
| 「重启 workflow」固定从 plan 头 | dialog 内三选项：resume / fork from phase / restart from plan |
| `/resume-waiting` 独立路由 | 合并到 `/start-workflow`（body 加 `mode + fromPhase`、向后兼容 mode 缺省 = restart） |
| resume 失败抛错、task=failed、用户手动 | plan-runner catch 块检测 `NGHTTP2_ENHANCE_YOUR_CALM` / `Stream closed`、自动降级 fork（fromPhase=currentPhase）、用户视角一次推进就能续走 |

#### 2. 三种推进模式（mode）

| mode | 后端动作 | 适用场景 | 成本 |
|---|---|---|---|
| `resume` | `Agent.resume(lastAgentId)` + send 续接 prompt、保留对话历史 | wait-ack 长连接刚断、agent 在 backend 仍活着 | +1 send 配额 |
| `fork` | `Agent.create` 新 agent + super-prompt 顶部 fork banner、从 `fromPhase` 起跑、上游 artifact 复用 | 原 agent 已死、想从指定 phase 续走（默认 = 下一未 ack）/ 测试新模型 | +1 send 配额 |
| `restart` | `Agent.create` 新 agent 从 plan 完全重跑、**覆盖现有 artifact** | 改 prompt 大改动后想看一遍纯净重跑 | +1 send 配额 |

#### 3. resume 自动降级 fork（plan-runner catch 块）

```ts
// plan-runner.ts catch 块
const isEnhanceYourCalm = message.includes("NGHTTP2_ENHANCE_YOUR_CALM") ||
                          causeMessage.includes("NGHTTP2_ENHANCE_YOUR_CALM");
const isStreamClosed = causeMessage.includes("Stream closed") ||
                       causeMessage.includes("ERR_HTTP2_STREAM_ERROR");
const shouldFallbackFork = isResume && (isEnhanceYourCalm || isStreamClosed);

if (shouldFallbackFork) {
  // 不写 task=failed、不发 done 事件——保 SSE 流开着
  await writeEventAndPublish(task.id, {
    kind: "info",
    text: "原 agent 在 Cursor backend 已被清理（NGHTTP2_ENHANCE_YOUR_CALM）\n自动降级为「起新 agent 从当前 phase 接力」",
  });
  fallbackFork = { fromPhase: task.currentPhase };
}
// finally 块末尾 setTimeout 0 → runPlanWorkflow({ fork: { fromPhase } })
```

#### 4. 改动文件清单

| 文件 | 改动 |
|---|---|
| `src/app/api/tasks/[id]/start-workflow/route.ts` | 重写。body 加 `mode + fromPhase` 入参、内部按 mode 分发：resume → 拼 resumePrompt + Agent.resume；fork → runPlanWorkflow({ fork })；restart → 老路径。`mode=resume` 缺 lastAgentId 时自动降级 fork（fromPhase=currentPhase）；**isPlanRunning + task.status 是终态（draft/failed/completed）→ stale state、调 `forceClearStaleRunnerState` 自愈**（避免「点启动按钮无反应」） |
| `src/app/api/tasks/[id]/resume-waiting/route.ts` | **删**（V0.5.7 合并到 /start-workflow） |
| `src/lib/server/plan-runner.ts` | catch 块加 ENHANCE_YOUR_CALM / Stream closed 检测、isResume 命中时不写 failed 改写 info 提示降级、finally 末尾 setTimeout 0 调度 runPlanWorkflow({ fork })；fallbackFork 局部 state；**新加 export `forceClearStaleRunnerState(taskId)`**：暴力 delete runningPlans + forkPendingTasks entry、给 start-workflow 路由清 stale in-memory state 用；注释里 /resume-waiting 字样同步刷成 /start-workflow（mode=resume）；早退提示文案「重启 workflow」改「推进」 |
| `src/lib/task-store.ts` | startWorkflow 加 options（mode + fromPhase）参数；删 resumeWaiting；新加 `StartWorkflowMode` 类型 export |
| `src/components/tasks/advance-dialog.tsx` | **新建**。3 个 ChoiceButton（resume / fork / restart）+ fork 选项内嵌 phase chip 切换；默认值智能：resume 可用且非 draft → 默认 resume；其它 → fork；fromPhase 默认 = inferNextUnackedPhase(task) |
| `src/app/tasks/[id]/page.tsx` | 删「继续监听」按钮 + handleResumeWaiting + canResume + startLabel；加 advanceDialogOpen state + handleAdvance(mode, fromPhase) + handleAdvanceClick（draft 直接 restart、其它弹 dialog）；JSX 末尾挂 `<AdvanceDialog />`；删 useDialog import（不再用 confirm） |
| `src/lib/types.ts` | 加 `PHASE_IDS` 运行时数组（给 fromPhase 校验用）；lastAgentId 注释刷成「/start-workflow（V0.5.7 mode=resume）」 |
| 注释扫尾 | `src/lib/server/chat-mcp.ts` + `src/hooks/use-task-watch.ts` + `src/lib/server/task-fs.ts` + `src/app/api/tasks/[id]/wait-ack/route.ts` 4 个文件 6 处「/resume-waiting」 / 「继续监听」 / 「重启 workflow」字样同步刷 |

`pnpm typecheck` ✓ / `pnpm lint` ✓ 双绿。

#### 5. UX 流程对照（用户视角）

**旧 V0.5.6.x（用户原话「重启只能从第一步开始」）**：
```
wait-ack 断 → task=failed → 看到「继续监听」+ 「重启 workflow」两个按钮
  ├ 点「继续监听」→ resume → backend 拒 → 死局
  └ 点「重启 workflow」→ 从 plan 重跑 → 覆盖现有 artifact
```

**新 V0.5.7**：
```
wait-ack 断 → task=failed → 看到一个「推进」按钮
  └ 点「推进」→ AdvanceDialog 三选一：
       (•) 让原 agent 继续推进（默认、推荐）
            └ 后端 resume；失败 → 自动降级 fork(fromPhase=当前 phase)
       ( ) 从指定 phase 重启
            └ phase chip 切换（默认 = 下一未 ack）、上游 artifact 复用
       ( ) 从头完全重跑（覆盖现有 artifact）
```

##### 补丁：fork 时 reset 下游 phase（V0.5.7、2026-05-20 下午）

**bug**：fork 到 build 重启后、UI 上 review 还是「待确认」——因为 fork 路径只 patch `fromPhase` 自身、没碰下游 phase、`review` 上一轮 agent 留下的 `awaiting_ack` 状态没被清掉。

**修**：`plan-runner.ts` 的 `isFork` 分支里、在 patch `fromPhase` 为 running **之前**、先把 `fromPhase` 之后的所有 phase 全部 reset 为 pending：

```ts
const fromIdx = workflowDef.phases.indexOf(fork!.fromPhase);
const downstreamPhases = workflowDef.phases.slice(fromIdx + 1);
for (const pid of downstreamPhases) {
  await patchPhase(task.id, { phaseId: pid, status: "pending" });
}
```

这样 fork build 后 UI 显示 plan=ack / build=running / review=pending、跟实际进度对齐。

##### 补丁 V0.5.7.1：fork reason textarea + fix mode 提示（2026-05-20 下午）

**问题**（用户提）：方案再细、build 总会有 bug；fork 「从 build 重启」时、上一轮代码已经在仓库 / 上一轮 02-build.md 已经在硬盘、AI 会不会傻乎乎 **rewrite** 已有产物？

**当前实现现状**：
- forkBanner 只说「**上游 phase** 的 artifact 别重做」、**没说当前 phase 也可能有上一轮产物、要当成 fix 模式增量改**
- `fork.reason` 字段在路由里写死「用户主动 fork 从 phase X 重启」、用户根本没机会写具体「修什么 bug」

**改进（V0.5.7.1）**：

1. **AdvanceDialog 的 fork 选项加 textarea**：用户选「从某 phase 重启」时下面出一个 textarea「这次主要想修什么？（bug 描述、可留空、AI 会自己看 git diff）」
   - 用户填了 → 透传到后端、forkBanner 拼上「**本次 reason（用户描述要修的点）：xxx**」
   - 用户留空 → 默认 reason「用户主动 fork 从 phase X 重启」（兼容老路径）

2. **forkBanner 加 fix mode 判定段**：让 AI 自己 read 一下「当前 phase 的 artifact 路径」、然后按条件分支：
   - **如果 artifact 存在且非空** → fix 模式、read 旧 artifact + 跑 git diff（build 特别提醒）、**不要 rewrite、按 reason 增量改、用 `edit` 而非 `write`**
   - **如果 artifact 不存在** → 上一轮没跑到、按 phase 指令正常做

3. **数据流**：
   ```
   AdvanceDialog (用户填 reason) →
     task-store.startWorkflow({ reason }) →
       /api/tasks/[id]/start-workflow (body.reason) →
         runPlanWorkflow({ fork: { fromPhase, reason: "用户主动 fork 从 X 重启、想修：<用户填的>" } }) →
           buildSuperPrompt → forkBanner 拼到 super-prompt 顶部
   ```

4. **理想工作流（用户跑出 bug 后）**：
   ```
   跑代码 → 发现 bug A B C → 回 task 详情点「推进」→
     dialog 选「从 build 重启」+ textarea 填 "A B C" →
   AI fork build 起、read 旧 02-build.md + 跑 git diff、按 A B C 定向 edit、不 rewrite →
   ack → 再跑 verify → 还有 bug 继续 fork、直到干净 → ack 进 review
   ```

**关键代码改动**：
- `src/lib/task-store.ts` `StartWorkflowOptions` 加 `reason?: string`
- `src/app/api/tasks/[id]/start-workflow/route.ts` `PostBody.reason`、fork 分支拼 `finalReason`
- `src/components/tasks/advance-dialog.tsx` fork 选项展开后追加 `<Textarea>` + `onSubmit` 增加 `reason` 参数
- `src/app/tasks/[id]/page.tsx` `handleAdvance` 增加 `reason` 参数、透传给 `startWorkflow`
- `src/lib/server/plan-runner.ts` forkBanner 增加「关于本次 \`${fromPhase}\` phase（fix 模式判定）」段、build 特别提示跑 git diff、按 reason 是否填了分两种引导措辞

##### 补丁 V0.5.7.2：修改记录段 + 禁用内部技术词 + Task 完成情况同名段修正（2026-05-21 下午）

**问题**（用户提）：用户跑 V0.5.7.1 fix mode 联测、看到 AI 修完 bug 后在 `02-build.md` 顶部自行加了一段 `## Fork 修复（build phase 重启）`、底下挂多条 `revise: <标题>` + 「改动 / 内容」自由格式。用户原话：

> 「Fork 修复这个是什么意思、没太懂。可以去掉。其它的按你想得来吧、规范下。保证规范、简洁」

**根因分析**：

| 层 | 现状 | 问题 |
|---|---|---|
| `prompts/phase-2-build.md:113` | 只写「改完更新 02-build.md」、没规定写在哪、什么格式 | AI 自由发挥成顶置 `## Fork 修复` + `revise: xxx` |
| `prompts/phase-2-build.md` 骨架 | 没预留「fix log 段」 | AI 自己造段名 |
| `src/lib/server/plan-runner.ts` fix mode 第 5 条 | 「edit 而非 write、追加 / 修正局部」泛泛、没指明追加到哪 | AI 顶置造段 |
| 用户视角 | artifact 出现「Fork」「revise」等内部技术词、看不懂 | artifact 是给用户和 review agent 看的、不该有内部黑话 |

**额外发现**：`phase-2-build.md` 骨架里 line 129 和 line 170 都叫 `## Task 完成情况`、是 V0.5.5 删除「验收对照」表时遗留的重名 bug——line 170 实际语义是「验收对照」表、本次顺手修正。

**修法**：

1. **`prompts/phase-2-build.md` 骨架加 `## 修改记录` 段**（位置：`## 验收对照` 之后、`## 给用户的交接` 之前）：
   - 只有用户反馈触发修正才写本段、初次 happy path build 不写（整段省略）
   - 用「### 修改 N」三级标题 + 三字段（用户反馈 / 改动文件 / 概要）
   - ⛔ 严禁新建顶层标题（「## Fork 修复」「## Revise」「## 重启修复」等）
   - ⛔ 严禁出现「fork」「revise」「再聊聊」等内部技术词
   - ⛔ 严禁复述「Task 完成情况」「改动文件清单」段
2. **`prompts/phase-2-build.md` line 113 revise 处理段**改成显式指明「A 路径改完代码后用 edit 把本轮修正追加到 02-build.md 的 ## 修改记录 段末尾、按骨架格式」
3. **`src/lib/server/plan-runner.ts` fix mode 第 5 条按 phase 分流**：
   - `build` → 追加到 `## 修改记录` 段末尾、明示 3 禁
   - `plan` → 内联 `> ✅ 已确认：xxx` 留痕（参考 phase-1-plan §1 顶部规则）
   - `review` → 追加到 `## 修改记录` 段末尾（V0.5.7.4 统一规则、跟 build 同套）
   - 拆出第 6 条「写完调用 wait_for_user 让用户验收」、独立步骤更清晰
4. **`prompts/phase-2-build.md` line 170 `## Task 完成情况` 改成 `## 验收对照`**——修正 V0.5.5 删表时遗留的同名段 bug

**改动文件清单**（3 文件、净 +35/-7 行）：

| 文件 | 改动 |
|---|---|
| `prompts/phase-2-build.md` | 骨架加 `## 修改记录` 段 + 4 条禁律；line 113 revise 处理改成显式指向 ## 修改记录；line 170 `## Task 完成情况` → `## 验收对照` |
| `src/lib/server/plan-runner.ts` | forkBanner fix mode 第 5 条按 phase 分流、build 明示 ## 修改记录 + 3 禁、plan/review 内联留痕；拆出第 6 条 wait_for_user |
| `docs/HANDOFF.md` | 加本节 |

`pnpm typecheck` ✓ / `pnpm lint` ✓ 双绿。

**关键决策记录**：

| 决策点 | 用户拍板 | 备选 / 否决理由 |
|---|---|---|
| fix log 写不写 artifact | **写**（保留 V0.5.7.1 设计） | 否决「只动代码不写 log、靠 git log/diff 留痕」——artifact 是 review agent 读 build 的唯一入口、fix 不留痕 review 看不到上下文 |
| fix log 段位置 | **artifact 末尾** | 否决顶置——artifact 主体是「本次 build 报告」、fix log 是次要历史、不该挤掉主体 |
| 段名 | **「修改记录」**（中文、无技术词、用户拍板） | 否决「Fix 历史」「Revise 历史」「调整记录」——artifact 给用户读、不出现技术词；「修改」比「调整」更直白 |
| 一致性范围 | **plan / build / review 三 phase 都改**（fix mode 提示按 phase 分流） | 否决「只改 build」——三 phase 都可能 fork 修复、都需要规范、但段名只 build 强制（plan / review 用既有内联机制） |

**V0.5.7.2 待办（用户测试）**：

- **build 修改记录段格式测**：跑一道 task 到 build ack、点「再聊聊」反馈一个 bug、看 AI 是否：
  1. 不再造「## Fork 修复」顶层标题
  2. 把修正追加到 `## 修改记录` 段末尾、用「### 修改 1」三级标题
  3. 三字段（用户反馈 / 改动文件 / 概要）齐全
  4. artifact 里不出现「fork」「revise」「再聊聊」字样
  5. **不在 task 子条里塞「revise / 修复」子字段**（V0.5.7.3 补、`## Task 完成情况` 顶部加约束）
- **fork build 重启同测**：从 build 重启 + textarea 填 reason、看 AI 写「修改记录」格式是否一致（不是另起一段「## 重启修复」）

##### 补 V0.5.7.3：Task 完成情况字段禁塞 revise 子字段（2026-05-21 下午、V0.5.7.2 联测时补）

V0.5.7.2 改完用户跑了一道 task、回看 02-build.md 发现 fix log 被 AI 拆成两处写：
- 顶部「## Fork 修复（build phase 重启）」段下 10+ 条 `### revise:`（V0.5.7.2 已修）
- `## Task 完成情况` 段下 Task 1 / Task 4 子条**字段里又塞了一行「**revise 修复**：xxx」/ 14 条 `revise:`**（V0.5.7.2 没覆盖）

**根因**：V0.5.7.2 只在 `## 修改记录` 段说「不要复述已有内容」、但没在反向（`## Task 完成情况` 段）说「你这段不准接 revise 子字段」——AI 看 `## Task 完成情况` 字段宽松、把 fix log 当 task 子内容追加进去了。

**修法**：`prompts/phase-2-build.md` 02-build.md 骨架里 `## Task 完成情况` 顶部加一段：

```markdown
> 本段仅记 task 初稿做的事（4 个字段：改动文件 / 关键实现 / 偏离 plan / 局部校验）。
> ⛔ 后续用户反馈触发的修正一律汇到末尾 `## 修改记录` 段、**不要在 task 子条里塞「revise」「revise 修复」「修复」「修正」「补丁」之类的子字段**——这是初稿段、不是 fix 段。
> 反例：「### Task 4：xxx」下面加一行「**revise 修复**：xxx」——禁止；该信息挪到 `## 修改记录` 段下「### 修改 N」三级标题里。
```

**单文件改动**：仅 `prompts/phase-2-build.md`、`pnpm typecheck` ✓ / `pnpm lint` ✓。
- **plan / review fix mode 内联测**：分别从 plan / review fork 重启、看 AI 是否用 `> ✅ 已确认：xxx` 内联、不新建顶层标题
- **同名段修正测**：起新 task 跑完 build、看 02-build.md 顶部是不是「## 验收对照」（不再是「## Task 完成情况」重名）

##### 补 V0.5.7.4：review artifact 风格对齐 plan / build（2026-05-21 下午、用户实测复核交付后提的）

V0.5.7.2 / V0.5.7.3 把 build 段 fix log 规范化后、用户跑了一道 task 到 review、生成出 03-review.md、当面反馈「**这跟 01-plan.md / 02-build.md 格格不入**」。具体观感问题：

- 标题写「`# Review · <story title>`」——中英混排「Review」、跟 plan「`# 方案：xxx`」/ build「`# 实施日志：xxx`」（中文冒号开头）不齐
- 段落编号「`## 一、整体一致性总评` / `## 二、差异分类对照` / `## 三、跟飞书需求对照` / `## 四、交付信息`」——plan / build 都没用中文数字 + 顿号、看起来像两份文档
- 「二、差异分类对照」下挂 4 个 `### 2.1` / `### 2.2` / `### 2.3` / `### 2.4`、外层多一层抽象——plan / build 都是扁平 `##` 直接出顶层段
- fix log 留痕规则跟 build 不一致——V0.5.7.2 给 build 加了 `## 修改记录` 段、review 还在用「`## 二、差异分类对照` 内联 patch + `> ✅ 已确认：xxx`」、两套规则、回看时混乱
- artifact 开头如果带 frontmatter / yaml 头（V0.5.5 起 plan / build 都不带），review 没明文禁、AI 可能补加

**修法**：`prompts/phase-3-review.md` 骨架 + 引用整段重写、`src/lib/server/plan-runner.ts` review fix 提示对齐。

骨架变动总览：

| 段 | V0.5.7.3 之前 | V0.5.7.4 之后 |
|---|---|---|
| 主标题 | `# Review · <story title>` | `# 复核交付：<story title>` |
| 整体一致性 | `## 一、整体一致性总评` | `## 总评` |
| 差异 4 大类 | `## 二、差异分类对照` > `### 2.1/2.2/2.3/2.4` | 拍扁为 4 个独立顶层段：`## 范围扩张` / `## 范围收缩` / `## 实现偏差`（含 `### 偏差 N`）/ `## 未完成` |
| 飞书对照 | `## 三、跟飞书需求对照` | `## 跟飞书需求对照` |
| 交付信息 | `## 四、交付信息（用户复制走）` > `### 4.1/4.2/4.3/4.4` | `## 交付信息（用户复制走）` > `### Commit message 草稿` / `### PR title + body 草稿` / `### 飞书评论草稿（给 PM / 测试看）` / `### 自测 checklist`（无序号） |
| 修改记录 | 无、fix log 内联在「二、差异分类对照」 | **新增 `## 修改记录` 段**、跟 build 同套规则（`### 修改 N` + 「用户反馈 / 影响位置 / 概要」三字段） |
| 约束 | 没明文禁 frontmatter | **新加「严禁写 frontmatter / yaml 头」约束**（§5 严格约束） |

prompt 引用调整：

- 执行步骤标号 §1 ~ §5 全部刷新、跟新骨架对齐
- 「§5 产出交付信息」下子段 §5.1 ~ §5.4 保留、对应骨架里 4 个 `###` 段
- fix mode revise 处理（line 200）：从「内联在『二、差异分类对照』对应分类下」→「**用 `edit` 把本轮修正追加到 03-review.md 的 `## 修改记录` 段末尾**、按骨架「### 修改 N」+ 三字段」
- 「几条要点」段 7 条要点全部刷新引用（如「§4 交付信息」→「交付信息」段；「五、用户决策项」之类历史残留也清掉）

`plan-runner.ts` 同步改动（V0.5.7.2 改过一版「review 分支用内联留痕」、V0.5.7.4 改成「跟 build 同套、追加到 `## 修改记录`」）：

```ts
fork.fromPhase === "review"
  ? `  5. 改完代码 / 描述后**用 \`edit\` 把本轮修正追加到 03-review.md 的 \`## 修改记录\` 段末尾**（按 phase-3-review 骨架里「### 修改 N」三级标题 + 「用户反馈 / 影响位置 / 概要」三字段格式）。\n     ⛔ **严禁新建顶层标题**（如「## Fork 修复」「## Revise」「## 重启修复」），所有 fix log 都汇聚在 \`## 修改记录\` 段下、不要散在「实现偏差」「未完成」等正文章节里。\n     ⛔ **严禁在 artifact 里出现「fork」「revise」「再聊聊」等内部技术词**——artifact 是给用户看的、用「用户反馈」「本次修改」等中文表述。`
```

附带小修：

- 骨架里 commit msg 草稿那段 ` ``` ` 之前是裸三反引号、嵌套在外层 ` ```markdown ` 块里、markdown 渲染会撞、已转义为 `\`\`\``（V0.5.7.4 之前的纯小问题、顺手清掉）

**两文件改动**：`prompts/phase-3-review.md` + `src/lib/server/plan-runner.ts`、`pnpm typecheck` ✓ / `pnpm lint` ✓。

**V0.5.7.4 待办（用户实测）**：
1. **review 风格视觉对照**：起新 task 跑到 review、看 03-review.md 标题 / 段层级是否跟 01-plan.md / 02-build.md 视觉一致
2. **review fix mode 试**：从 review fork 重启 + textarea 填一两条假反馈、看 AI 是否把修正追加到 `## 修改记录` 而不是新建顶层「## Fork 修复」 / 「## Revise」
3. **frontmatter 禁项试**：观察新跑的 03-review.md 头部是否还出现 `---phase: review---` / `task_id:` / `generated_at:` 之类 yaml 块（V0.5.5 起 plan / build 都没了、review 之前缺这条明文）

##### 补 V0.5.7.5：review 段精简——4 类差异 → 三类、未完成段定义收紧、删跨角色项 + 飞书评论草稿（2026-05-21 下午、V0.5.7.4 联测后用户拍板）

V0.5.7.4 跑出来一份 03-review.md（`data/tasks/t_1779244321203_8i29s8` 那个补升任务）、虽然骨架对齐了 plan / build、但用户实测细看后提了三个产品层问题：

**问题 1：「未完成」段塞了非 task 的东西**

V0.5.7.4 那份 artifact 的「未完成」段塞了两行：
- 「跟进页橙色任务类型中文标签」——其实**前端已经做完了 `recordData.taskType` 写入、依赖后端 query_type 配置**、不是 task 未完成
- 「全量 yarn build:dev」——其实是**校验环境缺 OSS 密钥**、是 02-build.md「全量校验」该写的事、不是 plan task 未做完

**根因**：`prompts/phase-3-review.md` §3.4 + 骨架 `## 未完成` 段定义太宽（「02-build.md 标 ✗ 失败 / ⚠ 部分 / 完全没提」）、AI 看到 02-build.md 任意「没全 pass」就抓进来、抓到 校验环境 / 外部依赖 / 跨仓库 这些噪声。

**问题 2：飞书需求对照表塞了跨角色项**

V0.5.7.4 那份 artifact 末尾出现「数仓 / iOS 端改造 / story 跨角色 / ❌ 不在本仓库范围」这条记录。用户视角是「我做前端、数仓 / iOS 不关我事」、噪声。

**根因**：`prompts/phase-3-review.md` §4 + 骨架明文要求列跨角色项（「V0.4 multi-role 时代设计、给用户看 story 全景」）、跟用户实际诉求（「我只关心我做的部分」）错位。

**问题 3：review 整体偏重、调试期想精简**

V0.5.7.4 骨架顶层 7 段：总评 / 范围扩张 / 范围收缩 / 实现偏差 / 未完成 / 跟飞书对照 / 交付信息 + 修改记录。对比 01-plan.md（6 段）、02-build.md（4 段）确实重。

**修法（V0.5.7.5 一次性做完）**：

| 改动 | 修法 | 影响段 |
|---|---|---|
| **顶层段合并** | 「## 范围扩张」+「## 范围收缩」→ **`## 范围偏离`**（一张表、用「类型 = 扩张 / 收缩」字段标）| §3.1 + 骨架 |
| **段重命名 + 定义收紧** | `## 未完成` → `## 未完成 task`、明文「**只列 plan §5 拆分里贴了名、但 build 没做完的 task**」+ ⛔ 三禁项（不收 校验环境 / 外部依赖 / 本仓库以外）| §3.3 + 骨架 |
| **跨角色项删除** | 「跟飞书需求对照」段去「不在本仓库范围 / 跨角色 / 后端 / 测试」项、明文「只列跟本仓库 + 本 role 相关的需求项」| §4 + 骨架 |
| **交付信息删 1 项** | `### 飞书评论草稿（给 PM / 测试看）` 子项整段删——over-design、commit msg 已能给 PM 当沟通材料、用户实测不发飞书评论 | §5 子段编号 5.1~5.4 → 5.1~5.3、骨架表也同步 |
| **文案一致化** | 全文「4 类差异 / 四类差异」→「三类差异」；「飞书评论草稿」从「输出」「几条要点」「交付信息」段的描述里全删；「范围扩张 / 范围收缩」表段标题去除、改为「范围偏离」 | 全文 |
| **修改记录段同步** | 「严禁复述」清单里「范围扩张 / 范围收缩」→「范围偏离」；其它无影响 | 骨架 ## 修改记录 |

最终顶层段：**6 段**（总评 / 范围偏离 / 实现偏差 / 未完成 task / 跟飞书需求对照 / 交付信息 + 默认隐的修改记录）、跟 plan（6 段）持平、跟 build（4 段）仍重 1~2 段、但 review 本身有 4 类差异 + 飞书对照 + 交付 三大职责、6 段已是不可再压。

**单文件改动**：仅 `prompts/phase-3-review.md`、`pnpm typecheck` ✓ / `pnpm lint` ✓。

**V0.5.7.5 待办（用户实测）**：
1. **range 偏离表试**：起新 task 跑到 review、看「范围扩张」「范围收缩」是否真的合并成「范围偏离」单表 + 类型列
2. **未完成 task 段试**：故意做一道 task 让 build 校验环境出问题 + 留个 plan task 没做、看 review 是否只把后者收进「未完成 task」、前者归「总评」build 校验状态
3. **跨角色项消失试**：找一道飞书 story 涉及前端 + 后端 + 测试的、看 review「跟飞书对照」是否只列前端那些、后端 / 测试不出现
4. **飞书评论草稿消失试**：「交付信息」段是否只有 3 个子段：Commit message / PR title+body / 自测 checklist

##### 补 V0.5.7.6：自测 checklist 精简 + 实施位置 path 完整性（2026-05-21 下午、V0.5.7.5 重跑后即时反馈连发）

V0.5.7.5 改完用户立刻重跑了一道 review、拿到的 03-review.md 暴露 **3 个问题**、本节一次性收：

**问题 1：「自测 checklist」段塞前置步骤**

原文：
```
- [ ] 启动 dev：`yarn local`（https://localhost:8877/）
- [ ] 访问 ...
```

「启动 dev」是「跑测试的前提」、不是「测试本身」、PR reviewer 默认会做、写了是废话。

**问题 2：AI 凭空编命令 / 端口**

用户的项目实际跑在 `8080`、AI 没去 read package.json / README 拿真端口、脑补成 `8877`。这是 hallucination、用户视角直接踩雷。

**问题 3：「实施位置」简写文件名 → 前端识别不出 path 链接**

03-review.md「跟飞书需求对照」表的「实施位置」列里、AI 部分写了完整路径、部分简写了纯文件名（如 `recordModal.vue:2189-2221`）。

`src/lib/path-utils.ts: looksLikePath` 启发式判路径要求字符串**含 `/`**、纯文件名识别不出来、用户在 artifact 看到的是死字符串、不能点跳 Cursor。

**根因综合**：

1. §5.3 自测 checklist 段的指导原文「优先列『能自动验的』：启动 dev / 访问 URL / 点按钮 / 看结果」——把「启动 dev」明文列为「优先列」、AI 老实跟单
2. §5.3 没明文要求 AI 自测 step 出现命令 / 端口 / URL 时先 `read` 拿真值、AI 容易凭空编
3. §4 「跟飞书需求做对照」段对 path 写法只说「`path:lineRange` 引用」、没明文「必须从仓库根的完整相对路径起手」

**修法（单文件 + 接力反思）**：

`prompts/phase-3-review.md` 三处改动 + 复杂度自查：

| 段 | 改动 |
|---|---|
| `§5.3 自测 checklist` 段 | 4 条 bullet（净增 1）取代原本「不限 / 优先列启动 dev / 不列回归矩阵」3 条。**第一稿 V0.5.7.6 改了 9 条 bullet、用户反问「没增加复杂度吧」、立即精简到 4 条**（净增 1）：「功能验证 step / 不写前置环境 / 写命令前先 read 拿真值 / 不列回归矩阵」 |
| 骨架自测 checklist 示例 | 删「- [ ] 启动 dev server：`pnpm dev`」那一行、第一行直接是「- [ ] 访问 /users/list」 |
| `§4 跟飞书需求做对照` 段 | 加一段 path 完整性约束 + ✅/❌ 对照（`apps/.../recordModal.vue:2189` 对、`recordModal.vue:2189` 错）、附前端 `looksLikePath` 识别原理 |

**接力反思**：V0.5.7.6 第一稿改了 9 个 bullet、用户立刻问「没增加复杂度吧」——这是 prompt 维护过程中的一个长期教训：**新约束往往用「⛔ 三条子 bullet 展开」的形态写、复杂度叠加快**。后续改 prompt 时硬规则：**单次增量 ≤ 3 行、不展开 ⛔ 三层 bullet、能 fold 成单行就 fold**。

**单文件改动**：仅 `prompts/phase-3-review.md` + `docs/HANDOFF.md`、`pnpm typecheck` ✓ / `pnpm lint` ✓。

**V0.5.7.6 待办（用户实测）**：

1. **「启动 dev」消失试**：自测 checklist 第一项是不是直接「访问 xxx」、不再有「启动 dev」前置
2. **端口准确性试**：让 AI 写需要端口的 checklist step、看 AI 是不是 read package.json / README 拿真端口
3. **path 完整性试**：「实施位置」列每条都从仓库根的完整相对路径起手、前端 markdown 能点链接跳 Cursor

##### 补 V0.5.7.7：跨 phase 共享规范抽离到 `prompts/_shared.md`（2026-05-21 晚、架构 review 推动）

**背景 / 触发**：

用户跑完 V0.5.7.6 后让 AI 站 P8 架构视角 review 一遍 plan / build / review 三 phase 的 prompt 设计、本 AI 抓出几条结构性债：

1. **跨 phase 重复约束**：以下 4 条规则在 3 个 phase prompt 里各写了一遍（写法略有出入、改一处忘改另一处）：
   - artifact 写入工具用法（`write` 创建 / `edit` 改、首次写 `read` artifact-writer skill）
   - artifact 顶部禁 frontmatter（V0.5.5 起约束）
   - path 完整路径写法（V0.5.6.3 / V0.5.6.4 加严、V0.5.7.6 在 review 又加一遍）
   - `## 修改记录` 段格式 + 内部技术词禁项（V0.5.7.2 / V0.5.7.4 在 build / review 各加了一份「⛔ 三条子 bullet」）
2. **典型 bug**：V0.5.7.6 第一稿在 review prompt 加了 9 个 ⛔ bullet 防 AI 编命令 / 端口、用户立刻反问「没增加复杂度吧」——本质是 prompt 复杂度被「跨 phase 重复 + 历史注释 + 反例展开」叠了 3 倍。
3. **debt 量化**：plan 429 行 / build 245 行 / review 390 行、其中约 25-30% 是跨 phase 通用约束的重复。

**改动**：

抽 4 类通用约束到新文件 `prompts/_shared.md`（118 行）、`plan-runner.ts` 在 `buildSuperPrompt()` 里把它拼到「各 phase 详细 prompt」段之前。各 phase prompt 删重复段、只保留 phase 特有约束 + 一行「见 super-prompt 跨 phase 共享规范 §X」reference。

`prompts/_shared.md` 涵盖：

| § | 内容 |
|---|---|
| §1 artifact 写入工具 | `write` 创建 / `edit` 改、首次写前 read `artifact-writer` skill |
| §2 artifact 顶部格式 | 三 phase 都直接 `# 标题` 起头、不带 frontmatter |
| §3 path 完整路径写法 | 从 `{{repoPath}}` 起算、已知行号写 `path:line` 、同文件多次出现都写完整路径、不写绝对路径（带 ✅ / ❌ 反例） |
| §4 内部技术词禁项 | `fork` / `revise` / `[PHASE_ACK]` / `## Fork 修复` / 「fork 模式」「revise 路径」等 artifact 严禁出现 |
| §5 fix mode 修改记录 | §5.1 build / review 用 `## 修改记录` append；§5.2 plan 用内联 `> ✅ 已确认：...` |
| §6 中文表述 | artifact 全文中文（除代码 / 路径） |
| §7 数字 / 命名一致性自检 | task 计数、业务名词全称、命令 / 端口先 read 拿真值（V0.5.7.6 实测教训纳入） |

各 phase prompt 删的内容：

| 文件 | 删了什么 → 改成 |
|---|---|
| `phase-1-plan.md` | 「artifact-writer skill 详述（6 行）」+「路径硬约束段（27 行 + 反例 + 正例）」→ 引用「跨 phase 共享规范 §1 / §3」单行 reference |
| `phase-2-build.md` | 「artifact-writer 引导」+「写 artifact 的 `write` vs `edit` 详述」+「`## 修改记录` 段 ⛔ 三禁项」+「revise feedback 处的『不要新建顶层标题 / 不要复述 / 不要内部技术词』细节」+ 修正「本 phase 是 workflow 最后一个 phase」错误描述（V0.5 起 review 才是最后一个） → 多处引用 reference |
| `phase-3-review.md` | 「严禁写 frontmatter（§5 严格约束第 5 条）」+「写 03-review.md 段的 artifact-writer 详述」+「revise 处的修改记录格式 + 禁项细节」+「`## 修改记录` 段 ⛔ 三禁项」+「§4 跟飞书需求对照段的 path 完整性 ✅/❌ 示例（已在 _shared §3）」+「§5.3 自测 checklist 里命令 / 端口 read 规则（已在 _shared §7）」 → 多处引用 reference + 顶部加「artifact 通用约束见 super-prompt」 |

`plan-runner.ts` 加的代码（V0.5.7.7 注释标记）：

```typescript
const SHARED_PROMPT_FILE = "_shared.md";

const loadSharedPrompt = async (task: Task): Promise<string> => {
  const fpath = path.join(PROMPTS_DIR, SHARED_PROMPT_FILE);
  try {
    const tpl = await fs.readFile(fpath, "utf-8");
    return fillTemplate(tpl, { repoPath: task.repoPath, taskId: task.id });
  } catch (err) { /* 兜底返提示 */ }
};

// buildSuperPrompt() 中：
const sharedRules = await loadSharedPrompt(task);
// ... 拼装 super-prompt 时把 sharedRules 放在「各 phase 详细 prompt」段之前
```

**收益**：

- **改一处即同步**：以前改 frontmatter 规则要扫 3 个文件、漏一个就出 bug（V0.5.7.X 多次出现）；现在只改 `_shared.md` 一处
- **phase prompt 自身复杂度降低**：plan 429 → 403 行（-26）、build 245 → 214 行（-31）、review 390 → 357 行（-33）
- **新人 / 接力 AI 读懂成本下降**：先看 `_shared.md`（118 行）掌握通用约束、再读 phase prompt 看 phase 特有内容
- **总行数微涨**（1064 → 1092、+28 行）是加「见 super-prompt §X」reference 句的开销、属于可接受的偿还成本

**已知未做（V0.5.8 候选）**：

1. **Action A**：`phase-3-review.md` 的 revise 处理里、「明确指令通常是『改回 plan』『修改 plan 描述』『补做 task N』」与 §1「不动业务代码 / 不动 .git」存在内部冲突——按字面理解 review agent 在 revise 时被允许动 plan / 改代码、但本 phase 又禁止动这些。当前 fork mode 走 phase-2-build / phase-1-plan 接力是 OK 的、但 revise 路径下 review agent 自己动手的边界没收敛。**先记账、等用户实操踩到再修**。
2. **Action C**：phase prompt 里仍残留若干「V0.5.6.3 加」「V0.5.6.4 加严」「V0.5.7.6 实测踩坑」之类历史注释——对当前读者无信息量、靠 git blame 才有意义。暂时保留（删了 prompt 自身可读性反倒下降、靠未来定期清理）。

**单文件改动**：`prompts/_shared.md`（新建）+ `prompts/phase-1-plan.md` + `prompts/phase-2-build.md` + `prompts/phase-3-review.md` + `src/lib/server/plan-runner.ts` + `docs/HANDOFF.md`、`pnpm typecheck` ✓ / `pnpm lint` ✓。

**V0.5.7.7 待办（接力 AI / 用户实测）**：

1. **shared 段在 super-prompt 里的可见性测**：起一个新 task 跑 plan、看 SDK Run 日志里 super-prompt 首部是不是「## 跨 phase 共享规范」段（line 之间 _shared.md 内容）
2. **三 phase 引用 reference 命中测**：跑通 plan + build + review 三 phase、看 artifact 里 frontmatter / path 完整性 / 修改记录格式都遵守
3. **revise 路径回归测**：build / review phase 触发 revise、看 `## 修改记录` 段是不是按 `_shared §5.1` 格式追加

**V0.5.7.7 hot-fix（2026-05-21 晚补、用户实测踩坑）**：

抽完 `_shared.md` 后用户立即重跑了一个旧 task 的 build phase 验证、artifact 里出现 `promoteExpireReason.js`、`studentFollow.vue`、`lookStudentInformation.vue` 这种**纯 basename 改动文件**（前端 `looksLikePath` 不识别、用户看不到可点击链接）。

**第一轮修复**（hot-fix-1）：

原因：`_shared §3` 抽出后只在 `phase-1-plan.md`「改动 / 关键参考」和 `phase-3-review.md`「§4 实施位置」两处加了 reference、**`phase-2-build.md` 没在「Task 完成情况」段加显式 reference**——AI 看到骨架 demo 是 `src/api/sc.ts`（带 `src/`、`looksLikePath` 能识别）、自己写时又脑补「basename 应该也行」、就出问题。

修复：在 `phase-2-build.md` 的 `## Task 完成情况` 段顶部加一段⚠️：「改动文件路径必须写仓库根起算的完整相对路径」+ ✅/❌ 对照 + 「同样适用于改动文件清单表 + 验收对照表 + 修改记录」。

**第二轮深挖**（hot-fix-2、用户 /pua 后 P8 揪头发）：

继续审视后发现 build prompt 骨架自己**违反了 _shared §3**——「## 改动文件清单」表 3 个示例 `src/api/sc.ts` / `src/views/sc/PromoteDialog.vue` / `src/views/sc/list/Toolbar.vue` 虽然带 `src/` 能被 `looksLikePath` 识别、但**不是 monorepo 实际场景**（用户仓库是 `apps/cp-class-advisor-center/src/...`）；「## 验收对照」表更严重、3/4 是裸 basename `selList.vue` / `PromoteDialog.vue` / `recordModal.vue` ❌——AI 看到骨架自己就违反规则、自然会模仿。

修复：build 骨架里**所有**文件路径示例改成 monorepo 完整路径（`apps/cp-class-advisor-center/src/...`）、与用户实际仓库结构对齐。

同时给 `_shared §3` 加：

1. **plan / build / review 三 phase 的反例覆盖**——原本只有 plan 上下文反例（`BackLog.vue` / `home.vue`）、补充 build phase 实测反例（`studentFollow.vue` / `lookStudentInformation.vue` / `promoteExpireReason.js`）和 review phase 反例（`recordModal.vue:2189-2225`）、让 AI 直接看到自己 phase 的踩坑
2. **「前端判路径规则」说明**——直接引用 `src/lib/path-utils.ts:looksLikePath` 实现：「必须含 `/`、且最后一段含 `.` 扩展名——纯文件名 `foo.vue` 因为不含 `/` 直接 fall through 成纯文本」——让 AI 理解为什么要带目录前缀

**总改动**：

- `prompts/_shared.md`：+6 行（反例扩展 + 实现说明）
- `prompts/phase-2-build.md`：+11 行（顶部 ⚠️ + 骨架示例改 monorepo + 「同样适用于」扩展到验收对照）
- `pnpm typecheck` ✓ / `pnpm lint` ✓

**教训纳入 prompt 维护原则**：

1. **离骨架字段越近的约束越被遵守**——LLM 注意力衰减、顶部规则段抽离后必须在每个使用场景的字段附近加 reference、不是「顶部加一条就完事」
2. **骨架 demo 必须模拟用户实际仓库结构**——不要用 generic `src/api/sc.ts`、要用 `apps/<biz-app>/src/api/sc.ts` 这种 monorepo 路径；demo 是 AI 模仿的「正确写法」、demo 偷懒 AI 就跟着偷懒
3. **反例要覆盖每个 phase 的实测踩坑**——_shared 是给三 phase 共用的、反例就要分别给 plan / build / review 上下文、不能只给 plan 的让 build agent 自己脑内迁移

**已知未做（V0.5.8 候选）**：

- ~~**artifact 间互相引用问题**~~ ✅ **V0.5.8 落地、走方案 B**：03-review.md 写「详见 01-plan.md §4」时、`01-plan.md` 是裸文件名不含 `/`、`looksLikePath` 也识别不出（66 处类似引用散在三 phase prompt）。两条修复路径：(A) prompt 侧约束写 `data/tasks/{{taskId}}/artifacts/01-plan.md`——太长太丑；(B) 前端 ArtifactPanel 识别 `0N-xxx.md` 走 task 内 tab 切换、不走 cursor:// deep link——更彻底。


### V0.5.6.x：plan 模板三轮硬约束（2026-05-20 上午、V0.5.6.1 + .2 + .3 合订）

> **HANDOFF 分段约定**（V0.5.6.3 加）：同主题连续小版本（V0.x.y.1 / .2 / .3）写完后**立即合并**到 V0.x.y.x 一段、避免单一改动散段冗余。本节就是 V0.5.6.1 + V0.5.6.2 + V0.5.6.3 三段合订示范。

V0.5.6（ask_user 无次数上限 + 稍后再补充）测完、用户跑了几份真实业务 plan（补升任务改造）、暴露 plan 模板**结构** + **约束** + **agent 自律** 三层问题、连续三轮迭代收敛。

#### 0. 三轮驱动（用户原话精炼）

- **轮 1（.1）**：审 V0.5.6 出来的 plan 时直观反馈
  > 「（§1.1）我总感觉不是很懂是干嘛的、特别是差异类型这一块」
  > 「有差异的、我觉得也应该是 AI 要通过 ask 来问我呀、而不是列在方案上」
- **轮 2（.2）**：跑完 .1 模板后追问
  > 「3.1 和 5 的定位上算重复吗你觉得？」
  > 「3.2 和 3.3 你觉得要不要呢？还有技术决策的定位你觉得够清晰吗？」
- **轮 3（.3）**：再跑 .2 模板、连续发现 3 件 issue
  > 「task 里有些路径没有正确解析、确认下是不是没有给 AI 强调路径的规范」
  > 「这一段是我们的规则要求的吗」（指 agent 把 4 条 ack 备注堆 §1 段尾连一行）
  > 「这字段还有不确定的、还有或的、不行」（指 `promoteStatus（或 isMakeUp 同字段）`）

#### 1. 最终章节结构（V0.5.6.x 后 plan artifact 形态）

| 章节 | 内容要点 |
|---|---|
| **1. 需求理解** | 2-3 段总结 + 顶部 ask_user 留痕方式提示 |
| **2. 业务规则 / 文案 / 状态** | 关键枚举 / 状态机 / 字段；加「不要列」3 条 + PRD 复述反例 |
| **3. 涉及接口（跨后端边界）** | 接口名 / 方法 + 路径 / 来源 3 列；没新接口跳过本段 |
| **4. 关键技术决策（plan ack 用户能拍板的）** | 3 类允许 + 3 类禁止 + 反例 + 正例 |
| **5. Task 拆分（plan ack 的核心审计单元）** | 顶部跨包汇总句 + 路径硬约束（仓库根起算的完整路径）+ 每 task：改动 / 依赖 / 验收点 / 工作量 / 关键参考 |
| **6. 待澄清 / 不确定项** | deferred / 答「你定」按 default 走的 / 跨角色待澄清 |

**砍掉的章节**：§1.1（我的理解 vs 飞书原文）/ §3.1（本仓库改动）/ §3.3（不在本仓库范围）/ §6（上下文冲突已通过 ask_user 澄清）—— 6 章变 5 章。

#### 2. 决策清单（按类别）

**A. 结构精简（章节级）**

| ID | 决策 | 一句话理由 |
|---|---|---|
| A1 | 删 §1.1「我的理解 vs 飞书原文」 | 差异本质是 AI 不确定点、应该 ask_user 拍板、不是先列表让用户审；agent 实操大概率全写「✅ 一致」纯噪音 |
| A2 | 删 §6「上下文冲突已通过 ask_user 澄清」 | 信息跟 §1/§2/§4 正文里 ask_user 拍板备注重复、改正文内联；events.jsonl 已记录历史 Q&A、artifact 复述冗余 |
| A3 | §3.2 涉及接口表 5 列 → 3 列 + 升一级为 §3 | 字段细节看 contextDocs、plan ack 不审字段 |
| A4 | 砍 §3.1「本仓库改动」 | 跟 §5 task「改动」字段 100% 重复、用户 ack 跳过它直接看 §5 |
| A5 | 砍 §3.3「不在本仓库范围」 | 跨角色依赖归 §6 待澄清、纯参考信息（「iOS 也会做」）零价值 |

**B. 内容约束（什么该写、什么不该写）**

| ID | 决策 | 关键约束 |
|---|---|---|
| B1 | §2 加 PRD 复述反例 | 「不要列」3 条：业务背景大段叙述 / 验收标准抄一份 / PRD 段落标题直接当本段小标题；加反例代码块 |
| B2 | §4 加 3 类允许 + 3 类禁止 | 允许：全局选型 / 跨边界协议 / 产品体验；禁止：文件命名（进 §5）/ 待用户确认（进 §6）/ 已有技术栈复述 |
| B3 | §5 加跨包汇总句 | monorepo 顶部一句话「涉及 Y task、动 packages/<X> 共享 X 个 + apps/<Y> 业务 Y 个」 |
| B4 | §5 路径硬约束（4 条规则） | ①仓库根起算的相对完整路径 ②同名多 task 也写完整不简写 ③行号定位 `:line` / `:line-line`（V0.5.6.4 加强：**有就写**、前端解析后缀生成 `cursor://file/...:line` 链接、用户点击跳起始行；`:line-line` 末尾不传给协议、由 IDE 视口展示）④禁绝对路径；反例 `selList.vue` → 正例 `apps/cp-class-advisor-center/src/views/mainHome/selList.vue:271-279` |
| B5 | ⛔ 严禁不确定写 artifact | 字眼黑名单：或 / 待定 / TBD / 可能 / 应该是 / 大概 / 暂定；反例 `promoteStatus（或 isMakeUp 同字段）` → 正例：先 ask_user 拍板字段名再写 artifact；plan-runner super-prompt 同步加（双保险） |
| B6 | ask_user 留痕「就地」语义说清楚 | 「就地」= 紧跟用结论的那行 / 那段、不聚合段尾、一行一条；反例：§1 段尾堆 4 条 ack 连一行 → 正例：§2.4 段尾一行 / §2.5 段尾一行 各自就地；**定位是给下游 build / review agent 看的拍板标记**、不是给用户的「确认表」 |

**C. 跨模式策略**

| ID | 决策 | 理由 |
|---|---|---|
| C1 | chat（自由聊天）任务禁用 ask_user | 用户原话「自由 chat 模式下不用提问、直接回答、自由模式就是 talk 而已」；chat 没 artifact、ask_user 弹窗的留痕价值兑现不了；改 prompt 引导走 assistant_message + wait_for_user；先靠 prompt 自律、误调再加 server hardcode |

#### 3. 改动文件清单（.1 + .2 + .3 合表、按文件聚合）

| 文件 | 整体改动（三轮累计） |
|---|---|
| `prompts/phase-1-plan.md` | 骨架：删 §1.1 / §3.1 / §3.3 / §6 上下文冲突；§3.2 升 §3 + 表压 3 列；§4 加 3 类允许 + 3 类禁止 + 反例 + 正例；§5 加跨包汇总句 + 路径硬约束 + 反例 + 正例；原 §7 改名 §6 合 deferred + 跨角色；§2 加「不要列」3 条 + PRD 复述反例；几条要点加 ⛔ 严禁不确定写 artifact 字眼黑名单 + 反例。正文：§1 顶 ask_user 留痕方式说清楚「就地」语义 + 反例 + 正例；几条要点段引用全部刷新到新章节号 |
| `prompts/phase-2-build.md` | 读上游 artifact 段：§3 涉及接口（V0.5.6.2 起只列接口、文件清单挪 §5）/ §4 关键技术决策（V0.5.6.2 起 3 类约束）/ §5 task「改动」字段（V0.5.6.2 起改动范围必须在这里）；删 §1.1 / §6 上下文冲突引用 |
| `prompts/phase-3-review.md` | 关键定位 / 执行步骤 / 飞书对照 / 几条要点同步刷：「§3 涉及面」→「§5 task 改动字段」、「§1.1 我的理解 vs 飞书原文」→「正文内联 `> ✅ ask_user 已确认`」、「§6 上下文冲突已澄清」→「正文内联备注」 |
| `src/lib/server/plan-runner.ts` | 注释里 review phase 要读的章节同步刷；super-prompt「何时调 ask_user」段加 ⛔ 不确定字眼黑名单（B5 双保险）；super-prompt「§7 待澄清」→「§6」、「上下文冲突已澄清段」→「正文内联备注」 |
| `src/lib/server/chat-mcp.ts` | ask_user 工具 description 开头加 `## ⚠️ chat 任务禁用`（C1）；§7→§6；上下文冲突表述换正文内联备注 |
| `src/lib/server/chat-runner.ts` | chat 模式 prompt 原 `## ask_user` 段整段重写、改成「chat 模式禁用、直接 assistant_message + wait_for_user」（C1） |
| `src/app/api/tasks/[id]/ask-reply/route.ts` | 4 处注释 / deferred 提示 §7→§6、上下文冲突表述同步换 |
| `src/lib/task-store.ts` + `src/components/tasks/ask-user-dialog.tsx` | deferred 流程注释 §7→§6（共 4 处） |
| `src/lib/path-utils.ts`（V0.5.6.4） | `parsePathWithLine` 拆 `path[:line[-endLine]]` 后缀；`looksLikePath` 剥掉行号再做扩展名判断；`buildCursorLink` 拼 `cursor://file/<abs>:line`（取起始行、`-line` 末尾不传协议）——修复 AI 写 `:271-279` 后链接坏（`:` 被 encodeURIComponent 成 `%3A`） |
| `prompts/phase-1-plan.md`（V0.5.6.4 第二轮、用户实测后加严） | **§3 接口表**第二列加约束「只允许 METHOD + URL」、复用描述去「来源」列；**§4「不要列」第 1 条**补「**新建 X / 复用 Y / 拆出 Z**」（防 agent 把实施细节当决策）；**§5 路径硬约束 ②** 改「同一文件多次出现（**跨 task 或同行多段**）都写完整路径」+ 反例加「`TaskInfo.vue:75-100、:414-503、:540-760` 裸冒号续接」；**§5 路径硬约束 ③** 精简（删前端解析机制细节、保留「能写就写」语义）；**§5 顶部汇总句**加「数字口径」段（文件计数 = 改动字段去重后唯一文件数）；**⛔ 黑名单**加「节选 / 示例 / 部分 / 完整按 X 录入 / 后续补全」+ 「特别注意偷懒类」段；**几条要点**加「⛔ 不省略业务名词 / task name」（防「学情/关单」这种脑内简写让用户费解） |
| `src/lib/server/plan-runner.ts`（V0.5.6.4 同步） | super-prompt ⛔ 黑名单同步加「节选 / 示例 / 部分 / 完整按 X 录入 / 后续补全」、双保险 |
| `src/lib/server/plan-runner.ts`（V0.5.6.5 新增**写完自检步骤**） | super-prompt 新加 `## 写完 artifact 强制自检` 整段：触发时机 = 调 ask_user / wait_for_user 前；4 步走 ①`shell grep` 黑名单字眼 ②人肉扫业务名词全称 ③扫 ack 留痕位置（不堆 §1 段尾）④扫路径完整性（不裸冒号续接）；4 项 grep 命中数为 0 才允许进 ack。背景：实测同一份 plan agent **间歇性**踩黑名单（§3 严格遵守、§2.2 又写「URL 或 processVariables」）——不是规则不细、是写到后面状态衰减没回头扫、强制 grep 比纯靠记忆稳 |
| `prompts/phase-1-plan.md`（V0.5.6.5 配套）| ⛔ 黑名单加「约 / 大约」+ 行号反例「**约 `4869-5250` 段**」❌；B6 格式约束加第 4 条「ack 涉及多章节时先别在 §1 写」、严禁 §1 段尾连写多条对应下游章节的 ack |

`pnpm typecheck` ✓ / `pnpm lint` ✓ 三轮全程双绿。

#### 4. V0.5.6.x 待办（接力 AI / 用户测试）

- **结构待测**（起新 plan、看 01-plan.md 骨架）：
  1. **没有 §1.1 / §3.1 / §3.3 / §6 上下文冲突**——一气呵成 §1 → §2 → §3 → §4 → §5 → §6 待澄清
  2. §3 只列接口表（3 列、没新接口跳过本段）
  3. §4 决策 3 类允许、不出现「文件命名」「待用户确认」
  4. §5 顶部跨包汇总句、所有 task「改动」字段写仓库根起算的相对完整路径（不再 `selList.vue` 这种 basename）
  5. ask_user 拍板留痕「就地」放在用结论的那行 / 段、一行一条、不堆 §1 段尾连一行
  6. **task「改动 / 关键参考」字段里所有 `path:line` / `path:line-line` 后缀都是可点击链接**（V0.5.6.4）、点击 Cursor 跳起始行；行号缺失时 prompt 应该提醒 agent「有就写」
  7. **同行多段路径每段都带完整 path**（V0.5.6.4 第二轮、`TaskInfo.vue:75-100、TaskInfo.vue:414-503` 而非 `:414-503` 裸冒号续接）、`§3` 接口表第二列纯 METHOD + URL、`§4` 决策不出现「新建 X / 复用 Y」实施细节、`§5` 顶部汇总句文件数 = task 改动字段去重计数、artifact 无「节选 / 示例 / 关单 / 学情」这种偷懒省略
  8. **写完 artifact 自检 4 项**（V0.5.6.5、强制 grep）：①shell grep 黑名单字眼（或/约/大约/可能/待定/TBD/节选/示例 等）零命中 ②业务名词 / task name 全称、无「学情/关单」简写 ③`> ✅ ask_user 已确认` 不堆 §1 段尾（涉及 §2-§5 的挪到对应章节）④`path:line-line` 后缀前必有完整 path、不裸冒号续接
- **内容待测**：
  - 反例测：喂大段 PRD 看 agent 是否抄进 §2
  - 严禁不确定测：刻意问字段命名不清的需求、看 agent 是否真去 ask_user 拍字段名而不是写「A 或 B」
- **多 phase 联测**：build / review agent 读新结构、找文件 / 决策 / 拍板留痕都顺畅
- **chat 禁用 ask_user 测**（C1）：起 chat 任务、agent 走 assistant_message 路径不弹 modal；如果仍误调、加 server 端 `task.mode === "chat"` hardcode 拦截


### V0.5.6：ask_user 无次数上限 + 弹窗加「稍后再补充」（2026-05-20 上午）

> 用户对 V0.5.5 §6 遗留「ask_user 问两轮就停」的拍板——**取消所有「最多 1 次」上限、让 AI 按内容判断要不要继续问；同时弹窗加「稍后再补充」按钮、给用户一个退出循环的口子。**

#### 1. 设计动机（用户拍板）

V0.5.5 联测发现：用户第一轮 ask_user 答模糊（「你定」/「不清楚」）、agent 应该 read/grep 形成判断 → 二轮 ask_user 给具体选项让用户拍板。但实测下来 agent 问完一轮就**自我加戏「问够了」**、直接写 artifact 跳过 wait_for_user 之前的二轮 ask_user。

根因：旧 prompt 写「**写 artifact 初稿阶段最多调用 1 次 ask_user**」——这是 V0.3.2 给 modal 弹窗一次性打包问的设计、但被 agent 理解成了「整个 phase 都只能问一次」、用「问够了」自我说服跳过收敛。

**修法（用户拍板）**：
- ❌ 之前提议过的 B 方案「软上限 5 轮」——用户直接否决（「让 AI 根据内容判断要不要问」、不要预设次数）
- ✅ 用户拍的方向：**完全去掉上限、按内容收敛；UI 加「稍后再补充」按钮给用户退出循环的口子**

#### 2. 协议层 / API 层改造

**`task-store.ts.submitAskReply` 加 `options?: { deferred?: boolean }` 参数**：

```ts
submitAskReply(taskId, askId, answers, { deferred: true });
```

`deferred=true` 表示用户选「稍后再补充」、`answers` 可以为空、body 多带 `deferred:true` 字段。

**`/api/tasks/[id]/ask-reply/route.ts` 改造**：
- body 接 `deferred?: boolean` 字段
- 校验：`deferred=true` 时跳过「answers 必填非空」+「answers 覆盖所有 question」校验
- `buildReplyText(questions, answers, deferred)` 第三参数 deferred、按头分两种格式：
  - `deferred=false` → `[ASK_USER_REPLY]\nQ1: ...\nA: ...\n\nQ2: ...\nA: ...`（旧格式不变）
  - `deferred=true` → `[ASK_USER_REPLY deferred]\n\n用户选择**稍后再补充**、未提供任何答案。\n请按你判断的合理 default 推进、并把以下问题完整列入 artifact「§7 待澄清 / 不确定项」段...\n\n未答问题清单：\n\nQ1: ...\nQ2: ...`
- `ask_user_reply` 事件 meta 加 `deferred: true`（便于前端事件回放识别）

#### 3. UI 层改造（`ask-user-dialog.tsx`）

DialogFooter 加「稍后再补充」按钮、ghost variant 让位主操作「提交全部回答」：

```tsx
<Button size="sm" variant="ghost" disabled={submitting} onClick={() => void handleDefer()}>
  稍后再补充
</Button>
<Button size="sm" disabled={submitting || !allAnswered} onClick={() => void handleSubmit()}>
  {submitting ? "提交中…" : "提交全部回答"}
</Button>
```

`handleDefer` 用 `useDialog().confirm` 二次确认（统一走项目里的 confirm Promise API、不用 window.confirm）：

```ts
const ok = await confirm({
  title: "稍后再补充这些问题？",
  description: "AI 会跳过这一组问题、按 default 推进、并把它们列进方案文档「待澄清 / 不确定项」段。你可以稍后在「再聊聊」或上下文文档里补充。",
  confirmLabel: "确认稍后补",
  cancelLabel: "回去答题",
});
if (!ok) return;
await submitAskReply(task.id, askId, [], { deferred: true });
```

#### 4. Prompt 层重写（去掉「最多 1 次」+ 教 agent 处理 deferred）

**`src/lib/server/chat-mcp.ts` ask_user 工具描述**：
- 标题从「phase 内打包提问（一次问完所有不确定项）」改成「phase 内打包提问（按需多次调、单次内一次问完）」
- 「关键约束」段彻底重写：
  - **单次调用内**：当前轮想问的全部打包进 questions[]、不要同一时刻调多次
  - **整个 phase 内无次数上限**：按内容判断、按需多次调
  - **收敛标准**：所有问题都得到「明确的业务决策」（A 路径）才能 wait_for_user；判不准就再问
- 「返回值」段加 deferred 处理：拿到 `[ASK_USER_REPLY deferred]` 时必须 1) 不再就这组 Q 重新调 ask_user 2) 把这些 Q 列进 §7 待澄清 3) 按 default 推进继续 wait_for_user

**`src/lib/server/plan-runner.ts` super-prompt ask_user 段**：
- 标题改成「V0.5.6 无次数上限、按内容收敛」
- 核心约束段重写、加 V0.5.6 设计动机说明（agent 自我加戏问题）
- 删了 V0.5.1 修复段（「1 次限额仅针对初稿阶段」整段过时）
- 「返回值」段加 deferred 处理
- 「何时不该问」段加「拿到 deferred 头的那组 Q——用户已明示稍后补、不准重问」
- 「调用礼仪」段把「最多调一次 ask_user / 撤销」改成「按需多次调、不要自我加戏问够了」

**`prompts/phase-1-plan.md` §5 / §5.1 / §5.2 重写**：
- §5 标题改 V0.5.6、关键约束段重写（无次数上限 + 按需多次调 + 用户可点稍后再补充）
- §5.1 加 **D 路径**（deferred 头处理：不重问 + 列进 §7 + 按 default 走继续 wait_for_user）、护栏改成「只有 D 才用 default、其他场景一律问到 A」
- §5.2 改写收敛标准：「**全部收敛到 A 或拿到 deferred** 才 wait_for_user」、明示 agent 不预设次数上限不自我加戏

#### 5. 关键决策记录

| 决策点 | 用户拍板 | 备选 / 否决理由 |
|---|---|---|
| 上限策略 | **完全无上限**、AI 按内容判断 | ❌ 软上限 5 轮（用户否决：不要预设次数） |
| 退出循环的口子给谁 | **给用户**（弹窗按钮） | 不给 agent（之前给 agent 就会被自我加戏） |
| 「稍后补」UI 形态 | **全局 1 个 ghost 按钮**、跟「提交全部回答」并列 | 不做 per-question 跳过（复杂度高、用户「单数」表述含义） |
| 二次确认 | `useDialog().confirm` Promise API | 不用 window.confirm（项目规则） |
| 协议头 | `[ASK_USER_REPLY deferred]` | 保留旧 `[ASK_USER_REPLY]`、兼容回放、加后缀区分 |
| Q 的归宿 | agent 列进 artifact §7 待澄清 + 按 default 走 | 不跳过、要让用户在 ack 弹窗看到「哪些没答、走的什么 default」 |

#### 6. 改动文件清单（6 文件、净 +180/-50 行）

| 文件 | 改动 |
|---|---|
| `src/lib/task-store.ts` | `submitAskReply` 加 `options?.deferred` 参数、body 条件携带 |
| `src/app/api/tasks/[id]/ask-reply/route.ts` | body 接 deferred、跳过校验、`buildReplyText` 加 deferred 分支、meta 写 deferred |
| `src/components/tasks/ask-user-dialog.tsx` | 加「稍后再补充」ghost 按钮 + `useDialog().confirm` + `handleDefer` |
| `src/lib/server/chat-mcp.ts` | ask_user 工具 description 整段重写、加 deferred 处理、phase 描述加 review |
| `src/lib/server/plan-runner.ts` | super-prompt ask_user 段重写、删 V0.5.1 1 次限额段、顶部工具列表简介更新 |
| `prompts/phase-1-plan.md` | §5 标题改 V0.5.6、约束重写、§5.1 加 D 路径、§5.2 改收敛标准 |

`pnpm typecheck` ✓ / `pnpm lint` ✓ 双绿。

#### 7. V0.5.6 待办（接力 AI / 用户测试）

- **核心待测**：用户在 ask_user 弹窗答模糊（「你定」/「不清楚」）、看 agent 是否真 read/grep + 二轮 ask_user 给具体选项（不再「问够了」跳过）
- **deferred 闭环测**：用户点「稍后再补充」→ 二次 confirm 确认 → 看 agent
  1. 是否真的不再就这组 Q 重新调 ask_user
  2. 是否把所有未答 Q 完整列进 artifact §6（V0.5.6.1 改名前是 §7）
  3. 是否按合理 default 推进、artifact 各位置加 `> （ack 待澄清：xxx）` 标记
  4. 是否继续 wait_for_user 不退 run
- **revise 闭环也无上限测**：用户在「再聊聊」打模糊话（「test」/「111」）连发 3-4 次、agent 应该每次都 ask_user 复述、不闷头改、不自我加戏
- **没必要场景测**：用户答案明确时 agent 不应该重复多调 ask_user（无上限 ≠ 必须多调、要按内容判断）
- **极端场景**：用户连续点 5+ 次「稍后再补充」（理论上不会、但测一下幂等）


### V0.5.5：A+B 优化 + SDK 诊断 + SSE 重连 + plan 瘦身 + feedback 分级 + 重启加强（2026-05-19 下午 ~ 晚）

> 用户下午联测时遇到一堆细节问题、顺手抽公共代码 / 加诊断口 / 简化 plan 模板 / 重写 revise 解读逻辑 / 让 awaiting_user 也能重启。一晚改完 18 + 文件、净减 100+ 行手工代码。

#### 1. A 类（瘦身）+ B 类（诊断 / SSE）优化六件套

**A1. `task-card.tsx` 删 `AlertDialog` 三件套、改 `useDialog().confirm`**

`AlertDialog` + `useState(deleteOpen)` + 整段 JSX 一共 ~50 行手工状态机、换成 `const { confirm } = useDialog(); const ok = await confirm({...}); if (ok) ...` 一行。

跟 `task-detail/page.tsx` 已经在用的 `confirm` API 对齐、project rule `learned-conventions.mdc` 也明示不用 `window.confirm` 走 `useDialog`。

**A2. 修 `learned-conventions.mdc` 的 dayjs 描述**

之前写「new Date 是 OK 的、不强求 dayjs」、但实际项目里 dayjs 已经引、对齐到「已经在用的 dayjs 优先复用」。

**B3. 抽 `src/lib/server/route-helpers.ts`**

`chat-reply/route.ts` 跟 `phase-ack/route.ts` 各有一份 `errorResponse / isValidModel / isValidMcpServers / parseAndValidateImages / KEEPALIVE_RACE_RETRY_MS / sleep`、复制粘贴。V0.5.5 ask-reply 加贴图时本来又要复制第四份——直接抽 helper、未来加新 route 复用。

helper 内部加了 `MAX_TOTAL_UPLOAD_BYTES`（30MB 全局上限、跟 chat / phase-ack 同款）+ 详细 jsdoc。

**B4. `run-args.ts` 加 `prepareBootArgs` + page.tsx 复用**

`handleApproveWithFork` 之前内联了一段「读 settings → 校验 apiKey → parseMcpServers → filterMcpServersByTask」、跟 `prepareRunArgs` 几乎重复、唯一差是不校验 model（dialog 里挑过）。抽 `prepareBootArgs(task)` 共享前置逻辑、`prepareRunArgs` 内部也调它。

**B5. 抽 `src/lib/path-utils.ts`**

`pathBasename` / `looksLikePath` / `buildCursorLink` 之前散落在 `event-stream.tsx` / `repo-card.tsx` 等组件里、各自 inline 一份。挪到 `lib/path-utils.ts`、跟「`lib/task-display.ts` 是文案唯一源」一个套路。

**B6. `artifact-panel.tsx` 瘦身**

`artifact-panel.tsx` 之前自己实现了 `extractFenchedLanguage` + 一堆 path 兼容代码、复杂度顶到天花板。借 path-utils 抽出顺势精简、单文件 -45 行。

#### 2. SDK status=ERROR/EXPIRED 诊断口（实测见效）

**坑**：`run.wait()` 返 `RunResult { status: "error", durationMs: ... }`、但 RunResult 类型上**没有** `errorCode` / `errorMessage` 字段。throw 出去的报错是干瘪的 `agent run status=error`、完全无法诊断。

但 SDK stream 里其实有一种叫 `SDKStatusMessage` 的消息、`type: "status"` + `status: "CREATING" | "RUNNING" | "FINISHED" | "ERROR" | "CANCELLED" | "EXPIRED"` + `message?: string`——服务端致命错误的具体描述放在这个流消息里、被我们 `handlePlanSdkMessage` 的 `case "status"` 默 ignore 掉了。

**改造**（`plan-runner.ts` + `chat-runner.ts` 双 runner）：

- `AssistantBufferCtx` 加 `sdkErrorMessage` 字段
- `case "status"`：`status === "ERROR" || status === "EXPIRED"` && `message` 非空时、写一条 `error` 事件 + 把 message 存进 `assistantCtx.sdkErrorMessage`
- 最后 throw 时把 `sdkErrorMessage` 拼进 message：`agent run status=error\n--- SDK stream error message ---\n<message>\n--- SDK result dump ---\n...`

**V0.5.5 实测发现**（用户复现一次）：SDK 1.0.13 **偶尔**走到 `case "status"` 时 `message` 字段是空的——

```
[plan-runner] SDK status message: status=ERROR message=(none)
```

这是 SDK 自己的局限、不是我们漏了。加了**无条件 `console.log`** 把 raw status 消息打到 dev server 终端、下次复现能立刻看到「SDK 是真没传 message、还是被我们漏处理了」。

#### 3. SSE 重连修复（用户体感「点继续监听后必须刷新页面」）

**坑**：用户点「继续监听」/「重启 workflow」/「fork 新 agent」后、服务端确实重新跑了 agent、但客户端**不会看到新事件**、必须 F5 刷新。

**根因**：

1. 上一轮 agent 退出后客户端 SSE 已经 close
2. `useTaskWatch` 的 `useEffect` deps 没变化（taskId 不变、callbacks 不变）、不会重连
3. `start-workflow` / `resume-waiting` 路由 `void runPlanWorkflow(...)` 是 fire-and-forget、立刻返回 task 给客户端、`task.status` 还是 `failed`、客户端发起的新 `watch-chat` 请求服务端看到 failed 直接 bootstrap+close

**修法**（三处协同）：

- `use-task-watch.ts` 加 `reconnectKey: number | string = 0` 参数、纳入 `useEffect` deps
- `page.tsx` 加 `watchEpoch` state、`handleStart` / `handleResumeWaiting` / `handleApproveWithFork` 成功后 `++`、强制 `useTaskWatch` 重连
- `start-workflow/route.ts` + `resume-waiting/route.ts`：fire-and-forget 之前**同步**调 `patchPhase(taskStatus: "running")`、把 task.status 切到 running 再返回、客户端 SSE 看到 running 不会立刻 close

#### 4. plan / build / review prompt 模板瘦身

用户实操后觉得 `01-plan.md` 太冗余、「方案规划的内容过于冗余了」。删掉低价值字段：

- **删 plan §2「验收标准」**：跟 §1「需求理解」+ §3「业务规则」重叠、价值低
- **删 plan §7「验收对照」**：跟 review phase 的「跟飞书需求对照」重叠
- **删 plan §8「自动化校验计划」**：build phase 模板里有更具体的
- **删 plan §9「关联文档」**：context_docs 已经在 UI 上显示
- **压缩 plan §3「业务规则」**：原来是「逐字搬 PRD」、改成「只列关键表 / 枚举、不复述 PRD 全文」
- **压缩 plan §1.1「我的理解 vs 飞书原文」**：只列差异（补全 / 偏离 / 缺源）、不复述一致项

**phase-2-build.md / phase-3-review.md 同步更新**：

- 内部所有 `§X` 引用按新编号刷新（旧 §4 → 新 §3、旧 §6 → 新 §5、删了 §7/§8 的引用）
- review 「跟飞书需求对照」从「读 plan §2 验收标准」改成「读 plan §5 task 列表 + contextDocs 原文」、对齐 plan 瘦身后的产出
- build 「Task 完成情况」表替换之前的「验收对照」表（per-task 校验、对齐 plan 新结构）

#### 5. super-prompt `[PHASE_ACK revise]` 重写：feedback 清晰度 4 级分流

**用户反馈**：

> 我感觉这两点的提示词应该是可以共用的是不？AI 要么过度确认（明明用户说得很清楚还要 ask_user 复述）、要么模糊场景就闷头改（用户说「你看着办」就真的随便选了）

**重写后的规则**（`plan-runner.ts` §3 revise 解读、`chat-mcp.ts` shell 引导文案、phase-2 / phase-3 prompt 同步）：

```
A. 明确改动指令（含具体位置 + 动词 + 改前/后）
   → 跳过 ask_user 复述、直接走 3a 改 artifact
B. 明确询问（纯疑问、没改动指令）
   → 跳过 ask_user 复述、直接走 3b 答疑 + emit assistant_message
C. 含混 / 不确定 / 过短（看不懂用户想干嘛）
   → 走 1.1 调 ask_user 复述意图、给具体选项让用户拍板
D. 带图（feedback 含 [ATTACHED_IMAGES]）
   → 先用 read 工具逐一读图、合起来再分 A/B/C

护栏：判不准就当 C、宁多问一次也不要把模糊的判成 A 闷头改
```

**C 路径专用细则**：
- ask_user 的 `question` 直接对用户说话、问意图（不准出现「[PHASE_ACK revise]」「反馈过短」这种协议名 / 公文体）
- 用户答仍模糊 / 「你定 / 看代码再说 / 不知道」 → **read / grep 相关代码形成判断 → 再调一次 ask_user 给具体选项**（不要瞎默认）

#### 6. phase-1-plan.md §5.1 / §5.2：初稿 ask_user 答完后按 §5 同款分级处理

跟 super-prompt §3 用同一套 A/B/C/D 分级（plan 初稿 ask_user 是「主动问」、revise 是「被动收 feedback」、但答案解读规则同步）：

- A. 答案明确 → 直接把结论写进 01-plan.md 对应位置
- B. 答案是反问 → 在 01-plan.md 旁注里答疑、把答疑后结论一并写进去
- C. 答案模糊 → **必须** read / grep 相关代码形成判断 → **再调一次 ask_user** 给具体选项让用户拍板（**不能直接打 default 跳到 wait_for_user**）
- D. 部分清晰 + 部分模糊 → 清晰按 A 落、模糊按 C 二轮

> ⚠️ **已知遗留**（**等下一轮跟用户单独聊**）：用户实测发现「ask_user 问两轮后就直接写 artifact」。根因可能是 §5.2 写的「所有 Q 都按 A/B/C/D 处理完、ask_user 不再有可问的、再 wait_for_user」语义太软、agent 自己判断「问够了」就推进。修法已对齐方向（要么换成「Q 全部收敛到 A 才 wait_for_user、ask_user 没次数上限」、要么加软上限 5 轮）、未实施。

#### 7. awaiting_user 状态下也能「重启 workflow」

**痛点**：用户改了 prompt 想看新 prompt 效果、但 agent 卡在 awaiting_ack、「重启 workflow」按钮不显示——非要等 30 分钟 wait-ack 超时后才能点。

**改造**：

- `page.tsx` `canStart` 加 `awaiting_user` 状态、awaiting_ack 状态下三按钮并存 `[重启 workflow]` + `[再聊聊]` + `[通过 PHASE]`
- 「重启 workflow」在 awaiting_user 下用 `ghost` variant、让位主操作给「通过 PHASE」
- 点击先弹 `useDialog().confirm`（`destructive`）、告知「会 cancel 旧 agent + 从 plan 重头跑 + 已有产物被覆盖 + +1 配额」
- `start-workflow/route.ts` 加分支：`isPlanRunning && task.status === awaiting_user` 时走 fork 路径（`markPlanForFork → cancelPlan → waitForPlanToStop`）再起新 run、其他状态保持 already=true 幂等

中途用户曾要求加单独的「重跑 agent」按钮（保留 phase 状态、只重跑当前 phase）、加完后用户说「就用重启 workflow 就行」、撤销新按钮 + 路由 / helper、合并到 start-workflow。

#### 8. 三个 phase 骨架 YAML frontmatter 全删

`01-plan.md` / `02-build.md` / `03-review.md` 骨架开头之前都有：

```yaml
---
phase: 1-plan
status: ready_for_ack
upstream: raw_input
downstream: 02-build.md
task_id: <taskId>
context_docs: [...]
---
```

用户反馈：「这一块有什么意义吗？」——回看：
- `phase / status`：UI 顶部 PhaseProgress 徽章已经显示
- `task_id`：URL 里有
- `context_docs`：UI 顶部 ContextDocsPanel 完整列出
- `upstream / downstream`：纯架构 metadata、**没有任何代码消费**

**结论**：纯冗余、artifact panel 顶部一大块视觉噪音、删。删完直接从 `# 方案：xxx` 起头。

#### 9. V0.5.5 commit 全景

```
da6e788 feat(v0.5.5): A+B 优化 + SDK 诊断 + SSE 重连 + prompt 瘦身 + revise 分级 + 重启加强
```

> 23 文件 / +899 -540（HANDOFF +182 占大头、代码净减 70 行）。包含 V0.5.5 全部 8 大块改动。

#### 10. V0.5.5 待办（接力 AI / 用户测试）

- **核心待测**：跑完整 plan → build → review、看 V0.5.5 改动是否在用户操作路径上都生效
- ✅ **ask_user 问两轮就停的问题**（§6 末尾遗留）→ **已在 V0.5.6 解决**（用户拍板「无上限 + 加稍后再补充按钮」、见下方 V0.5.6 段）
- **SDK status=ERROR message=(none) 复现**：等下一次 status=error、看 dev server 终端 `[plan-runner] SDK status message: ...` 日志能否拿到 message——拿不到就是 SDK bug、可以反馈 Cursor 团队
- **诊断口扩**：如果下一轮还频发 status=error、考虑在 `case "status"` 同步 publish 一条 `info` 事件（而不只是 console.log）、让用户在前端事件流里也能看到所有 status 跳变

---


### V0.5.4：再聊聊抽组件 + 加贴图 + 弹窗滚动 + hook 复用（2026-05-19 上午）

> 用户上午联测发现 3 个体验问题、顺手抽公共 hook + 加规则。

#### 1. 「再聊聊」输入卡顿（核心修复）

**坑**：用户在「再聊聊」弹窗里打字、明显卡顿。
**根因**：`reviseDraft` state 放在 `TaskDetailPage` 顶层、每次按键触发整页 re-render。`EventStream` 虽然 `memo` 过、但 SSE 持续 `setTask({...prev, events: [...prev.events, ev]})` 让 task 引用持续变化、`memo` 浅比较失效、几百条事件子树参与 reconcile、单次 keystroke > 16ms。
**修法**：抽 `src/components/tasks/revise-dialog.tsx`、`draft` state 下沉到子组件内部、父组件只持 `reviseOpen` + `onSubmit(feedback, images?)`。`memo(ReviseDialogImpl)` 作第二道防线（父 re-render 时 props ref 没变就跳过本组件）。
关键 commit：`e451e73`。

#### 2. 「再聊聊」加贴图（端到端打通）

跟 chat 的贴图链路完全同款：
- 协议层：`ToolReturn.phase_revise` 多 `imagePaths?: string[]`、`formatToolReturnAsText` 在 feedback 后拼 `[ATTACHED_IMAGES]` 段（与 chat 的 user_reply 同款格式、agent 用 `read` 工具看图）
- 后端 API：`phase-ack/route.ts` body 多 `images?: []`、复用 `saveImageAttachments` 落盘、`user_reply.meta.images` 写跟 chat-reply 同款形状（UI 缩略图复用 `extractUserReplyImages`）
- `chat-mcp.ts` `submitPhaseAck(... imagePaths?)` 透传
- `prompts` 一线：`plan-runner.ts` revise 那段加 V0.5.4 段：**「带图时先 `read` 全部图、再 `ask_user` 复述」**、明确禁止「忽略图直接 ask_user」
- 前端：`ReviseDialog` 内嵌贴图 UI（粘贴 / 拖拽 / 选文件 / 缩略图 / 移除）

#### 3. 新建任务弹窗 MCP 多时被挤出屏幕 → 全局 mask 滚动改造（最终态）

**坑**：MCP 服务多、展开后弹窗高度超屏、底部「创建 / 取消」按钮被推出 viewport 看不到。

**演进**：
- 第一版：`NewTaskDialog` 单点修 `max-h-[90vh] overflow-y-auto`（弹窗内部出滚动条）
- 用户拍板：要 **mask 滚（弹窗长在文档流里、超长时整页连同 mask 一起滚）**、不要弹窗内滚
- 最终落地（commit `d413f9b`）：**改全局 `DialogContent` 默认布局**——所有 Dialog 自动获得 mask 滚动、不再需要单独加 max-h / overflow

**关键改动 `src/components/ui/dialog.tsx`**：
- 旧实现：Popup `fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 grid gap-4`、超长内容超屏看不到
- 新实现：
  - `DialogOverlay`（base-ui Backdrop）保留 `fixed inset-0`、只负责视觉遮罩 + click-close
  - **新增 scroll wrapper**：`fixed inset-0 z-50 overflow-y-auto grid place-items-center p-4`（短内容居中、长内容自然撑长 + 整页滚）
  - Popup 改 `relative` + 保留原 `grid gap-4`、随内容高度自然撑
- 注意 base-ui 限制：Backdrop / Popup 是 Portal 内的兄弟节点（不能 Backdrop 套 Popup）、scroll wrapper 必须跟 Backdrop 同层、跟 Popup 是父子

**已知回归 + 修复**（commit `8c4f4d9`）：第一次改造漏带 `grid` className、导致 Popup 内部子项 `gap-4` 失效（block 容器上 gap 是无效 CSS）、子项贴在一起。补回 `relative grid` 共存——`display: grid` + `position: relative` 合法。

**影响范围**：
- 所有 Dialog 自动获得 mask 滚动：`NewTaskDialog` / Settings / `ContextDocsPanel` / `TaskMcpPanel` / `ConfirmDialog` / `PromptDialog` / `FsPickerDialog` / `ApprovePhaseDialog` / `ReviseDialog`
- **`AskUserDialog` 自管布局不受影响**——它显式用 `flex max-h-[80vh] flex-col gap-0 overflow-hidden p-0` 三段布局（sticky header / scroll body / sticky footer）、className 后写 override 掉默认 `grid gap-4 p-4`、新 mask 滚 wrapper 只是把整窗居中、`max-h-[80vh]` 仍然兜住、Q 列表内部滚动行为完全保留
- `DialogFooter` 的 `-mx-4 -mb-4` 依赖父 `DialogContent` 有 `p-4`——新版仍然 `p-4`、不破

**调用方旧的 `max-h-[xx] overflow-y-auto` 应该删掉**（NewTaskDialog 已删）、否则会双层 scroll 体验差。

#### 4. 抽 `useImageAttach` hook（event-stream + revise-dialog 共用）

两处贴图逻辑长得一样、各写一遍 200 行——按用户拍板的新规则（复用 >= 2 且省 30+ 行手工代码 → 抽）抽出。
- `src/hooks/use-image-attach.ts` 新增：state（attachedImages / isDragging / fileInputRef）+ 所有 handler（粘贴 / 拖拽 / 选 / 移除）+ 校验 + `toUploadPayload()`
- `disabled` 选项：调用方未到可输入态时所有 handler 短路
- `ReviseDialog` -130 行 / `EventStream` -155 行 / 净减 60 行手工重复 / bug 以后修一次到位

关键 commit：`69f709a`。

#### 5. ApprovePhaseDialog 不再每次 page re-render 都读 localStorage

`defaultModel` / `apiKey` 之前是 IIFE 每次 page render 都 `getSettings()` 从 localStorage 读 + JSON.parse、SSE 频繁 setTask 时一秒打好几次。改 `useMemo(..., [approveDialogOpen])`、只在 dialog 打开瞬间读一次、关闭后忽略变化。

#### 6. 编码规则补强：减少手戳代码 / 优先复用 + 用成熟库（用户拍板）

`.cursor/rules/learned-conventions.mdc` 「减少 state / 优先用成熟库」段重写、扩三个子节：
- **减少 state**：useState 多 / 派生 state / 不下沉
- **减少重复代码 / 减少手戳方法**（V0.5.4 新加）：同样 handler / UI / 工具函数写两遍就抽；方法体 > 30 行 / 嵌套 > 3 / 单函数 setState > 3 → 拆；避免手撸状态机
- **优先用成熟库**：react-hook-form / @tanstack/react-query / immer / @use-gesture/react / dayjs（已引就直接用、没引但场景合适讨论引入）
- **抽象门槛**：复用 >= 2 且省 30+ 行 → 抽；< 30 行内嵌不抽；修同一类 bug 三次必抽

#### 7. V0.5.3 + V0.5.4 commit 全景

```
8c4f4d9 fix(v0.5.4): DialogContent 补回 grid className（gap-4 间距）
d413f9b feat(v0.5.4): DialogContent 改 mask 滚动（用户拍板方案 A、全局生效）
8b1a167 docs(handoff): 补 V0.5.3 + V0.5.4 演进段
69f709a refactor(v0.5.4): 抽 useImageAttach hook、event-stream + revise-dialog 共用
e451e73 feat(v0.5.4): 再聊聊抽组件 + 加贴图 + 新建任务弹窗整窗滚
cb70090 refactor(v0.5.3): D-1 首页提速 + D-2 删死字段
a15db37 refactor(v0.5.3): 抽 getNextPhase helper + 删死代码 + 注释对齐 V0.5
```

#### 8. 接力 AI 待办

- **真任务联测**（V0.5.2 §11 那些场景）+ **V0.5.4 贴图闭环**：
  - 「再聊聊」贴图（粘贴 / 拖拽 / 选文件）→ 看 agent 是不是**先 `read` 图再 `ask_user`**、还是偷懒跳过
  - mask 滚动跨所有 Dialog 验证：NewTask（MCP 多时）/ Settings / Context Docs / MCP Panel / Confirm/Prompt / FS Picker / Approve / Revise——确认子项间距正常、整窗能滚、不双层 scroll
  - AskUserDialog 自管布局回归测：sticky header / 中间 Q 列表滚 / sticky footer 三段保留
- **首页提速验证**：D-1 改完后用户没明确反馈「快了」、需要联测时确认
- **ask_user「其他答案」框贴图**（用户提议、设计待办、详见 §9）

#### 9. V0.5.7 设计预案：ask_user「其他答案」框支持贴图

> **状态**：用户提议 + 拍板「**每个 question 独立贴图**——做不到就宁可不做」、设计已对齐、**未实施**、延后到 V0.5.7（原本规划在 V0.5.6 号、但 V0.5.5 测完后用户先拍了「ask_user 无次数上限 + 稍后再补充」、那批落到了 V0.5.6、贴图顺延到 V0.5.7、等 V0.5.6 测稳再开）。

**为什么要做**：HITL 通道统一行为——`revise` / `chat-reply` 都允许贴图、唯独 `ask_user` 不允许、语义割裂。典型场景：AI 问「这个组件做 A/B/C/D 哪种」、用户想说「都不是、看截图我要 E」——贴图比文字直接得多。

**用户硬约束**（拒绝简化方案）：

| 方案 | 用户态度 | 理由 |
|---|---|---|
| 整批 ask 共用一组图（max 6） | ❌ **拒绝** | 「语义模糊、不知道图是给哪个问题的、宁可不做、走 ack 后再聊聊补图」 |
| 每 question 独立图集（max 6 / question） | ✅ **要做** | 「图绑特定 question、agent 不用猜归属」 |

**技术难点 + 解法**：

React Hooks 规则禁止在 map / 循环里动态调用 hook、所以「每 question 一个 `useImageAttach` instance」走不通。解法是**升级 `useImageAttach` 成多 key 图集**：

```ts
// 现状（V0.5.4、单 key）：
const { images, onPaste, removeImage, ... } = useImageAttach();

// V0.5.7（多 key、向后兼容）：
const attach = useImageAttach();
attach.getImages('q1');                    // 取 q1 的图
attach.onPaste(e, 'q1');                   // q1 贴图
attach.removeImage(0, 'q1');               // 删 q1 第 0 张
// 老调用方（ReviseDialog / EventStream）不传 key → 走 'default' → API 不变
```

**改动量预估**（≈ 235-255 行、跨 6 文件）：

| 文件 | 改动 |
|---|---|
| `src/hooks/use-image-attach.ts` | 内部 state 改 `Record<key, PendingImage[]>`、API 加 `key?` 默认 `'default'` ≈ 60-80 行重写 |
| `src/components/tasks/ask-user-dialog.tsx` | 每 question「其他答案」展开时附 attach 按钮 + 缩略图条 ≈ 60 行 |
| `src/lib/task-store.ts` | `submitAskReply` 加 `imagesByQuestion?: Record<string, ChatReplyImage[]>` ≈ 5 行 |
| `src/app/api/tasks/[id]/ask-reply/route.ts` | 按 questionId 分组校验 / 保存 + meta 分组 ≈ 70 行 |
| `src/lib/server/chat-mcp.ts` | `imagePathsByQuestion?` 参数 + 每 question reply 拼 `[ATTACHED_IMAGES for Qx]` ≈ 25 行 |
| `src/lib/server/plan-runner.ts` | prompt 增加「ask_user reply 按 Q 号各自 read 图、综合判断意图」≈ 15 行 |

**风险**：
1. **`useImageAttach` 是 V0.5.4 刚抽的 hook**——升级要确保 ReviseDialog / EventStream 两个老用户不退化、上 + 手测两条路径
2. **AskUserDialog 布局变长**——「其他答案」展开 + 缩略图条 + 多 question 场景、`max-h-[80vh]` 内部 scroll body 要兜得住
3. **agent prompt 复杂度**——「N 个 question 各带图集」对 agent 读图调度要求更高、要给清楚示例（建议给一段「3 个 question、Q1/Q3 带图」的标准处理流）

**节奏拍板**：等 V0.5.6 + V0.5.5 + V0.5.4 测稳再开 V0.5.7、避免叠改难定位 bug。

---


### V0.5.3：refactor / 性能 / 死代码清理（2026-05-18 晚 ~ 2026-05-19 早、不破功能）

> V0.5.2 联测过程中扫了一遍代码、发现几处过期注释 / 死字段 / 重复逻辑 / 首页慢、批量清掉。

#### 1. `getNextPhase(workflowDef, current)` helper（去重 `indexOf + idx+1` 三处）

`plan-runner.ts` / `phase-ack/route.ts` / `approve-phase-dialog.tsx` 各自 inline 一段 `workflowDef.phases.indexOf(current) + 1` → 抽到 `src/lib/types.ts` 一个 helper、三处都改用。同时删 `task-store.ts` 里 `FEISHU_WORKFLOW_NEXT_PHASE` 死表（漏网常量、没人 import）。
关键 commit：`a15db37`。

#### 2. D-1：首页加载慢——`listTasks` 不再 hydrate 全量 `events` / `artifact`

**坑**：首页任务列表慢、用户实测「确实慢」。原因：`listTasks` 对每个任务都 `hydrateTask`、跑 `readEvents`（jsonl 全文 parse）+ `readArtifact` × N phases 的 IO + JSON.parse。N 个任务 → N×5 文件 IO + N 次 jsonl 全解析。
**修法**：
- `src/lib/types.ts` 加 `TaskSummary = Omit<Task, "events" | "phases">`、首页只需要这部分字段
- `src/lib/server/task-fs.ts` 加 `hydrateTaskSummary`、`listTasks` 改返 `Promise<TaskSummary[]>`、跳过 events / artifact 读
- `src/lib/task-store.ts` `fetchTasks` 改返 `TaskSummary[]`
- `src/app/page.tsx` + `src/components/tasks/task-card.tsx`：state 改 `TaskSummary`、`canArchive` 入参改 `TaskSummary`

#### 3. D-2：删死字段 `attachedDocs` / `swaggerUrl`

V0.3 上下文文档机制已统一走 `contextDocs`、`attachedDocs` / `swaggerUrl` 仅在 schema / API 留着、UI / agent prompt 都没用。直接删：
- `src/lib/types.ts`：`Task` / `NewTaskInput` / `WorkflowDef.requiredFields` 去掉
- `src/lib/server/task-fs.ts` `TaskMeta` 去掉、`hydrateTask` / `createTask` 不再写
- `src/app/api/tasks/route.ts` POST 不再解析
- `src/lib/server/plan-runner.ts` 模板渲染去掉对应变量

D-1 + D-2 一起在 `cb70090`。

---


### V0.5.1：联测中的 prompt / UI 打磨（2026-05-17 ~ 2026-05-18、持续）

> 用户开始走真任务联测、发现一堆 prompt 边缘 case、UI 交互不顺、SDK 工具名错配。本段记录所有 V0.5.1 的修复与决策、给后续 AI 接力用。

#### 1. SDK 1.0.13 工具名修正（影响所有 prompt + skill）

SDK 1.0.13 工具名是 **`read` / `edit` / `write` / `delete` / `shell` / `grep` / `glob` / `task`**——**不是** `read_file` / `edit_file` / `write_file`。早期 prompt 里大量带 `_file` 后缀的写法导致 agent 调失败 / SDK 拒掉、看起来像 agent 在 hallucinate 工具名、实际是我们 prompt 教错了。

- 全量修：`prompts/phase-1-plan.md` / `prompts/phase-2-build.md` / `prompts/phase-3-review.md` / `src/lib/server/plan-runner.ts` / `src/lib/server/chat-runner.ts` / `skills/*/SKILL.md` / UI 文案 / 代码注释 / `docs/DESIGN.md` 全清
- 关键 commit：`b85cfe5`（prompts 主修）+ `fd2ff12`（代码注释 / UI / docs 清扫）

#### 2. revise feedback 不闷头改、永远先 ask_user 复述（D 方案最终态）

**坑**：用户点「补意见」（旧文案「跟 AI 再聊聊」）只随便打了 `111` 或一句模糊话、agent 直接修改 artifact。
**根因**：旧 prompt 教 agent「拿到 `[PHASE_ACK revise] + feedback` 就改 artifact」、agent 不验证理解就动手、用户根本来不及确认。

**最终方案（用户拍板：不分支、永远弹）**：

- 拿到 `[PHASE_ACK revise] + feedback` 后、**无论 feedback 多清晰、永远先调一次 `ask_user`** 跟用户复述自己的理解 + 改动计划。问题文案动态生成（feedback 清晰 vs 模糊 vs 极短分三档文案）
- 这次 `ask_user` 调用 **不计入「写 artifact 初稿阶段最多 1 次 ask_user」限额**（这俩限制此前打架、agent 优先后者直接动 artifact、所以必须分开计）
- agent 在 `tool_call` 触发的 `assistant_message` 里**严禁泄露协议名**（`[PHASE_ACK revise]` / 「反馈过短」/ 「无具体改进意图」这类公文措辞）、必须自然口吻直接跟用户对话

走过的弯路（按时间顺序）：
- `45d9030`：先做 4 步条件 D 方案（feedback 清晰 → 直接改 / 模糊 → ask_user）→ 用户立刻反馈「我打 `111` 也照样改、不要让 agent 判断质量」
- `b281bb3`：修「ask_user 限额冲突」+「协议泄露」两个坑、但还是有条件分支
- `8a5298e`：彻底拆掉分支、改成「永远先弹」最终态

#### 3. resume-waiting 别撒谎说「artifact 已产出」

**坑**：用户 SSE 断线 → 点「继续监听」、agent resume 后说「方案已完成」、但 `artifacts/01-plan.md` 根本没写完（断线时 agent 还在调 `ask_user`）。
**修复**：`src/app/api/tasks/[id]/resume-waiting/route.ts` 用 `fs.stat` 真实读 artifact 文件大小、空 / 不存在 → 拼 `[RESUME_INCOMPLETE]` 给 agent（明示「artifact 没写完、接着写、写完再 wait_for_user」）；有内容 → 拼 `[RESUME_WAITING]`（提示 artifact 已就绪、继续等用户 ack）。
关键 commit：`a37614c`。

#### 4. agent 中间 phase 提前退 run

**坑**：plan ack approve 后、agent 不进 build、直接 emit「workflow 已完成」退 run。
**修复**：`buildSuperPrompt` 加多段强约束 + 阶段转换 banner、`PHASE_ACK approve` 拿到后必须 emit「进入 X phase」+ 调 phase tool、严禁 summarize 收尾。
关键 commit：`002fae2`。

#### 5. artifact-writer skill（渐进式披露、不再靠 prompt 反复教）

**坑**：plan / build / review 三个 prompt 都得反复教 agent「写 artifact 用 `write` 工具、不要 `edit`」、prompt 越来越长、agent 还是踩坑。
**用户拍板**：用 Skills（Anthropic Agent Skills 标准）做渐进式披露——prompt 里只写一句「写 artifact 前先 `read` `artifact-writer` skill」、agent 第一次写之前自己读 skill 看完整规则。

- 新增：`skills/artifact-writer/SKILL.md`（含工具映射 / 路径规则 / 标准动作 / revise 写法 / 排错 / 跨 phase 复用 6 段）
- `plan-runner.ts` super-prompt + 三个 phase prompt 都简化成「按 `artifact-writer` skill 教的方式」一句话引用
- 关键 commit：`12b9496`

**后续观察**：用 `composer-2 fast` 跑测时偶尔仍用 `edit` 创建新 artifact、起初以为 SDK 会拒、加了「edit + 文件不存在」warning。但实测 **SDK 1.0.13 的 `edit` 工具能创建不存在的文件**、warning 是误报、已删（commit `9df5a9f`）。**当前结论：`write` 是推荐、`edit` 也能用、不再硬拦**。

#### 6. UI 演进：ack 区交互来回三次、最终回到 dialog

ack 区怎么暴露「下一 phase 选模型」「换新 agent」、user-DX 反复磨：

| 版本 | 形态 | 用户反馈 |
|---|---|---|
| V0.5（初版） | 「通过」主按钮 + 齿轮图标打开高级选项 dialog | 「太不显眼了、只有个 icon」 |
| `eecbc18` | 行内化：「下一 phase 模型」selector + 「换 agent」按钮 + 「补意见」+ 「通过」并列、按钮顺序「通过」最后 | 「不太规范、按钮高度对不齐」 |
| `ed23ea1` | 两行布局：上行 muted「下一 phase（X）: [model] [fork]」、下行「[补意见] [通过]」、语义分组 | 「按钮在当前 phase、模型针对下一 phase、很别扭」 |
| `4a7a102`（**最终**） | 回到 dialog：「通过 PHASE」按钮直接打开 `ApprovePhaseDialog`、内含模型 selector + fork toggle、文案标题「通过 X → Y」 | 用户拍板：「先把所有逻辑走通、再回来优化交互」 |

`ApprovePhaseDialog` 同步简化：删了 `DialogDescription` / 警告条 / `ApprovePhaseDialogTrigger`、标题加箭头明示「current → next phase」。

#### 7. 任务级模型字段（`Task.model`、新建任务表单加 selector）

**坑**：ack 回到 dialog 后、plan 阶段（第一个 phase）启动前没有 ack 入口、就没法挑模型——只能用 settings 默认。
**修复**：新建任务表单加「模型」字段、默认值 = `settings.defaultModel`、用户可为本任务单独挑别的。

- `src/lib/types.ts`：`Task` / `NewTaskInput` 加 `model?: ModelSelection`
- `src/lib/server/task-fs.ts`：`TaskMeta` 持久化 `model`、`hydrateTask` 读出来、`createTask` 写进 meta.json
- `src/lib/run-args.ts`：`prepareRunArgs` 优先 `task.model`、空时回退 `settings.defaultModel`（老任务无该字段时自动兜底）
- `src/components/tasks/new-task-dialog.tsx`：加 model selector、列表懒加载（已拉过不重复拉、避免每次开弹窗 toast 噪音）、切到非默认模型时下方 amber 提示
- 关键 commit：`43d3e76`

**模型选择全链路**：
```
新建任务表单（默认 settings.defaultModel、可改）
  → task.model 持久化
  → prepareRunArgs 优先取 task.model 启动 plan/build/review agent
  → 每次 phase ack 时 ApprovePhaseDialog 可再切（切了不同 model 自动隐含 fork）
```

#### 8. 弹窗文案统一极简化

用户拍板「所有弹窗的解释性文案去掉、极简就行」：
- `task-mcp-panel.tsx` `DialogDescription`：从「改完下次启动 workflow / chat 时生效…」缩到「选本任务启用哪些 MCP」
- `context-docs-panel.tsx` `DialogDescription` + 字段帮助文案：从「agent 在 phase 启动时会看到清单、按需拉取（URL → 飞书 / fetch；路径 → SDK `read` 工具）」缩到「agent 启动时会看到清单、按需读取」
- 「跟 AI 再聊聊」按钮文案缩为「补意见」（commit `dfab2b2`）

关键 commit：`8759836`（弹窗）+ `dfab2b2`（按钮）。

#### 9. V0.5.1 commit 全景

按时间倒序（看 `git log` 也行）：

```
43d3e76 feat(new-task): 新建任务表单加模型选择
4a7a102 revert(ui): ack 回到 dialog 弹窗（用户拍板：先走通再优化）
9df5a9f fix(observability): 删 edit+不存在文件的 warning 误报
ed23ea1 feat(ui): ack 区分两行布局
0325021 chore(ui): 换 agent toggle 改用 Button + secondary 状态
eecbc18 feat(ui): phase ack 行内化、模型 selector 外置
12b9496 feat(skill): 加 artifact-writer skill、用渐进式披露替代 prompt 反复教
3f0a9f1 fix(prompts+observability): edit 写新 artifact 第三轮压制
8759836 chore(ui): 弹窗解释性文案统一精简
dfab2b2 chore(ui): 「跟 AI 再聊聊」按钮文案缩短为「补意见」
8a5298e fix(prompts): revise feedback 永远弹 ask_user、不再分支判断
b281bb3 fix(prompts): revise 复述确认两处坑：限额冲突 + 协议泄露
45d9030 fix(prompts): revise feedback 闷头改修复（D 方案：先复述 + ask_user 确认）
a37614c fix(resume): 检查 artifact 实际存在性
002fae2 fix(prompts): 防止 agent 在中间 phase approve 后退 run
fd2ff12 chore: 跟随工具名修正、清理代码注释 / UI 文案 / DESIGN.md
b85cfe5 fix(prompts): SDK 1.0.13 工具名修正 edit_file → write / read_file → read
```

#### 10. V0.5.2 文案 + 意图二分（2026-05-18 收尾、答疑入口最终方案）

**演进**：V0.5.1 §10 原本提议方向 A（新加「问 AI」按钮 + 新协议）、但用户最后拍板了**更简单的方向**——直接把「补意见」按钮**改名「再聊聊」**、不加新协议、**让 agent 在 ask_user 复述时自己判断「用户是想改还是想问」**。

**最终交互**：

```
用户点「再聊聊」→ 输入想说的话（想改 / 想问 / 含混都行）
  → 服务端发 [PHASE_ACK revise] + feedback（协议名沿用、不新增）
  → agent 永远先调 ask_user 复述意图、option 给「我想改 / 我想问 / 先答疑再决定 / 我重新说」
  → 用户在弹窗里选 → agent 走 Path A（改）/ B（只答疑）/ C（先答再决定）
    - Path A: edit artifact → 再 wait_for_user
    - Path B: emit assistant_message 答疑、不动 artifact → 再 wait_for_user
    - Path C: 先 B 答疑、再 ask_user 问「还需要改吗」、按答案走 A 或 B
```

**为什么最终选这个而不是 V0.5.1 §10 的方向 A**：
- 用户视角：少一个按钮、文案更友好（「再聊聊」比「问 AI / 补意见」二选一更直白）
- 实施视角：不新加协议、复用 `[PHASE_ACK revise]` 通道、UI 只改一个文案、prompt 改 D-scheme 即可、工作量从 1.5h 降到 0.5h
- 风险：agent 自己判断意图、可能误判（用户说「这块怎么改」可能是问也可能是要求改）→ 用 ask_user 显式让用户拍板这一步、把判断权重新还给用户

**改动文件**：
- `src/app/tasks/[id]/page.tsx`：按钮文案「补意见」→「再聊聊」、Dialog title「对 X 补意见」→「跟 AI 再聊聊 · X」、Textarea placeholder 改成「想改的地方、有疑问、想问问 AI——都行」、button title 同步
- `src/lib/server/plan-runner.ts`：D-scheme §3 改成「Path A/B/C 三分」、步骤 3 拆 3a（改）+ 3b（仅答疑、严禁 `edit`/`write`、用 `read`/`grep`/`glob` 只读查询 OK）、ask_user options 模板改成「我想改 / 我想问 / 先答再决定 / 我重新说」、绝对禁止段加「走 Path B 答疑时偷偷动 artifact」
- `src/lib/server/chat-mcp.ts` / `src/lib/task-store.ts` / `src/app/api/tasks/[id]/phase-ack/route.ts`：文案 / 注释同步「补意见」→「再聊聊」、说明意图二分
- `src/components/tasks/event-stream.tsx`：注释里的「补意见」改「再聊聊」

**协议层不动**：
- `[PHASE_ACK revise]` 协议名保留（不叫 `[USER_QUESTION]`）、避免老 events.jsonl 兼容问题
- 服务端 phase-ack route 接的还是 `action: "revise" | "approve"`、不变
- agent 自由决定要不要动 artifact、不需要服务端区分

**接力 AI 注意**：
- 走 Path B 时 agent **不能调 `edit` / `write` / `delete`**——这是 prompt 里的绝对禁止、违反 = 用户会发现「我只问了一句、artifact 怎么被偷偷改了」
- `read` / `grep` / `glob` 只读查询 OK、答疑时可能需要查代码或 artifact
- 这次 ask_user 调用**不计入「写 artifact 初稿阶段最多 1 次 ask_user」限额**

#### 11. V0.5.2 之后的待办（接力 AI 该接的）

**真任务联测**（用户多次提到、还没完整跑通一遍）：
- 跑 1-2 个真飞书 story、走完 plan → build → review 三 phase
- 测 fork：build ack 时切模型、确认旧 agent 干净退出、新 agent 接管 review
- 测 03-review.md 4 类差异分流的实际效果、按反馈调 review prompt
- 测新建任务模型字段：选非默认模型 → 跑 plan → 看 SDK Run 用的是不是该模型
- **测「再聊聊」意图二分**（V0.5.2 新加）：分别试三种输入
  - 「字段 X 改只读」（明确想改）→ 看 ask_user 弹的是不是「我想改：…」、选「我想改」后是不是真改了 artifact
  - 「为什么这块用 useReducer？」（明确想问）→ 看 ask_user 弹的是不是「想问还是想改」、选「我想问」后是不是只回了答案、artifact 没动
  - 「111」（含混）→ 看 ask_user 是不是给了「我想改 / 我想问 / 重新说」三选项、是不是没瞎改 artifact

**已知 / 容忍的小坑**：

- `composer-2 fast` 偶尔用 `edit` 创建新 artifact（不是 hard fail、SDK 能处理、warning 已删）
- dev hot reload 杀任务（已知、改 watch 范围内文件就触发、长任务建议 `pnpm build && pnpm start:prod`）
- 代理偶发 ECONNRESET（已知、走科学上网 fake-ip 模式节点抽风、靠手动「继续监听」恢复）

---


### V0.5：review phase + 多 phase 模型选择 + plan 校验前移

> **状态：代码已落地（2026-05-18）、V0.5.1 持续打磨中**（详见下面 V0.5.1 段）。用户拍板「先按 A 来进行、写完三 phase 一起测」、本段记录设计 + 落地结果。

#### 动机

V0.3.3 砍掉 ship phase 是注意力管理决策（先把 plan / build 做扎实、不让后面的 phase 影响）、不是「ship 这个方向不对」。现在 plan + build 走得相对稳了、是时候补"编码完成之后"那一段——但形态从 ship（自动 PR / 飞书同步）转向 **review**（拿确定性产物做差值对照）、因为：

1. **ship 的"动作部分"风险高**：git push / 改飞书 story 状态都是不可逆动作、LLM 选错工具就麻烦
2. **ship 的"信息部分"价值高**：commit msg / PR body / 飞书评论草稿用户每次都要写、自动化 ROI 直接
3. **review 是真正的 harness 增量**：拿 `git diff`（确定性产物）跟 `01-plan.md`（确定性约束）做结构化差值、给用户喂 review 弹药、不让 LLM "判断对错"（避开 Cognition 警告的 AI 自审共识盲点）

#### Phase 拓扑变化

```
当前（V0.4）：plan → build
V0.5 起：     plan → build → review
```

review 完成后任务 = `completed`。PR 提交 + 飞书状态回写 **仍然**由用户手动（不重新自动化）、但 review artifact 里会带 commit msg / PR body / 飞书评论草稿、用户复制走。

#### review phase 设计要点

| 维度 | 设计 |
|---|---|
| **输入** | `01-plan.md` + `02-build.md` + `git diff`（本次 build 实际改动） + contextDocs（飞书需求 + 用户补充文档） + 仓库现状 |
| **产出** | `artifacts/03-review.md` |
| **artifact 结构** | 顶部「整体一致性」总评 + 4 类差异表 + 跟飞书需求对照 + 交付信息（commit msg / PR body / 飞书评论草稿） |
| **HITL** | 用户「整体通过」一次性 ack、或对单项 revise（agent 按指示动 build 或 plan） |
| **差异由谁改** | **按差异类型分流**（详见下表）、不做 agent 自动循环修复 |

**4 类差异分流**（用户拍板「先做出来看效果」、表格仅作设计预案、artifact 模板会给最终形态）：

| 差异类型 | 默认建议 | 谁拍板 |
|---|---|---|
| 范围扩张（plan 没列、实际改了） | 更新 plan task 加上、agent 解释为什么必要 | 用户 ack（默认通过） |
| 范围收缩（plan 列了、实际没改） | 从 plan 删 / 加「已无必要」注解 | 用户 ack |
| 实现偏差（plan 描述跟实际改法不一致） | 🚨 标红、必看 | 用户必选：a) 改回 plan b) 接受偏差 + 更新 plan 描述 |
| 未完成（plan task N 没做） | 列原因 | 用户必选：a) 现在补 b) 建 follow-up task c) 接受 |

**坚决不做** "agent 发现差异自己修、再 review 一轮" 这种自动循环（会死循环 / 烧 token、HITL 闸门被绕过）。

#### plan phase 增强：校验前移（防御性、不开新坑）

review phase 兜底的逻辑可能让 plan / 飞书文档的差异留到 review 才发现、循环回 plan 浪费 1 次 ack。所以 V0.5 同步增强 plan：

- plan agent 生成 `01-plan.md` 时、如果发现自己对飞书 story / contextDocs 的理解跟原文有差异（hallucinate / 偏离 / 信息缺失）、必须在 artifact 里写**「我的理解 vs 飞书原文」对照段**
- 用户审 plan 时直接看到差异、当场修正、不留到 review 阶段
- 实现：改 `prompts/phase-1-plan.md`、加一段「自我校验」步骤 + artifact section 模板

#### agent 复用策略（用户拍板：决定权给用户）

```
默认（V0.5 起）：plan → build → review 全程同一 agent（同一 SDK Run、+0 send 配额、上下文连续）
可选：用户在 phase ack 时手动切「换新 agent」、+1 send 配额、reviewer ≠ author
```

**为什么默认同一个 agent**（不是默认强制起新的）：用户老套餐是 500 次请求计费、不是 token 计费、小需求起新 agent 浪费配额。决定权给用户、复杂 / 重要任务用户自己点「换新 agent」。UI 上 phase ack 弹窗加 toggle、默认关闭、关闭时灰色提示「→ 起新 run、+1 send 配额、reviewer ≠ author、更接近真人 code review」。

#### 模型选择策略（用户提议、值得做）

```
settings.defaultModel = 默认模型（所有 phase / 新建任务的初始选中值）
+ 每个 phase ack 时可切模型（默认值 = settings.defaultModel）
+ 切了不同模型 → UI 暗示「下一 phase 必须起新 agent run」（SDK 限制：同一 run 内不能换模型）
```

实现要点：
- settings 加 / 复用 `defaultModel` 字段（已有）
- 新建任务表单、phase ack 弹窗都加 model selector、初始值 = `defaultModel`
- 切了不同模型 → 自动勾上「换新 agent」toggle、不让用户手动两步操作

#### artifact 模板：03-review.md

放在本文档下方「附录 A: 03-review.md artifact 模板示例」段、供 prompt 设计时直接抄。

#### 不做（V0.5 明确止损）

- ❌ 自动 git push / 自动调飞书 MCP 改 story 状态（V0.3.3 砍 ship 的核心规避项、V0.5 不重新拾起）
- ❌ agent 自动循环修复差异（HITL 闸门优先）
- ❌ 默认强制起新 agent run（用户拍板：决定权给用户、500 次套餐计费现实）
- ❌ 给 review 强制配「专用模型」（用户拍板：默认就是 settings 默认模型、不过度设计）
- ❌ review 之后再加 phase（V0.5 收敛到 review、不一次开多个口子）

#### 实施 checklist（2026-05-18 完成、待联测）

| 步骤 | 文件 | 完成状态 |
|---|---|---|
| 1. 加 PhaseId | `src/lib/types.ts` | ✅ `PhaseId = "plan" \| "build" \| "review"` + `WORKFLOWS.feishu-story-impl.phases` 加 review |
| 2. 写 review prompt | `prompts/phase-3-review.md` | ✅ 拿 git diff + plan + build artifact 做差值对照、按 4 类差异分流、产出 commit msg / PR body / 飞书评论草稿、严格只输出文本不动文件 |
| 3. plan 校验前移 | `prompts/phase-1-plan.md` | ✅ 加「§1.1 我的理解 vs 飞书原文（自我校验、V0.5 校验前移）」对照段、硬约束不可省 |
| 4. plan-runner 支持 review | `src/lib/server/plan-runner.ts` | ✅ `PHASE_PROMPT_FILE` 加 review、`planArtifactPath` 模板变量（给 review 读 01-plan.md）、`task-fs.ts` PHASE_ORDER 加 review |
| 5. phase ack 高级选项 UI | `src/components/tasks/approve-phase-dialog.tsx`（V0.5 新增） | ✅ 主按钮「通过」旁齿轮图标打开 dialog、含模型 selector + 「换新 agent」switch、模型切了自动勾上 fork 且不可关 |
| 6. plan-runner 支持 fork 模式 | `src/lib/server/plan-runner.ts` | ✅ `runPlanWorkflow` 加 `fork?: { fromPhase, reason }`、`buildSuperPrompt` 顶部加 fork banner、`markPlanForFork` + `waitForPlanToStop` helper |
| 7. phase-ack 路由支持 fork | `src/app/api/tasks/[id]/phase-ack/route.ts` | ✅ 接收 `forkAgent / nextModel / bootArgs`、fork 路径走 `markPlanForFork → cancelPlan → waitForPlanToStop → markPhaseAcked → runPlanWorkflow(fork=...)` |
| 8. phase 进度条 / 任务列表展示 review | `src/components/tasks/phase-progress.tsx` + `task-card.tsx` + `task-display.ts` | ✅ PHASE_LABEL 加「复核交付」、PHASE_LABEL_EN 加「Review」、动态 phaseOrder 自动渲染 |

#### 关键实现细节（给后续 AI 用）

**fork 流程**：

```text
用户在 phase ack 弹窗勾「换新 agent」/ 切模型 → 前端调 submitPhaseAck(approve, ..., { forkAgent, nextModel, bootArgs })
  → phase-ack route：
    1. markPlanForFork(taskId)  // 让旧 run 收尾时跳过 done 帧、保留 SSE 连接给新 agent
    2. cancelPlan(taskId)       // cancelPending + run.cancel() 让旧 agent 拿到 [CANCELLED] 退出
    3. waitForPlanToStop(taskId, 10000)  // 轮询等 runningPlans delete、防止新 run 被幂等保护拦截
    4. markPhaseAcked(taskId, ackPhase)  // patch 数据库：ackPhase=ack、currentPhase=nextPhase
    5. runPlanWorkflow({ task, model: nextModel, fork: { fromPhase: nextPhase } })
       → Agent.create 新 agent（不是 resume）
       → super-prompt 顶部加 fork banner、列已完成 phase 的 artifact 路径、提示「直接从 fromPhase 开始」
```

**为什么 fork 时不发 done 给 SSE**：watchChatStream 客户端拿到 done 后会停止订阅、UI 看不到新 agent 的事件。`forkPendingTasks` Set 让 cancelled 分支识别「这是 fork、保留 SSE」。新 agent 启动时新 publishChatStreamEvent 接着推、客户端无感切换。

**plan 校验前移的硬约束**：plan agent 必须写「§1.1 我的理解 vs 飞书原文」段、即使没差异也要写「✅ 所有关键点跟 contextDocs 原文一致」。这是为了把跟飞书的差异前置暴露在 plan ack、不留到 review 阶段才发现循环回 plan。

**review phase 唯一允许的写入**：`{{artifactPath}}`（即 `03-review.md`）。任何其它文件都是只读。这是给 review agent 的硬约束、违反 = 本 phase 直接 revise。所以 review **不调动作类 MCP**（不提 PR / 不改飞书状态）、只输出 commit msg / PR body / 飞书评论草稿 / 自测 checklist 文本、让用户复制走。

#### 附录 A：03-review.md artifact 模板示例

````markdown
---
phase: review
status: awaiting_ack
upstream: 01-plan.md, 02-build.md
downstream: (final)
task_id: t_xxx
generated_at: 2026-05-18T10:00:00+08:00
---

# Review · 任务名称

## 一、整体一致性总评

- **plan 实施完整度**：5/7 task 完成（71%）
- **代码改动跟 plan 范围匹配度**：高 / 中 / 低（附理由）
- **跟飞书 story 原始需求一致性**：高 / 中 / 低（附理由）
- **建议结论**：✅ 可交付 / ⚠️ 有偏差需用户决策 / ❌ 实施严重偏离 plan

## 二、差异分类对照

### 2.1 范围扩张（plan 没列、实际改了）

| 文件 | 改动概要 | 为什么必要 | 建议 |
|---|---|---|---|
| `src/lib/foo.ts` | 新增 utility 函数 | task 3 用到、plan 漏列 | 加入 plan task 3 |

### 2.2 范围收缩（plan 列了、实际没改）

| plan task | 原计划 | 实际状况 | 建议 |
|---|---|---|---|
| task 5 | 改 BarComponent.tsx | 实际已是目标形态、无需改 | 从 plan 删 |

### 2.3 🚨 实现偏差（plan 描述跟实际改法不一致、用户必看）

> 这里每条用户必须选一个处理路径、否则 review 不能 ack。

#### 偏差 1：task 2 的状态管理

- **plan 描述**：用 `useState` 维护表单 state
- **实际改法**：改用 `useReducer`
- **原因**：字段联动复杂、useState 写出来要 5 个 setter 互相调
- **用户选择**：
  - a) 改回 useState（agent 会按 plan 改代码）
  - b) 接受偏差、更新 plan 描述

### 2.4 未完成（plan task N 没做）

| plan task | 原计划 | 为什么没做 | 建议 |
|---|---|---|---|
| task 7 | 加单测 | 时间不足 / 仓库无单测惯例 | a) 现在补 b) follow-up task c) 接受 |

## 三、跟飞书需求对照

| 飞书需求项 | 本次是否覆盖 | 实施位置 | 备注 |
|---|---|---|---|
| 用户列表批量导出 | ✅ | `src/pages/users/list.tsx:42-86` | |
| 导出权限校验 | ❌ | (未实施) | plan 漏列、需要补 |

## 四、交付信息（用户复制走）

### 4.1 Commit message 草稿

```
feat(users): 加用户列表批量导出

- 新增 ExportButton 组件、调 /api/users/export
- ...
```

### 4.2 PR title + body 草稿

**标题**：`feat(users): 用户列表批量导出 [STORY-12345]`

**正文**：（agent 按团队 PR template 填）

### 4.3 飞书评论草稿（给 PM / 测试看）

> 用户列表批量导出已完成、已开 PR #xxx。改动范围：xxx。需要测试关注：xxx。

### 4.4 自测 checklist

- [ ] 启动 dev server、访问 /users/list
- [ ] 点「批量导出」按钮、确认弹窗 → 确认下载文件
- [ ] xxx
````

> ⚠️ 这是设计稿、prompt 拿这个当 schema、不要原样让 agent 复制。实际产出 agent 会按真实改动填、4 类差异里有 0 项时整段省略。

---


### V0.2 → V0.3.5 演进（2026-05-11 ~ 2026-05-15）

#### V0.2（2026-05-11）：4 phase workflow 落地

- **plan 模式 = 4 phase workflow**：context → plan → build → ship、一次 SDK Run 跑完全程
- **`wait_for_user` V2 语义**：支持 chat + workflow 两种模式、workflow 模式带 phase / artifact 参数
- **artifact 路径升级**：`artifacts/<NN>-<phase>.md`、`task-fs` 双读兼容 V0.1
- **新建任务默认 plan + 飞书 story 链接必填**
- **4 个 phase prompt 模板**：`prompts/phase-1-context.md` / `phase-2-plan.md` / `phase-3-build.md` / `phase-4-ship.md`
- **任务详情页 plan 视角**：phase 进度条 + artifact 预览 + 事件流 + 顶部「通过 / 补意见再跑」

#### V0.3（2026-05-11 ~ 2026-05-12）：上下文面板 + ask_user

- **ContextDocsPanel（任务级上下文文档面板）**：详情页可折叠面板、用户随时增删 URL / path / 自由文本、agent 各 phase 都能用
- **Phase 1/2 角色重划**：Phase 1 只综合用户提供的上下文（不扫仓库）、Phase 2 接管仓库扫描、消除两 phase 重叠
- **ask_user MCP 工具（V0.3 inline 形态）**：phase 内细粒度问答、答案自动落到 `contextDocs`（title=`Q: 问题`）后续 phase 复用

#### V0.3.1（2026-05-12）：抗 anti-loop / 文件并发

- **`keep_alive_a/b/c` 三端点轮转**：[USER_AWAITING] 文案伪装成「服务端事件查询接口」、配合 `next` 字段轮转、降低 anti-loop 触发
- **`task-fs` 原子写 + 任务级互斥锁**：彻底解决 `readMeta` 的 `SyntaxError: Unexpected end of JSON input`（race during `appendEvent`）
- **race 条件修复**：phase ack 后旧 keep_alive 调用回 `[STALE]` 而不是 `[CANCELLED]`、避免 agent 误退 run

#### V0.3.2（2026-05-12 ~ 2026-05-13）：协议硬约束 + ask_user 弹窗化

- **`wait_for_user` 重发拦截**：服务端检测到同一 task 已有 pending 还重发 `wait_for_user` → 返 `[PROTOCOL_VIOLATION]` 携带活跃 token、强制 agent 走 `keep_alive_a(token=...)` 续接、不顶替原 entry
- **prompt 反「批量预言 / 自救式重发」**：明确禁止「I will perform N additional tool calls」「Attempt calling wait_for_user again to consolidate state」「已暂停轮询、重新发起 wait_for_user」三类 thinking / message
- **ask_user 改造为弹窗 modal**（用户拍板）：
  - 入参 `question` → `questions[]`、一个 phase 内**只调 1 次 ask_user**、把所有不确定项打包问完
  - UI 用 modal dialog（`ask-user-dialog.tsx`）、不在事件流里 inline、避免被 keep_alive 信息淹没
  - options 自动加 **A/B/C/D 字母前缀**（对标 Cursor `askFollowUpQuestion`）
  - 一次性提交所有答案、不可 dismiss（必须答完）、答案批量 addContextDoc
  - 返回 `[ASK_USER_REPLY]` 头 + `Q1/A1 Q2/A2 ...` 拼接 markdown 给 agent
- **`status=error` 诊断增强**：catch 里 dump `CursorSdkError` 的 `code` / `status` / `requestId` / `endpoint` / `cause` 字段、能拿 requestId 去 Cursor 后台查

#### V0.3.3（2026-05-13）：砍 ship phase + 周边 UX

- **删 ship phase**（提 PR + 同步飞书 story 状态）
  - **砍掉理由 = 注意力管理、不是技术决策**：用户拍板「一个 phase 一个 phase 做扎实、先不让后面的 phase 影响当前焦点」。当时 plan / build 本身的产出还在打磨、ship 自动化（git push / 飞书 MCP）一旦掺进来、踩坑面会同时变大、调试链路变长。先收敛到 `plan → build`、把这两 phase 跑稳之后再考虑后续 phase。
  - ⚠️ **不要再写"砍 ship 因为效果不稳"**——这是早期 commit message 里的错误表述、已统一更正
  - V0.5 起会重新引入"build 之后的 phase"、但形态变了（review、不是 ship）、见下方 V0.5 设计段
- **任务级 MCP 黑名单** `Task.disabledMcpServers`：UI 给每个任务一个开关、settings 加新 MCP 自动对所有任务生效、用户能按任务关掉某些 MCP（黑名单语义而不是白名单）
- **Settings 优化**：模型列表按钮不需要 API key 验证、MCP servers JSON 加 prismjs 高亮
- **AskUserDialog**：「Other」选中时同时显示其它 option（不是切换式）、textarea 移到下方、有底部间距
- **「补意见再跑」按钮**：文案改成更准确的「跟 AI 再聊聊」、对应 dialog 也调整、去掉过度繁琐提示

#### V0.3.4（2026-05-13 ~ 2026-05-14）：context 合进 plan

- **删 context phase、把上下文收集合进 plan phase**：`PhaseId = "plan" | "build"`、phase 序列 = `[plan, build]`
- 合并理由（用户实操后拍板）：分离 context / plan 价值未兑现、用户审 context 时的判断点跟审 plan 时重合、反而多审 1 次、多 ack 1 次、agent 也多写 1 份 artifact。合并后 plan 一气呵成：读上下文 → 扫仓库 → 出方案、用户只审 1 次。
- prompt 同步重写、把原 phase-1-context 内容并入 phase-2-plan
- artifact 结构变成 `artifacts/01-plan.md` + `artifacts/02-build.md`（原 `01-context.md` 概念删除）

#### V0.4（2026-05-15）：多角色 schema + 通用化 + chat 自由化

##### 4.1 多角色 schema

**核心动机**：飞书 story 是「跨角色共享」的——同一条 story 通常涉及前端 / 后端 / 数仓 / 测试 / 移动端、每个研发只关心其中一部分。之前 prompt / UI 把「前端」写死、扩到其他角色得到处改 prompt。

**改造**：

- **`Task.role: TaskRole`**：`types.ts` 加新枚举（当前仅 `"fe"`、未来扩 `be / data / mobile / qa`）+ `TASK_ROLE_LABEL` 中文映射、UI / prompt 统一来源
- **`task-fs.ts`**：`createTask` 默认 `role: "fe"`、`hydrateTask` 老数据兜底 `"fe"`、向后兼容老 task
- **`plan-runner.ts`**：`loadPhasePrompt` 把 `{{role}}` + `{{roleLabel}}` 注入 phase prompt、super-prompt 顶部多加一行「当前角色：xxx」提示
- **`phase-1-plan.md`**：明确「以 `{{roleLabel}}` 视角、为本地仓库出方案」、「只挑跟你这个角色相关的部分做」、列出当前角色 fe 的细化提示
- **`new-task-dialog.tsx`**：新建任务多一个「角色 \*」选择器（当前只有「前端」一项、保留 UI 以信号未来扩展）
- **路线图**：详见 `docs/MULTI-ROLE.md`（含扩 role 的 checklist）

##### 4.2 chat 自由化（用户拍板 2026-05-15）

**核心动机**：之前 chat 模式表单要求填标题 / 仓库 / 首条消息、还要点「启动 Chat」按钮才能进对话——「自由对话」却被表单卡得不自由。

**改造**：

- **表单全选填**：`new-task-dialog.tsx` chat 模式下标题 / 仓库 / 飞书链接 / 描述全可空、不填 `task-fs.createTask` 给默认值（标题占位「未命名对话 MM-DD HH:mm」、仓库默认 `os.homedir()`）
- **删 `/start-chat` 路由**：启动职责合并进 `/chat-reply`、用户在 UI 输入框发首条消息时后端自动 spawn agent
- **首条消息直接 inject prompt**：`chat-runner.buildInitialPrompt(task, skills, firstMessage?)` 加 firstMessage 参数、`runChatSession` 透传、agent 第一次 turn 就回答用户首条、答完才调 `wait_for_user` 进等待
  - 走过的弯路：先做了 `pendingFirstMessage` 队列（agent 起手 wait_for_user → 后端 race 消费）、但 wait_for_user 进来会让 task.status 短暂切 awaiting_user、UI 输入框闪可用、agent 还偏好 emit「正在调用 wait_for_user 等你」之类协议元叙述。直接塞 prompt 一步到位、彻底绕过 race
- **chat 模式也 inject contextDocs**：`buildInitialPrompt` 调 `renderContextDocsSection`、跟 plan 一致。`renderContextDocsSection` / `renderContextDocBody` / `TEXT_INLINE_INJECT_MAX` 从 `plan-runner.ts` 抽到 `src/lib/server/context-docs-prompt.ts`、plan / chat 共用
- **chat 模式详情页打开 ContextDocsPanel**：原本 `!isChatMode && <ContextDocsPanel>` 守卫拿掉、chat 任务也能随时加 / 删上下文

##### 4.3 字段统一：删 feishuUrl

**核心动机**：之前 plan 模式建任务用 `feishuStoryUrl` 字段、chat 模式用 `feishuUrl` 字段、`task-fs.createTask` 又只把 `feishuStoryUrl` 落 contextDocs——chat 模式用户填的「飞书需求文档链接」**两层都没拼进 agent prompt**、agent 看不到。

**改造**：

- 彻底删 `feishuUrl` 字段（`Task` / `NewTaskInput` / `TaskMeta` / API route / plan-runner 模板变量全砍）
- chat 模式表单 label 改「飞书项目链接（选填）」、复用 `feishuStoryUrl` 字段
- `createTask` 不分 mode、`feishuStoryUrl` 有就落「飞书 story」contextDoc

##### 4.4 代码质量大清扫（V0.4 同步做）

- 修 `chat-runner.ts` `buildInitialPrompt`：原本还在教 agent 走 `keep_alive_a/b/c`、chat 模式严重 prompt drift；重写跟 plan-runner 同款 V0.3.5 shell + curl long-poll
- 删 `prompts/phase-1-context.md` / `phase-2-plan.md` / `phase-3-build.md` / `phase-4-ship.md` 老文件（V0.3.4 起不再使用）
- 修 `phase-1-plan.md` / `phase-2-build.md` 内残留的 `keep_alive_a/b/c` 协议描述
- 修 `chat-mcp.ts` `ask_user` 工具 description：返回值从 `[USER_AWAITING]` 改为正确的 `[SHELL_WAIT_GUIDE]` + shell long-poll
- 修 `skills/context-docs-handler/SKILL.md`：4 phase 描述改 2 phase、`01-context.md` 改 `01-plan.md`
- 顶部导航 / metadata 改成「开发流水线」（之前几版叫过「前端需求自动化流水线」「项目级 AI Harness 平台」、用户拍板顶部 UI 用这个最简）
  - ⚠️ **「项目级 AI Harness 平台」仍是项目灵魂**：README.md 开头 / docs 文档都保留这个表述、不要因为顶栏简化就把灵魂去掉。Harness（缰绳）= 用确定性工具压 LLM 非确定性、是这个项目区别于「再造一个 Cursor」的核心命题
- `README.md` 整篇重写到 V0.4
- `DESIGN.md` 顶部 warning 改成完整版本演进表
- `chat-mcp.ts` GLOBAL_KEY bump 到 `__feAiFlowChatStateV6__`（dev 热重载不混入旧 V5 状态）

#### V0.3.5（2026-05-14 ~ 2026-05-15）：保活机制大重构 + race fix

**核心动机**：旧的 `keep_alive_a/b/c` MCP 轮转 + 50s timer 5-6 分钟必踩 anti-loop / SDK 内部超时、用户实测 12 / 15 分钟内必挂。深挖发现：

1. **MCP 工具调用有 60s 硬超时**（SDK 限制、跟模型无关）
2. **shell 工具没硬超时**（实测 `sleep 300` 能跑完、不踩 anti-loop）
3. **模型 bias**：`composer-2` 等模型 5 分钟没看到 stdout 新行就主动 summarize 退出

**新方案：shell + curl long-poll 取代 MCP 轮转**

- `wait_for_user` / `ask_user` MCP 工具**立即返回 shell 引导文本**（不阻塞、不 50s timer）、教 agent 调 `shell` 工具 `curl -sN '<base>/api/tasks/:id/wait-ack?token=…'`
- 新增路由 **`/api/tasks/[id]/wait-ack`**：长 HTTP 连接、`subscribeWaitAck` 拿 pendingMap 里的 promise、服务端 chunked write 每 60 秒一次 keepalive `[KEEPALIVE ts=...]`（普通文本行、防被 SDK shell-output-delta 过滤）、用户 ack 时 resolve promise → 写一行结果 + 关流 → curl exit → agent stdout 拿到结果推进
- **删 `keep_alive_a/b/c` 三件套** + 删 `wait_for_user` 重发拦截 / `[PROTOCOL_VIOLATION]` / 抗 anti-loop prompt 大段
- **prompt 加「钢铁纪律」段**：明确禁 agent 在 shell long-poll 期间 `read` 自己的 terminal 文件 / self-summarize / 提前退出
- wait-ack 路由配置：`runtime = "nodejs"` + `dynamic = "force-dynamic"` + `maxDuration = 3600`（撑 1 小时）
- **手动重连不自动 retry**：`Task.lastAgentId` 持久化（`task-fs.ts: setTaskLastAgentId`）+ 新路由 `/api/tasks/[id]/resume-waiting`：用户连接断了 UI 显示「继续监听」按钮、点了走 `Agent.resume(lastAgentId) + send("[RESUME]…")`、不自动重试（用户决定：避免 agent 反复踩坑、且老套餐 resume 也要 +1 send 配额）

**SDK 升级**：`@cursor/sdk` 1.0.10 → 1.0.13（怀疑修了 transport 重连、实际证明根因是网络、但保留）

**ask_user race fix（2026-05-15）**：

- 原版 `finalizeEntry` 立刻清 `tokenToTask` / `pendingMap`、触发严重 race：
  - agent 调 ask_user → 工具立即返回 SHELL_WAIT_GUIDE、agent 这边还要几秒才发起 shell + curl
  - 用户在 UI 早已看到弹窗、提交答案瞬间 → finalizeEntry 立刻清
  - 几秒后 agent 的 curl 才到 wait-ack 路由 → token 已不在表 → 返回 `[INVALID_TOKEN]` → agent 退 run
- **修复**：`finalizeEntry` resolve promise 后保留 60 秒 grace、晚到的 curl 还能 subscribe 到已 resolved 的 promise 立刻拿结果。`registerPendingEntry` 顶替时立即清旧 entry、不等 grace。新增 `forceCleanupEntry` 工具函数。
- 关键文件：`src/lib/server/chat-mcp.ts` 269-388 行（`GRACE_CLEANUP_MS` / `forceCleanupEntry` / `finalizeEntry` / `registerPendingEntry` / `subscribeWaitAck`）

#### 已知坑（V0.3.5 仍未解决）

- **代理偶发 ECONNRESET**：日志大量出现 `ConnectError: api2.cursor.sh ... Client network socket disconnected before secure TLS connection was established`、用户走科学上网工具 fake-ip 模式（`api2.cursor.sh → 198.18.0.x`）、节点偶发抽风、SDK 当 run error。**代码层无解、用户得换稳定代理节点 / 换协议**
- **dev mode hot reload 杀任务**：`pnpm start` 实际跑 `next dev`（看 `scripts/dev-open.mjs`、不是 prod）、改任何 watch 范围内的源文件就重启 server、跑中的任务被 `boot recovery` 标 failed。建议长任务用 `pnpm build && pnpm start:prod`
- **断线后只能手动「继续监听」**：不自动 retry 是用户决定（计费 + agent 反复踩坑 trade-off）

#### 待验证（用户要测）

- **端到端 demo 验证**：真飞书 story → 走完 plan + build 还没完整跑通一遍
- **V0.3.5 race fix 真实生效**：制造「用户答 ask_user 比 agent 调 curl 快」的极端场景、看 dev terminal 有没有 `[chat-mcp] subscribeWaitAck: ... entry 已 resolved（grace window）` 日志（race 命中 grace 拿到结果）
- **wait-ack 长连接稳定性**：故意不 ack、看能不能撑 5 / 10 / 15 / 30 分钟（无 ConnectError 干扰前提下）

#### 待打磨（未启动）

- **失败恢复**：现在只能「重启 workflow 从头」或「继续监听」、未来要支持「从某个 phase 续跑」（artifact 已落盘可复用）
- **自定义 workflow**：V0.2 写死 `feishu-story-impl`、未来支持多 workflow 注册
- **cost / token dashboard**

---
