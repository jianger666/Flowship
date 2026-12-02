/**
 * 一次性迁移（2026-11-27 用户拍板）：内置浏览器的 5 个「放开型」开关出厂改成全开之后，
 * 把盘上显式写着 false 的那几项翻成 true。
 *
 * 为什么光改默认值不够：旧版设置页在 config.json 不存在时，会把整套 DEFAULT_SETTINGS
 * （当时这 5 项全是 false）整包写进盘（local-store 的 initSettings → PUT）。
 * 所以几乎每台装过 Flowship 的机器上，这 5 项都是「显式 false」——只有缺省 / 脏值才走新默认，
 * 显式 false 一律照旧，只改默认值对老用户一点用没有。
 * 盘上的 false 里，「当初顺手落盘的默认值」和「用户自己关的」分不开；用户的决定是
 * 「现在用户还少，全部打开」，所以整体翻一次。
 *
 * 只做一次、之后尊重用户的选择：
 * - 靠数据目录里的标记文件 `migrations/<id>`，**不能**放进 config.json——
 *   客户端整对象 PUT 前的 normalizeSettings 只认已知字段、未知键会被洗掉，
 *   标记一丢就会每次启动都翻、用户永远关不掉。
 * - 次序是「先写标记、再翻开关」：标记写不进去（只读盘 / 权限）就整个不做——
 *   宁可不迁移，也不能在每次启动时重翻用户的选择。
 * - 翻的那一步失败：重读 config.json 确认到底翻没翻（见 settleFailedFlip）——确认没翻成就**撤回标记**、下次启动再试一次。
 *   先写标记的唯一价值是防「标记写不进去 → 每次启动重翻」，不是防翻失败；翻都没翻成还留着标记，这台机器就永久停在 false 了
 *   （Windows 杀软占着 config.json 的句柄、rename 重试只有约 3 秒，而迁移恰好跑在「更新后第一次启动」）。
 *   代价：失败那次到下次启动之间，用户若恰好在设置页刻意关掉其中一项，重试时会被翻回——窗口很窄（只有翻失败的机器），可以接受。
 * - 标记里留一份记录：写标记时是 `willFlip`（准备翻哪几项），翻成功后改写成 `flipped`（实际翻了哪几项）——
 *   `.bak` 每次设置保存都会滚动、只活到下一次保存，这份记录是用户 / 支持唯一能事后查到「之前关掉的被翻回去了」的地方。
 *   `flipped` 只有「patch 返回成功之后写的那一笔」是精确的；另有两处是**按盘上当前值推断**的、都带 `inferred: true`（别当精确审计读）：
 *   崩溃窗口的补记（见下）、`settleFailedFlip` 的「重读确认已翻成」（分不清是这次的 patch 落了盘、还是同一瞬间别处把它们全打开了）。
 * - **崩溃窗口**（r37）：写完 `willFlip` 标记到翻完开关之间进程被杀，标记是在的、开关没翻。下次启动不能把「标记在」一律当做完了——
 *   标记里只有 `willFlip`（非空）、没有 `flipped`，就读一眼 config.json：`willFlip` 里的键**全部**仍是显式 false → 补翻一次；
 *   有任何一个已经不是 false（翻成了只是 `flipped` 没记上，或用户之后动过）→ 不翻、只补记 `flipped`——这一笔是**按盘上当前值推断的**
 *   （`willFlip` 里现在是 true 的那几项），分不清「迁移翻的」和「用户自己开的 / 翻了之后又关掉的」，所以带 `inferred: true`，别当精确审计读（第 38 轮评审 P3-4）。
 *   残余风险：「翻成功了、最后改写 `flipped` 那一步也失败、用户又恰好把 **5 项全部** 手动关掉」——此时会被再翻一次；窗口比翻失败那一支更窄，接受。
 *   `willFlip` 为空（全新安装 / 没有要翻的）是终态标记，不重试。读不懂内容的标记（手改坏了）按「做过了」处理、不动。
 * - **同一进程里的并发调用共用一次执行**（{@link migrateBrowserDefaultsOn} 的单飞）：否则两路都读到「标记不在」、各写一次 `willFlip`、各翻一遍，
 *   `flipped` 记录互相覆盖。靠 globalThis 上的 Promise（Next dev 的热更新 / 多份模块实例也拦得住）；跑完就放掉（成功 / 失败 / 意外抛错都放），下一次调用照常走标记判定。
 *   **只管同一进程**：跨进程不保护——两个 server 进程同时指着同一个数据目录起来（桌面包自己有单实例锁，`electron-app/main.js` 的 `requestSingleInstanceLock`；
 *   手动另起一个 server 才会撞上）、都读到「标记不在」时，各写一遍 `willFlip`、各翻一遍。翻的是同一个值、patch 幂等，最坏只是 `flipped` 记录被后写的覆盖；
 *   窗口是毫秒级，用户来不及在两次翻之间关掉某一项。
 * - 翻开关走 patchSettingsFile（与设置页保存同一条路：写锁内读改写、校验、`.bak` 备份上一版、原子写、通知订阅者），
 *   迁移前的取值在 config.json.bak 里还找得到（直到下一次保存把它滚掉）。
 *
 * 范围（只翻这 5 项、且只翻 `=== false` 的）：
 * - 不碰「本来就默认开」的两项（browserTrustLoopbackCerts / browserNetworkBodyRead）：它们落盘的默认值就是 true，
 *   显式 false 只可能是用户自己关的；
 * - 不碰电脑操作两项（不属于内置浏览器）、标签页上限；
 * - config.json 不存在（全新安装）→ 只写标记：设置页首次初始化会把新默认（全开）写进去；
 * - 读不了 config.json（损坏 / 权限）→ 不写标记、不动盘，下次启动再试。
 *
 * 启动时机：instrumentation-node 里 server 一起来就跑——要赶在设置页第一次读 config.json 之前落盘，
 * 免得界面先显示旧值。做完之后每次启动多一次 stat、外加读并解析那份几十字节的标记（看有没有被打断过的 `willFlip`，见「崩溃窗口」）；
 * 标记是完整的（有 `flipped`、或 `willFlip` 为空）就到此为止，不读 config.json。
 */

import { promises as fs } from "node:fs";
import path from "node:path";

import {
  dataRoot,
  describeConfigReadError,
  writePrivateFileAtomic,
} from "./data-root";
import { patchSettingsFile, readSettingsFile, settingsReadReasonKind } from "./settings-fs";

/** 迁移编号：以后要换规则就换新编号（v2），旧标记拦不住新迁移 */
export const BROWSER_DEFAULTS_ON_MIGRATION_ID = "browser-defaults-on-v1";

/**
 * 出厂改成默认开的 5 项（与 local-store 的 DEFAULT_SETTINGS、server browser/settings.ts 的默认同一份清单）。
 * 刻意不含 browserTrustLoopbackCerts / browserNetworkBodyRead（本来就默认开）、computerUse*（电脑操作）、browserMaxTabs。
 */
export const BROWSER_DEFAULTS_ON_FLAGS = [
  "browserEvaluateEnabled",
  "browserRecordInputValues",
  "browserStorageAccess",
  "browserPagePermissions",
  "browserAdvancedTools",
] as const;

export type BrowserDefaultsMigrationResult =
  /** 标记已在：以前做过了，不再动（用户之后关掉的 false 一律尊重） */
  | { status: "already-done" }
  /** 没有 config.json（全新安装）：只写了标记 */
  | { status: "fresh-install" }
  /** 5 项里没有显式 false：只写了标记，config.json 原样不动 */
  | { status: "nothing-to-flip" }
  /** 已把 flipped 里的键从 false 翻成 true（含「上次翻到一半被打断、这次补翻」） */
  | { status: "migrated"; flipped: string[] }
  /** 这次没迁移（读不了 / 标记写不进去 / 翻的时候失败），原因进日志；翻失败且确认没翻成时标记已撤回、下次启动会重试 */
  | { status: "skipped"; reason: string };

const markerPath = (): string =>
  path.join(dataRoot(), "migrations", BROWSER_DEFAULTS_ON_MIGRATION_ID);

type MarkerState = "present" | "absent" | { error: string };

const readMarkerState = async (): Promise<MarkerState> => {
  try {
    await fs.stat(markerPath());
    return "present";
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    // ENOTDIR：`migrations` 被一个同名文件占了——按「没有标记」往下走，写标记那步会失败、整个跳过
    if (code === "ENOENT" || code === "ENOTDIR") return "absent";
    return { error: describeConfigReadError(err) };
  }
};

/** 标记里的记录：willFlip（准备翻的键）/ flipped（实际翻了的键）。读不懂 → null */
const readMarkerRecord = async (): Promise<{ at: string; willFlip?: string[]; flipped?: string[] } | null> => {
  try {
    const raw = JSON.parse(await fs.readFile(markerPath(), "utf-8")) as Record<string, unknown>;
    const strs = (v: unknown): string[] | undefined =>
      Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : undefined;
    return {
      at: typeof raw.at === "string" ? raw.at : new Date().toISOString(),
      willFlip: strs(raw.willFlip),
      flipped: strs(raw.flipped),
    };
  } catch {
    return null;
  }
};

/** 写盘失败只报错误码（EACCES / ENOSPC…）、不报 message——message 可能夹带路径或文件内容 */
const errorKind = (err: unknown): string => {
  const code = (err as NodeJS.ErrnoException)?.code;
  return typeof code === "string" ? code : "未知错误";
};

const skip = (reason: string): BrowserDefaultsMigrationResult => {
  console.warn(`[migrate-browser-defaults] 本次跳过：${reason}`);
  return { status: "skipped", reason };
};

/** 标记文件内容：id + 时间 + 一份「翻了哪几项」的记录（willFlip = 准备翻、flipped = 实际翻了） */
const writeMarker = (
  at: string,
  record: { willFlip: string[] } | { flipped: string[]; inferred?: true },
): Promise<void> =>
  writePrivateFileAtomic(
    markerPath(),
    `${JSON.stringify({ id: BROWSER_DEFAULTS_ON_MIGRATION_ID, at, ...record })}\n`,
  );

const migratedLog = (flipKeys: string[]): void => {
  console.log(
    `[migrate-browser-defaults] 内置浏览器开关改为出厂全开：已把 ${flipKeys.join("、")} 从 false 翻成 true（迁移前的取值留在 config.json.bak）`,
  );
};

/**
 * 翻开关失败之后收尾：重读 config.json 确认到底翻没翻，再决定标记的去留。
 * - 其实已经翻成了（失败发生在落盘之后，比如通知订阅者抛错）→ 当成功，标记留着、记下 `flipped`（带 `inferred`：这是按盘上当前值推断的）；
 * - 确认没翻成（要翻的键还是显式 false / config.json 读不了 / 不见了）→ 撤回标记，下次启动再试一次；
 * - 一部分键被别处改过（并发保存等）→ 保守：留着标记、不再补翻。
 */
const settleFailedFlip = async (
  flipKeys: string[],
  at: string,
  reason: string,
): Promise<BrowserDefaultsMigrationResult> => {
  const after = await readSettingsFile();
  if (after.status === "ok") {
    const values = flipKeys.map((key) => after.settings[key]);
    if (values.every((v) => v === true)) {
      // 「确认已翻成」是按盘上当前值推断的（分不清是这次的 patch 落了盘、还是同一瞬间别处把它们全打开了）：
      // 与崩溃窗口那条补记同口径，带 inferred（第 39 轮评审 P3-4）
      await writeMarker(at, { flipped: flipKeys, inferred: true }).catch(() => undefined);
      console.warn(`[migrate-browser-defaults] ${reason}，但重读确认已经翻成`);
      migratedLog(flipKeys);
      return { status: "migrated", flipped: flipKeys };
    }
    if (!values.every((v) => v === false)) {
      // 标记留着（只有 willFlip）：下次启动核对到「已不全是 false」→ 不补翻、只补记 flipped（resumeIfInterrupted）
      return skip(`${reason}，config.json 同时被改动过、标记保留、不再补翻`);
    }
  }
  // 没翻成：撤回标记，下次启动重试
  try {
    await fs.rm(markerPath(), { force: true });
  } catch (err) {
    // 标记没撤掉（只有 willFlip）：下次启动按「被打断」的同一条路核对（resumeIfInterrupted）——要翻的几项仍全是 false 就补翻一次
    // （r37 之后是这样；此前这里写「不再补翻」，文案没跟上，第 38 轮评审 P3-4）
    return skip(`${reason}，撤回标记也失败（${errorKind(err)}）、标记留着，下次启动再核对：要翻的几项仍全是 false 就补翻`);
  }
  return skip(`${reason}，已撤回标记、下次启动重试`);
};

/**
 * 翻开关 + 收尾：成功就把标记改写成 `flipped`；失败交给 settleFailedFlip（确认没翻成就撤回标记）。
 * 调用时 `willFlip` 标记必须已经在盘上（正常路径刚写完；崩溃恢复路径是上次留下的）。
 */
const flipKeysNow = async (
  flipKeys: string[],
  at: string,
): Promise<BrowserDefaultsMigrationResult> => {
  const patch: Record<string, boolean> = {};
  for (const key of flipKeys) patch[key] = true;
  try {
    const result = await patchSettingsFile({ patch });
    if (result.status !== "ok") {
      const reason =
        result.status === "unreadable"
          ? `config.json 读不了（${settingsReadReasonKind(result.reason)}）`
          : "config.json 不见了";
      return settleFailedFlip(flipKeys, at, reason);
    }
  } catch (err) {
    return settleFailedFlip(flipKeys, at, `写 config.json 失败（${errorKind(err)}）`);
  }

  // 记一笔「实际翻了哪几项」（尽力而为：写不进去也不影响迁移结果，标记里还留着 willFlip）
  await writeMarker(at, { flipped: flipKeys }).catch(() => undefined);
  migratedLog(flipKeys);
  return { status: "migrated", flipped: flipKeys };
};

/**
 * 标记已在：绝大多数情况是做完了。只有「`willFlip` 非空、且没有 `flipped`」才可能是被打断的（见头注释「崩溃窗口」）——
 * 此时核对 config.json：`willFlip` 里的键全部仍是显式 false → 补翻；否则不翻、只补记 `flipped`。
 * 标记里的键名只认迁移清单里的（标记被改过也翻不到别的键）。
 */
const resumeIfInterrupted = async (): Promise<BrowserDefaultsMigrationResult> => {
  const rec = await readMarkerRecord();
  if (!rec || rec.flipped || !rec.willFlip) return { status: "already-done" };
  const keys = rec.willFlip.filter((k) => (BROWSER_DEFAULTS_ON_FLAGS as readonly string[]).includes(k));
  if (keys.length === 0) return { status: "already-done" }; // 空 willFlip = 全新安装 / 没有要翻的：终态标记

  const current = await readSettingsFile();
  if (current.status === "error") {
    return skip(`上次迁移可能被打断过，但 config.json 读不了（${settingsReadReasonKind(current.reason)}），下次启动再核对`);
  }
  if (current.status === "missing") return { status: "already-done" };
  if (!keys.every((k) => current.settings[k] === false)) {
    // 至少有一项已经不是显式 false：翻成了（只是没记上）或用户之后动过——一律不翻，补记一笔免得下次再核对
    // 只能按当前值推断（分不清迁移翻的 / 用户自己开的 / 翻了又关掉的），所以带 inferred，审计读它时知道是推断
    await writeMarker(rec.at, { flipped: keys.filter((k) => current.settings[k] === true), inferred: true }).catch(() => undefined);
    return { status: "already-done" };
  }
  console.warn(
    "[migrate-browser-defaults] 上次迁移在写完标记之后、翻开关之前被打断（标记里只有 willFlip、这几项仍全是 false），这次补翻",
  );
  return flipKeysNow(keys, rec.at);
};

/**
 * 执行迁移（幂等：标记在就是 no-op；唯一的例外是上次被打断，见 resumeIfInterrupted）。不抛：能预见的失败都折成 `skipped`。
 * 日志只含键名与错误类别，不含 config.json 的任何内容。
 * 对外入口 {@link migrateBrowserDefaultsOn} 在它外面包了一层同进程单飞。
 */
const runMigration = async (): Promise<BrowserDefaultsMigrationResult> => {
  const marker = await readMarkerState();
  if (marker === "present") return resumeIfInterrupted();
  if (marker !== "absent") return skip(`标记文件读不了（${marker.error}）`);

  // 先看一眼盘：读不了就不写标记（下次启动再试）。
  // 新装 / 没有要翻的也要写标记——之后用户自己关掉的 false 才不会在下次启动被翻回来。
  const current = await readSettingsFile();
  if (current.status === "error") {
    // reason 里有 message（带用户目录绝对路径）：只留类别，与文件头「日志只含键名与错误类别」一致
    return skip(`config.json 读不了（${settingsReadReasonKind(current.reason)}）`);
  }

  const flipKeys: string[] = [];
  if (current.status === "ok") {
    for (const key of BROWSER_DEFAULTS_ON_FLAGS) {
      if (current.settings[key] === false) flipKeys.push(key);
    }
  }

  // 先写标记、再翻：标记写不进去就整个不做（见文件头）
  const at = new Date().toISOString();
  try {
    await writeMarker(at, { willFlip: flipKeys });
  } catch (err) {
    return skip(
      `标记文件写不进去（${errorKind(err)}），为了不在每次启动时重翻用户的选择，整个不做`,
    );
  }

  if (current.status === "missing") return { status: "fresh-install" };
  if (flipKeys.length === 0) return { status: "nothing-to-flip" };
  return flipKeysNow(flipKeys, at);
};

/** 在飞的那次执行（globalThis：热更新 / 多份模块实例也共用）；跑完放掉 */
const INFLIGHT_KEY = "__flowshipBrowserDefaultsMigrationInflightV1__";

export const migrateBrowserDefaultsOn = (): Promise<BrowserDefaultsMigrationResult> => {
  const holder = globalThis as unknown as Record<string, Promise<BrowserDefaultsMigrationResult> | undefined>;
  const running = holder[INFLIGHT_KEY];
  if (running) return running;
  const run: Promise<BrowserDefaultsMigrationResult> = runMigration().finally(() => {
    if (holder[INFLIGHT_KEY] === run) delete holder[INFLIGHT_KEY];
  });
  holder[INFLIGHT_KEY] = run;
  return run;
};
