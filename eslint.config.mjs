import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { FlatCompat } from "@eslint/eslintrc";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// eslint-config-next 15 还是 legacy（eslintrc）格式、用 FlatCompat 桥接
// next/core-web-vitals：Next 默认严格规则集
// next/typescript：补 TS 相关 rule（含 react-hooks/exhaustive-deps 等）
const compat = new FlatCompat({ baseDirectory: __dirname });

// UI 约定的静态门禁（`.cursor/rules/ui-conventions.mdc`）：这几条「肉眼一眼看得出、但改回去既不报类型错也不会让行为测试变红」。
// 以前由 tests/ui-convention-scan 对「已修过的文件」做源码扫描，2026-11-30 随 A1 删掉后一度没人拦；改成 lint 比扫描更准
// （按 AST 看 JSX 属性 / 字符串字面量，不会被注释、字符串里的 `//` 带偏），而且全仓一次覆盖、不用维护文件清单。
// 范围只有 UI 目录（src/components、src/app）——server 侧文件另有上面 R27-6 那份 no-restricted-syntax（同一规则在同一文件上后者覆盖前者，不能重叠）。
// 注意 src/components/ui/** 整个在 ignores 里（shadcn 生成物），不在这道门禁里；那里的新写法靠 review。
// 只放「现状零违规」的几条：backdrop-blur / 整块 opacity 还有已登记的历史偏离（设置页 blur、媒体遮罩等），一并设红灯只会让整条门禁被人关掉。
// 真有不得不违反的地方：逐处 eslint-disable-next-line 并写中文理由。
const RAW_PALETTE_CLASS =
  "\\b(?:bg|text|border(?:-[xytblrse])?|ring|fill|stroke|from|via|to|outline|divide|shadow|decoration|accent|caret)-(?:red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|gray|zinc|neutral|stone)-\\d{2,3}\\b";
const uiConventionSelectors = [
  {
    // 原生 DOM title= 当 hover 提示：不跟主题、不能键盘触发、延迟不可控 → 用 <Tooltip>。
    // <iframe title> 是 a11y 必填属性（读屏用来命名框架），不是 hover 提示，放过。
    selector:
      "JSXOpeningElement[name.type='JSXIdentifier'][name.name=/^[a-z]/][name.name!='iframe'] > JSXAttribute[name.name='title']",
    message:
      "ui-conventions：hover 提示用 <Tooltip>，不用原生 title=（不跟主题、不能键盘触发）。<iframe title> 这种 a11y 必填属性除外。",
  },
  {
    // 会把 title 展开到 DOM 的组件（<Button title> 渲染出来就是 <button title>）同样算违规；组件自己的 title prop（转手喂 Tooltip 的）放过
    selector:
      "JSXOpeningElement[name.name=/^(?:Button|Input|Textarea|Label|Badge|PopoverTrigger)$/] > JSXAttribute[name.name='title']",
    message:
      "ui-conventions：<Button title> / <Input title> 这类会展开到 DOM 的组件 prop 也是原生 title——用 <Tooltip>。",
  },
  {
    selector: `Literal[value=/${RAW_PALETTE_CLASS}/]`,
    message:
      "ui-conventions：颜色走语义 token（text-destructive / bg-warning/10 …），不写裸调色板（red-500 / amber-600 …）。",
  },
  {
    selector: `TemplateElement[value.raw=/${RAW_PALETTE_CLASS}/]`,
    message:
      "ui-conventions：颜色走语义 token（text-destructive / bg-warning/10 …），不写裸调色板（red-500 / amber-600 …）。",
  },
  {
    // 持续动画要给 reduced-motion 用户留出口：同一个 class 串里必须带 motion-reduce:animate-none
    selector:
      "Literal[value=/^(?![\\s\\S]*motion-reduce:animate-none)[\\s\\S]*\\banimate-pulse\\b/]",
    message:
      "ui-conventions：animate-pulse 要在同一个 class 串里带 motion-reduce:animate-none（同屏只留一处主动效，能静态就静态）。",
  },
  {
    selector:
      "TemplateElement[value.raw=/^(?![\\s\\S]*motion-reduce:animate-none)[\\s\\S]*\\banimate-pulse\\b/]",
    message:
      "ui-conventions：animate-pulse 要在同一个 class 串里带 motion-reduce:animate-none（同屏只留一处主动效，能静态就静态）。",
  },
  {
    // 状态点静态；同屏只留状态行那一处主动效
    selector: "Literal[value=/\\banimate-ping\\b/]",
    message: "ui-conventions：不用 animate-ping（状态点静态，同屏只留状态行那一处主动效）。",
  },
];

const config = [
  ...compat.extends("next/core-web-vitals", "next/typescript"),
  {
    ignores: [
      ".next/**",
      "node_modules/**",
      "out/**",
      "build/**",
      "dist/**",
      "data/**",
      "next-env.d.ts", // Next 生成文件（triple-slash reference 是它的固定形态）
      "src/components/ui/**", // shadcn 生成的、不让规则去管
      "scripts/**",
      "electron-app/browser/vendor/**", // 第三方压缩产物（axe-core，MPL-2.0，原样拷贝、不改）
    ],
  },
  {
    // Electron preload 必须是 CJS（sandbox 下主进程按 CJS 加载）——require 是唯一写法
    files: ["electron-app/**/*.cjs"],
    rules: {
      "@typescript-eslint/no-require-imports": "off",
    },
  },
  {
    files: ["src/components/**/*.{ts,tsx}", "src/app/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-syntax": [
        "error",
        ...uiConventionSelectors,
      ],
    },
  },
  {
    // R27-6 静态门禁：runner / SDK 翻译器内禁「不带第三参 lease」的 writeEventAndPublish
    // （缺省 fail-open）。owner 语境改用 writeOwnedEventAndPublish(taskId, lease, ev)；
    // 确属用户直接操作 / 终态 owner / stop 链的无条件语义，逐处 eslint-disable-next-line
    // 豁免并注明中文理由。按 CallExpression 参数个数匹配（<3 = 无 lease）。
    files: [
      "src/lib/server/task-runner.ts",
      "src/lib/server/chat-runner.ts",
      "src/lib/server/sdk-message-handler.ts",
    ],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "CallExpression[callee.name='writeEventAndPublish'][arguments.length<3]",
          message:
            "R27-6：writeEventAndPublish 须带第三参 lease；owner 语境改用 writeOwnedEventAndPublish；用户操作/终态 owner/stop 链请 eslint-disable-next-line 并注明理由",
        },
      ],
    },
  },
];

export default config;
