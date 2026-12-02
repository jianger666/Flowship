/**
 * UI 约定的 lint 门禁真的会触发（审代码 r34 / r37）
 *
 * `eslint.config.mjs` 里那组 `no-restricted-syntax` 选择器（原生 title= / 裸调色板 / animate-pulse 没带 motion-reduce / animate-ping）
 * 是 A1 删掉 `ui-convention-scan` 之后唯一拦这几条的东西。选择器写错（引号、转义、`name.name` 的写法）既不报类型错、也不会让别的测试变红，
 * 只会「全仓 lint 0 警告」地悄悄不拦——所以这里用真 ESLint 对几段样例代码跑一遍，钉住「该报的报、不该报的不报、范围对」。
 *
 * 不是源码文本断言：喂给的是真实的 ESLint 实例 + 真实的 flat config，看它吐出的诊断。
 */
import path from "node:path";
import { ESLint } from "eslint";
import { beforeAll, describe, expect, it } from "vitest";

const ROOT = process.cwd();
let eslint: ESLint;

beforeAll(() => {
  eslint = new ESLint({ cwd: ROOT, overrideConfigFile: path.join(ROOT, "eslint.config.mjs") });
}, 60_000);

/** 对一段代码按「它放在 relPath 这个位置」跑 lint，只回 no-restricted-syntax 的诊断消息 */
const restricted = async (code: string, relPath = "src/components/tasks/__probe.tsx"): Promise<string[]> => {
  const [res] = await eslint.lintText(code, { filePath: path.join(ROOT, relPath) });
  return (res?.messages ?? []).filter((m) => m.ruleId === "no-restricted-syntax").map((m) => m.message);
};

const jsx = (body: string): string => `export const Probe = () => (${body});\n`;
const str = (value: string): string => `export const cls = ${JSON.stringify(value)};\n`;
const LONG = 120_000;

describe("原生 title= 当 hover 提示", () => {
  it("DOM 元素的 title 属性报错", async () => {
    const msgs = await restricted(jsx(`<div title="提示">x</div>`));
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toContain("用 <Tooltip>");
  }, LONG);

  it("会把 title 展开到 DOM 的组件（Button / Input / Label…）同样报错", async () => {
    for (const tag of ["Button", "Input", "Textarea", "Label", "Badge", "PopoverTrigger"]) {
      const msgs = await restricted(jsx(`<${tag} title="提示" />`));
      expect(msgs, tag).toHaveLength(1);
      expect(msgs[0], tag).toContain("会展开到 DOM");
    }
  }, LONG);

  it("放过：<iframe title>（a11y 必填）、自己的组件 title prop（转手喂 Tooltip）", async () => {
    expect(await restricted(jsx(`<iframe title="预览" src="/x" />`))).toEqual([]);
    expect(await restricted(jsx(`<MyPanel title="面板标题" />`))).toEqual([]);
    expect(await restricted(jsx(`<Tooltip><span>x</span></Tooltip>`))).toEqual([]);
  }, LONG);
});

describe("裸调色板", () => {
  it("字符串字面量与模板字面量里的 red-500 / amber-600/10 报错，语义 token 不报", async () => {
    expect(await restricted(str("text-red-500"))).toHaveLength(1);
    expect(await restricted(str("flex bg-amber-600/10 px-2"))).toHaveLength(1);
    expect(await restricted("export const c = (on: boolean) => `${on ? 'x' : ''} border-sky-300`;\n")).toHaveLength(1);
    expect(await restricted(str("text-destructive bg-warning/10 border-border"))).toEqual([]);
  }, LONG);

  it("单词边界：不是调色板的相近写法不误报（bg-red / text-redirect-500 / 三位以上数字之外的 red-5）", async () => {
    expect(await restricted(str("bg-red"))).toEqual([]);
    expect(await restricted(str("text-redirect-500"))).toEqual([]);
    expect(await restricted(str("text-red-5"))).toEqual([]);
  }, LONG);
});

describe("动画：animate-pulse 要带 motion-reduce，animate-ping 不用", () => {
  it("animate-pulse 单独出现报错，同一个 class 串里带 motion-reduce:animate-none 就放过（字面量与模板两种）", async () => {
    expect(await restricted(str("h-2 w-2 animate-pulse"))).toHaveLength(1);
    expect(await restricted(str("h-2 w-2 animate-pulse motion-reduce:animate-none"))).toEqual([]);
    expect(await restricted("export const c = (on: boolean) => `${on ? 'a' : ''} animate-pulse`;\n")).toHaveLength(1);
    expect(await restricted("export const c = (on: boolean) => `${on ? 'a' : ''} animate-pulse motion-reduce:animate-none`;\n")).toEqual([]);
  }, LONG);

  it("animate-ping 一律报错", async () => {
    expect(await restricted(str("absolute animate-ping"))).toHaveLength(1);
  }, LONG);
});

describe("适用范围", () => {
  it("src/app 下的文件同样受管", async () => {
    expect(await restricted(jsx(`<div title="x" />`), "src/app/__probe/page.tsx")).toHaveLength(1);
  }, LONG);

  it("server / lib 文件不受这组 UI 约定管（只有 R27-6 那份在 runner 文件上）", async () => {
    expect(await restricted(str("text-red-500"), "src/lib/server/__probe.ts")).toEqual([]);
    expect(await restricted(str("animate-ping"), "src/lib/__probe.ts")).toEqual([]);
  }, LONG);

  it("src/components/ui/**（shadcn 生成物）整个被忽略：不报、也不是靠关规则", async () => {
    const [res] = await eslint.lintText(str("text-red-500"), { filePath: path.join(ROOT, "src/components/ui/__probe.tsx") });
    expect((res?.messages ?? []).filter((m) => m.ruleId === "no-restricted-syntax")).toEqual([]);
  }, LONG);
});
