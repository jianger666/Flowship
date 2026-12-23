/**
 * 组「可运行的 server 布局」公共函数（V0.7.0 抽出、给 Electron 发版链复用）
 *
 * 产出布局（destDir/）：
 *   server.js + .next/ + node_modules/   ← Next standalone 自包含产物（纯 JS、跨平台）
 *   prompts/ + skills/ + scripts/        ← 运行时按 process.cwd() 读、必须随包
 *
 * 为什么 standalone 能直接当布局根：server.js 启动时 process.chdir(__dirname)、
 * 所以 prompts/scripts 平铺在 server.js 旁、运行时 process.cwd() 全部命中。
 *
 * 消费方：
 * - Electron：scripts/assemble-electron-server.mjs（产物走 extraResources 进安装包）
 */
import { promises as fs } from "node:fs";
import path from "node:path";

import { assertPptxPatchInBundle } from "./pptx-patch-bundle.mjs";

const exists = async (p) => fs.access(p).then(() => true, () => false);

// verbatimSymlinks: true——standalone 的 node_modules 是 pnpm symlink 拓扑
// （顶层 next -> .pnpm/.../next、require 靠 .pnpm 内兄弟链接解析）、必须原样保留：
// - fs.cp 默认（verbatim:false）会把相对链接改写成「构建机绝对路径」死链
// - dereference:true 物化又会破坏 pnpm 兄弟解析（next 副本找不到 styled-jsx、踩过）
// Windows 产物的 symlink 兼容问题在 CI 侧解决：build job 用 node-linker=hoisted
// 装依赖、standalone 直接产实体平铺、根本没有 symlink（见 release.yml）
const cp = async (src, dest) => {
  await fs.mkdir(path.dirname(dest), { recursive: true });
  await fs.cp(src, dest, { recursive: true, verbatimSymlinks: true });
};

// 补 SDK 平台二进制包（nft 追不到、必须显式补）
// @cursor/sdk 运行时按 `@cursor/sdk-${platform}-${arch}` 动态拼名 require 平台包
// （含 Connect RPC native / ripgrep / 沙箱 helper）、Next file-tracing 静态分析追不到、
// 不进 standalone node_modules → 缺包时 SDK 连 API key exchange 直接 fetch failed
// （本地 electron:dist:test 打的包踩过、chat 全 status=error）。
// CI 在目标平台 job 用 npm install 补（release.yml）；本地打包走这里补「当前平台」包。
// isolated 下要铺两处链接：① .pnpm 内 @cursor/sdk 的兄弟链接（Node require 用）；
// ② 顶层 node_modules/@cursor/sdk-<平台>（SDK 的 platform-package-locator 只认这里，见函数内第 3 步）。
// 仅处理 pnpm symlink 拓扑（本地 isolated）；hoisted 平铺（CI ubuntu build）无 .pnpm、
// 跳过交 CI 补——对 CI 零影响。
// export 仅为单测（tests/assemble-server-platform-pkg.test.ts）直接构造 pnpm 夹具调用。
export const addSdkPlatformPackage = async (rootDir, destDir) => {
  const destPnpm = path.join(destDir, "node_modules", ".pnpm");
  if (!(await exists(destPnpm))) return; // hoisted 布局（CI）、交 CI npm install 补

  const platformPkg = `sdk-${process.platform}-${process.arch}`; // 如 sdk-darwin-arm64
  // 版本从已进包的 @cursor/sdk 主包读（平台包跟主包钉死同版本）
  let version;
  try {
    const raw = await fs.readFile(
      path.join(rootDir, "node_modules", "@cursor", "sdk", "package.json"),
      "utf8",
    );
    version = JSON.parse(raw).version;
  } catch {
    console.warn("[assemble] 读不到 @cursor/sdk 版本、跳过补平台包");
    return;
  }

  const srcEntity = path.join(
    rootDir,
    "node_modules",
    ".pnpm",
    `@cursor+${platformPkg}@${version}`,
  );
  if (!(await exists(srcEntity))) {
    console.warn(
      `[assemble] 本机缺 @cursor/${platformPkg}@${version}、跳过补包` +
        "（运行时 SDK 会 fetch failed、需 pnpm install 装上当前平台 SDK）",
    );
    return;
  }

  // 1. 拷平台包实体进 .pnpm
  await cp(srcEntity, path.join(destPnpm, `@cursor+${platformPkg}@${version}`));
  // 2. 在 @cursor/sdk 包的 node_modules/@cursor 下建 symlink 指向实体（复刻 pnpm 拓扑）
  const linkDir = path.join(
    destPnpm,
    `@cursor+sdk@${version}`,
    "node_modules",
    "@cursor",
  );
  if (await exists(linkDir)) {
    const linkPath = path.join(linkDir, platformPkg);
    await fs.rm(linkPath, { force: true, recursive: true }).catch(() => {});
    await fs.symlink(
      path.join(
        "..",
        "..",
        "..",
        `@cursor+${platformPkg}@${version}`,
        "node_modules",
        "@cursor",
        platformPkg,
      ),
      linkPath,
    );
  }
  // 3. 顶层 node_modules/@cursor/sdk-<平台> 也要有链接，指向实体。
  //    SDK 的 platform-package-locator 定位 tree-sitter（shell 命令分析）/ rg / cursorsandbox（沙箱 helper）
  //    时不走 require 解析：从入口脚本（server.js）所在目录起逐级向上找
  //    `node_modules/@cursor/sdk-<平台>/<相对路径>`（@cursor/sdk dist/cjs/index.js；1.0.31 与 1.0.37 算法一致）。
  //    第 2 步的兄弟链接只服务 Node 的 require、locator 看不到它；hoisted（CI）平台包本来就在顶层，
  //    所以只有本机 isolated 包缺——缺了三者全部定位失败，shell 命令分析静默降级为 parsingFailed
  //    （日志 `tree-sitter natives are unavailable`）、rg / 沙箱不可用。
  //    相对路径必须从「链接所在目录」算起，别写死层数（同 addRuntimePackage 的 scoped 链接）。
  const topLink = path.join(destDir, "node_modules", "@cursor", platformPkg);
  const entityPkgDir = path.join(
    destPnpm,
    `@cursor+${platformPkg}@${version}`,
    "node_modules",
    "@cursor",
    platformPkg,
  );
  await fs.mkdir(path.dirname(topLink), { recursive: true });
  await fs.rm(topLink, { force: true, recursive: true }).catch(() => {});
  await fs.symlink(path.relative(path.dirname(topLink), entityPkgDir), topLink);
  console.log(`[assemble] 已补 SDK 平台包 @cursor/${platformPkg}@${version}`);
};

// 递归删指定扩展名文件（sourcemap 瘦身用）
const removeFilesByExt = async (dir, ext) => {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) await removeFilesByExt(p, ext);
    else if (e.isFile() && e.name.endsWith(ext)) {
      await fs.rm(p, { force: true }).catch(() => {});
    }
  }
};

// Windows 安装慢瘦身（v1.9.13）：node_modules 里 1.5 万散文件逐个落盘 + Defender 逐个扫
// 是安装进度条卡死的真凶。Node 运行时只会加载 .js/.mjs/.cjs/.json/.node，
// 类型声明（.d.ts）/ 文档（.md）/ 测试与示例目录生产环境永远用不到——剪掉，
// 实测约减 1/3 文件数。只动 node_modules：.next / prompts / skills / scripts 不碰。
// 白名单思路太脆（漏一个运行时读的资源就炸），用黑名单：删“确定无用”的。
const PRUNE_FILE_RES = [
  /\.d\.([cm]?ts)$/, // 类型声明（ts/mts/cts 的声明变体；纯 .ts 源码保留、防极端包）
  /\.md$/, /\.markdown$/, /\.tsbuildinfo$/, /\.map$/, // .map：后补的运行时包没过全局瘦身、这里兜
]; // 注意：LICENSE 类文件故意不删（合规要求），反正没几个。
const PRUNE_DIR_NAMES = new Set([
  "__tests__", "test", "tests", "docs", "example", "examples",
  "coverage", ".github",
]);

const pruneNodeModulesJunk = async (nodeModulesDir) => {
  let removedFiles = 0;
  let removedBytes = 0;
  let removedDirs = 0;
  const walk = async (dir) => {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isSymbolicLink()) continue; // pnpm 链接拓扑不动（只处理实体）
      if (e.isDirectory()) {
        // Windows 路径大小写不敏感，Test/Docs 会漏网
        if (PRUNE_DIR_NAMES.has(e.name.toLowerCase())) {
          await fs.rm(p, { recursive: true, force: true }).catch(() => {});
          removedDirs++;
          continue;
        }
        await walk(p);
      } else if (e.isFile() && PRUNE_FILE_RES.some((re) => re.test(e.name))) {
        try {
          removedBytes += (await fs.stat(p)).size;
        } catch {
          // stat 失败不影响删除
        }
        await fs.rm(p, { force: true }).catch(() => {});
        removedFiles++;
      }
    }
  };
  await walk(nodeModulesDir);
  // MB 只算了文件、目录按个数报：文案分开写，免得把“删了多少”读成“省了多少字节”
  console.log(
    `[assemble] 瘦身：删垃圾文件 ${removedFiles} 个（文件约 ${(removedBytes / 1048576).toFixed(1)}MB）+ 垃圾目录 ${removedDirs} 个`,
  );
};

// pnpm 会把 optionalDependencies 也建成 node_modules 内层 symlink；不随包时目标不存在，
// 断链进包会让 mac codesign --verify 报 No such file。打包前清掉这类链接。
const removeBrokenSymlinks = async (dir) => {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isSymbolicLink()) {
      const target = await fs.readlink(p);
      const resolved = path.resolve(path.dirname(p), target);
      if (!(await exists(resolved))) {
        await fs.rm(p, { force: true }).catch(() => {});
      }
    } else if (e.isDirectory()) {
      await removeBrokenSymlinks(p);
    }
  }
};

const readJsonFile = async (p) => {
  try {
    return JSON.parse(await fs.readFile(p, "utf8"));
  } catch {
    return null;
  }
};

/**
 * 定位依赖实体。优先从 searchDir（父包的 node_modules）解析，找不到再回退根目录：
 * pnpm 里 ssh2 的 asn1 / bcrypt-pbkdf 只存在于 .pnpm/ssh2 包的 node_modules 内层、
 * 不在根 node_modules，必须按这个顺序找才能把依赖树补全。
 */
const locatePkgEntity = async (rootDir, pkgName, searchDir) => {
  const candidates = [];
  if (searchDir) candidates.push(path.join(searchDir, pkgName));
  candidates.push(path.join(rootDir, "node_modules", pkgName));

  for (const pkgPath of candidates) {
    const stat = await fs.lstat(pkgPath).catch(() => null);
    if (!stat) continue;
    if (stat.isSymbolicLink()) {
      const target = await fs.readlink(pkgPath);
      const resolved = path.resolve(path.dirname(pkgPath), target);
      // 实体目录 = .pnpm/<encoded>@<version>；向上找到 node_modules 的父级
      let entityDir = path.dirname(path.dirname(resolved));
      let dir = resolved;
      while (path.basename(dir) !== "node_modules") {
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
      if (path.basename(dir) === "node_modules") entityDir = path.dirname(dir);
      return { entityDir, pnpmName: path.basename(entityDir) };
    }
    if (stat.isDirectory()) return { entityDir: pkgPath, pnpmName: null };
  }
  return null;
};

/**
 * 脚本运行时包不在 Next 模块图里、file tracing 追不到，按依赖树显式补进 standalone。
 * 只补 dependencies：ssh2 的 cpu-features / nan 是 optionalDependencies，
 * 运行时 require 有 try/catch 降级、不随包（省掉原生二进制体积）。
 * export 仅为单测（tests/assemble-server-scoped-links.test.ts）直接构造 pnpm 夹具调用。
 */
export const addRuntimePackage = async (
  rootDir,
  destDir,
  pkgName,
  seen = new Set(),
  searchDir,
) => {
  const info = await locatePkgEntity(rootDir, pkgName, searchDir);
  if (!info) {
    console.warn(`[assemble] 本机缺 ${pkgName}、跳过补运行时包`);
    return;
  }
  const seenKey = info.pnpmName ?? pkgName;
  if (seen.has(seenKey)) return;
  seen.add(seenKey);

  const pkgDir = info.pnpmName
    ? path.join(info.entityDir, "node_modules", pkgName)
    : info.entityDir;
  const pkgJson = await readJsonFile(path.join(pkgDir, "package.json"));
  const depsDir = info.pnpmName
    ? path.join(info.entityDir, "node_modules")
    : path.join(rootDir, "node_modules");
  for (const dep of Object.keys(pkgJson?.dependencies ?? {})) {
    await addRuntimePackage(rootDir, destDir, dep, seen, depsDir);
  }

  const destEntity = info.pnpmName
    ? path.join(destDir, "node_modules", ".pnpm", info.pnpmName)
    : path.join(destDir, "node_modules", pkgName);
  await cp(info.entityDir, destEntity);

  if (info.pnpmName) {
    const linkPath = path.join(destDir, "node_modules", pkgName);
    await fs.mkdir(path.dirname(linkPath), { recursive: true });
    await fs.rm(linkPath, { force: true, recursive: true }).catch(() => {});
    // 相对路径必须从「链接所在目录」算起：scoped 包（@scope/name）的链接在 node_modules/@scope/ 下、
    // 比非 scoped 多一层目录。曾经写死 ".pnpm/…"，scoped 包指到 node_modules/@scope/.pnpm/…（不存在），
    // 断链后被下面 assembleServerLayout 的 removeBrokenSymlinks 清掉——顶层 @earendil-works/* 等全丢，
    // pi 后端运行时 MODULE_NOT_FOUND（本机 isolated 打包踩过；CI 用 hoisted 不走这个分支所以没暴露）。
    // 非 scoped 包（ssh2 / pg）算出来仍是 ".pnpm/…"，产物与修复前逐字节一致。
    const entityPkgDir = path.join(
      destDir,
      "node_modules",
      ".pnpm",
      info.pnpmName,
      "node_modules",
      pkgName,
    );
    await fs.symlink(path.relative(path.dirname(linkPath), entityPkgDir), linkPath);
  }
  console.log(`[assemble] 已补运行时包 ${pkgName}`);
};

export const assembleServerLayout = async (rootDir, destDir) => {
  const standaloneDir = path.join(rootDir, ".next", "standalone");
  if (!(await exists(standaloneDir))) {
    throw new Error("缺 .next/standalone——先跑 BUILD_STANDALONE=1 pnpm build");
  }

  // ---------- 0. pptx 渲染引擎的补丁必须真的在产物里（先于任何拷贝：不通过就别动 destDir） ----------
  // 补丁只在 `pnpm install` 时才会打到依赖上、npm / yarn 装的是没补丁的原版；而且生产产物里注释会被压缩器删光，
  // 不能靠 grep flowship-patch 确认——这里按压缩后仍在的代码形状核对（见 pptx-patch-bundle.mjs 头注释）。
  await assertPptxPatchInBundle(path.join(rootDir, ".next", "static"));

  // ---------- 1. standalone 产物 ----------
  await fs.rm(destDir, { recursive: true, force: true });
  await cp(standaloneDir, destDir);
  // standalone 不带静态资源、官方要求手动拷（没 public/ 目录就只拷 .next/static）
  await cp(
    path.join(rootDir, ".next", "static"),
    path.join(destDir, ".next", "static"),
  );
  // Next 15.5.20 standalone 已知坑：webpack-runtime.js 引用 ./chunks/vendor-chunks/*、
  // 但 standalone 产物缺该目录（file tracing 漏了它）→ 内置 server 启动直接
  // MODULE_NOT_FOUND（「启动超时：内部服务 30 秒内没有就绪」）。源 .next/server/
  // 下 vendor-chunks/ 是有的、显式补拷兜底（目录可能因版本/配置不存在、条件拷贝）。
  const vendorChunksSrc = path.join(rootDir, ".next", "server", "vendor-chunks");
  if (await exists(vendorChunksSrc)) {
    await cp(
      vendorChunksSrc,
      path.join(destDir, ".next", "server", "vendor-chunks"),
    );
  }
  if (await exists(path.join(rootDir, "public"))) {
    await cp(path.join(rootDir, "public"), path.join(destDir, "public"));
  }

  // 隐私剔除：file tracing 会把本机 data/（任务数据 + mcp-oauth 凭证）一并拖进
  // standalone、绝对不能随包分发——无条件删掉、首次运行自动重建空目录
  await fs.rm(path.join(destDir, "data"), { recursive: true, force: true });

  // 瘦身：sourcemap 生产运行时用不到（报错栈不映射也够定位）、随包纯死重
  await removeFilesByExt(destDir, ".map");

  // ---------- 2. 运行时按 cwd 读的目录（tracing 对动态 fs 读不保证、显式拷一遍兜底） ----------
  await cp(path.join(rootDir, "prompts"), path.join(destDir, "prompts"));
  await cp(path.join(rootDir, "skills"), path.join(destDir, "skills"));
  // ssh-exec / pg-exec：公司环境执行脚本（agent 用 shell 调、密码脚本内读配置）
  await cp(
    path.join(rootDir, "scripts", "ssh-exec.mjs"),
    path.join(destDir, "scripts", "ssh-exec.mjs"),
  );
  await cp(
    path.join(rootDir, "scripts", "pg-exec.mjs"),
    path.join(destDir, "scripts", "pg-exec.mjs"),
  );
  // memory-worker.mjs：全局记忆独立 SQLite Worker 进程
  await cp(
    path.join(rootDir, "scripts", "memory-worker.mjs"),
    path.join(destDir, "scripts", "memory-worker.mjs"),
  );
  // ship-repo-push.sh：提测推仓辅助脚本（action-ship / action-ship-update 用绝对路径调用）
  if (await exists(path.join(rootDir, "scripts", "ship-repo-push.sh"))) {
    await cp(
      path.join(rootDir, "scripts", "ship-repo-push.sh"),
      path.join(destDir, "scripts", "ship-repo-push.sh"),
    );
  }
  // 这两个脚本模块加载时就 require、Next 没有任何 import 会把它们带进 standalone
  await addRuntimePackage(rootDir, destDir, "ssh2");
  await addRuntimePackage(rootDir, destDir, "pg");

  // pi（自定义 provider 后端）是 external + bundler-opaque 动态 import（./api/* ./providers/*），
  // nft 静态分析追不到这些子路径、运行时 lazy import 会 MODULE_NOT_FOUND——整包补。
  // cursor 默认路径不加载 pi、对存量包行为/启动无影响（只是体积增加）。
  await addRuntimePackage(rootDir, destDir, "@earendil-works/pi-coding-agent");

  // ---------- 3. SDK 平台二进制包（standalone trace 漏的 optional 平台包）----------
  await addSdkPlatformPackage(rootDir, destDir);

  // 兜底：剪掉未随包的 optional 依赖断链，避免 mac codesign --verify 失败
  await removeBrokenSymlinks(destDir);
  // Windows 安装慢瘦身：剪 node_modules 垃圾文件（类型声明/文档/测试目录）
  await pruneNodeModulesJunk(path.join(destDir, "node_modules"));
  // 瘦身冒烟：黑名单删错了这里直接炸、不带病进安装包（server 起不来比包大 10MB 严重得多）
  for (const critical of [
    "server.js",
    path.join(".next", "BUILD_ID"),
    path.join("node_modules", "next", "package.json"),
  ]) {
    if (!(await exists(path.join(destDir, critical)))) {
      throw new Error(`[assemble] 瘦身后缺关键文件 ${critical}、拒绝产出`);
    }
  }
};
