/**
 * Node-only 启动钩子（由 `instrumentation.ts` 在 NEXT_RUNTIME=nodejs 时动态加载）。
 *
 * 拆出来是为了不让 Turbopack 把 `process.on` / `node:*` 编进 Edge graph——
 * turbo 会编译 instrumentation 给 Edge，静态 import 会把整棵 server 模块树拖进去刷警告。
 */

export const registerNode = (): void => {
  console.log(
    `[boot] instrumentation uptime=${Math.round(process.uptime() * 1000)}ms`,
  );
  // 防重复注册：dev HMR / 多次 register 时 listener 会累积、触发 MaxListenersExceededWarning
  // 跟 chat-mcp 一样用 globalThis 挂单例标记
  const g = globalThis as typeof globalThis & {
    __flowshipGlobalHandlers?: boolean;
  };
  if (g.__flowshipGlobalHandlers) return;
  g.__flowshipGlobalHandlers = true;

  process.on("unhandledRejection", (reason) => {
    console.error(
      "[instrumentation] 未处理的 Promise rejection（已兜底、进程不退）：",
      reason,
    );
  });

  // 事件循环延迟 / 利用率 / GC 采样（每秒一个点；run 汇总记录取「send→结束」窗口，
  // 慢秒另落 loop-lag.jsonl）。用来区分「UI 卡」是模型 / 网络慢、还是服务端主线程被占住。
  // 幂等、unref 定时器、开销可忽略；失败只 warn——观测不能影响启动。
  void import("./lib/server/loop-lag")
    .then((m) => m.startLoopLagSampler())
    .catch((err) => {
      console.warn(
        "[instrumentation] 事件循环采样启动失败（不阻断）:",
        err instanceof Error ? err.message : err,
      );
    });

  // 内置浏览器 IPC 桥：尽早发 hello 握手（hello-ack 要在用户第一次开会话之前就位，
  // 工具注册是同步判 isAvailable 的）。只加载轻量的 bridge.ts（只依赖类型与设置读取）——
  // 重逻辑（handback 注入）走飞书 bootstrap 同一个锚点，原因见下面「飞书桥接不能挂这里」。
  // 没有 IPC 通道（dev:web / 纯 headless）时 initBrowserBridge 立刻返回；失败只 warn、不阻断启动。
  void import("./lib/server/browser/bridge")
    .then((m) => m.initBrowserBridge())
    .catch((err) => {
      console.warn(
        "[instrumentation] 内置浏览器桥启动失败（不阻断）:",
        err instanceof Error ? err.message : err,
      );
    });

  // 电脑操作（Computer Use）IPC 桥与 fail-closed 设置缓存初始化
  void import("./lib/server/computer/bridge")
    .then((m) => m.initComputerBridge())
    .catch((err) => {
      console.warn(
        "[instrumentation] 电脑操作桥启动失败（不阻断）:",
        err instanceof Error ? err.message : err,
      );
    });
  void import("./lib/server/computer/settings")
    .then((m) => {
      m.watchComputerUseSettings();
      return m.refreshComputerUseSettings();
    })
    .catch((err) => {
      console.warn(
        "[instrumentation] 电脑操作开关初始化失败（不阻断）:",
        err instanceof Error ? err.message : err,
      );
    });

  // test 实例的 lark-cli 配置隔离（2026-07-19 用户拍板）：
  // lark-cli 默认读全局 ~/.lark-cli/config.json——test 和正式会绑同一个飞书机器人、
  // 事件互抢。test 实例把配置目录指到独立目录（绑独立机器人）；
  // 正式实例不动（继续用全局配置）。放 instrumentation 最早期、先于一切 lark-cli spawn。
  //
  // ⚠️ 目录不能放数据目录（Application Support）下：路径带空格会触发 lark-cli
  // 1.0.68 event bus daemon fork bug（daemon 秒挂、bus.log 空、consume 报
  // 「bus did not become ready within 3s」——2026-07-19 无空格路径对照实验实锤），
  // 所以放 home 下无空格的 ~/.lark-cli-flowship-test。
  {
    const dataDir = process.env.FLOWSHIP_DATA_DIR ?? "";
    const isTest =
      process.env.FLOWSHIP_TEST === "1" || dataDir.includes("fe-ai-flow-test");
    if (isTest && !process.env.LARKSUITE_CLI_CONFIG_DIR) {
      // HOME 在 mac/linux 恒有；兜底 USERPROFILE 兼容 Windows
      const home = process.env.HOME ?? process.env.USERPROFILE ?? "";
      if (home) {
        process.env.LARKSUITE_CLI_CONFIG_DIR = `${home}/.lark-cli-flowship-test`;
        console.log(
          `[instrumentation] test 实例 lark-cli 配置隔离 → ${process.env.LARKSUITE_CLI_CONFIG_DIR}`,
        );
      }
    }
  }

  // PATH 补全前半段（pin 前缀）：内置飞书 CLI bin + SDK 平台包 rg。
  // 后半段登录 shell 合并（spawn shell 最长 10s）已搬到就绪后预热（见 boot-warmup.ts）——
  // 启动窗口只留 pin、不抢冷盘；合并仍在 pin 之后（去重保序），顺序没变。
  void import("./lib/server/feishu-cli").then((m) => m.injectFeishuCliPath());
  void import("./lib/server/sdk-platform-bin").then((m) => m.injectSdkRgPath());

  // P0-02：启动幂等收紧密钥文件权限（config.json 0600 / mcp-oauth 0700+0600）；
  // hardenConfigFilePerms 同时清掉崩溃遗留的 config.json 原子写临时文件（含明文凭据、脱敏源不覆盖，K3-08）。
  // 失败只 warn、不阻断启动；日志不含文件内容
  void import("./lib/server/settings-fs").then((m) => m.hardenConfigFilePerms());
  void import("./lib/server/mcp-oauth").then((m) => m.hardenMcpOAuthPerms());

  // 2026-11-27：内置浏览器的开关出厂改成全开——老用户盘上显式写着 false 的 5 项一次性翻回 true
  // （标记文件保证只翻一次、之后尊重用户自己关的；见 migrate-browser-defaults.ts）。
  // 放这里而不是就绪后的预热：要赶在设置页第一次读 config.json 之前落盘，免得界面先显示旧值；
  // 不重——标记已在时每次启动只多一次 stat + 读一份几十字节的标记（不碰 config.json，除非上次被打断过）。失败只 warn、不阻断启动
  void import("./lib/server/migrate-browser-defaults")
    .then((m) => m.migrateBrowserDefaultsOn())
    .catch((err) => {
      console.warn(
        "[instrumentation] 内置浏览器默认值迁移失败（不阻断）:",
        err instanceof Error ? err.message : err,
      );
    });

  // GitLab token → process.env.FLOWSHIP_GITLAB_TOKEN（agent shell 继承、不再读 config.json，见 git-token-env.ts）。
  // 放 instrumentation：agent 起前就要就位（重启后恢复的会话 / 飞书触发的会话不一定经设置保存或会话启动路径）。
  // 只读 config.json 的 gitToken 一个字段；读失败（损坏等）不动 env；失败只 warn、不阻断启动。
  void Promise.all([
    import("./lib/server/settings-fs"),
    import("./lib/server/git-token-env"),
  ])
    .then(async ([settingsFs, gitTokenEnv]) => {
      gitTokenEnv.syncGitTokenEnvFromSettingsResult(
        await settingsFs.readSettingsFile(),
      );
    })
    .catch((err) => {
      console.warn(
        "[instrumentation] 同步 GitLab token 环境变量失败（不阻断）:",
        err instanceof Error ? err.message : err,
      );
    });

  // 非生产兜底（pnpm dev:web / 纯 node 起服）：没有 Electron 壳调 /api/boot-warmup，
  // 不兜的话 dev 下迁移/预置/组库同步/目录预热全丢。setImmediate 让出启动窗口，
  // 语义与壳触发一致；预热模块之前就在本包图里（刚从上面搬走），无新打包风险。
  if (process.env.NODE_ENV !== "production") {
    setImmediate(() => {
      void import("./lib/server/boot-warmup")
        .then((m) => m.runBootWarmup())
        .catch((err) => {
          console.warn(
            "[instrumentation] dev 预热触发失败（不阻断）:",
            err instanceof Error ? err.message : err,
          );
        });
    });
  }

  // ⚠️ 飞书桥接 bootstrap **不能**挂这里（2026-07-19 dev 冒烟踩过）：
  // bridge 模块图经 router/card-action → chat-inject → chat-runner 静态引到 @cursor/sdk，
  // 而 instrumentation 的 webpack bundle 不吃 serverExternalPackages——SDK 的
  // `lazy ^./` 动态导入会让 webpack 去解析 dist 里的 .d.ts.map、ModuleParseError
  // 毒化整个 server 编译（所有路由 500、build 同挂）。
  // → bootstrap 改挂在 route 模块加载时（见 /api/tasks 与 /api/feishu-bridge/status），
  //   route bundle 吃 serverExternalPackages、SDK 保持 external。
};
