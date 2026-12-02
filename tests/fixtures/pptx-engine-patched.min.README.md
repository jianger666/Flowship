# `pptx-engine-patched.min.txt`：来源与钉住

这份夹具是 pptx 渲染引擎（`@aiden0z/pptx-renderer@1.4.0` + `patches/@aiden0z__pptx-renderer@1.4.0.patch`）的**真实生产产物里原样抠出来的压缩后片段**，
供 `tests/pptx-patch-bundle.test.ts` 验证 `scripts/lib/pptx-patch-bundle.mjs` 的位点正则认得出「压缩后（标识符已被改成 `er` / `tu` / `re` 这类）的补丁形状」。
**一个字符都不许改**：测试钉着它的长度与 sha256（第 40 轮评审 P3-9）。

## 来源

- 2026-12-02，在 `/tmp` 下的仓库构建副本里真跑了一次 `next build`（webpack + Next 自带 SWC 压缩），从引擎所在的客户端 chunk 里按位点截出 8 段，原样放进来，一个字符没改。
  （仓库里产出静态目录的命令见 `scripts/lib/pptx-patch-bundle.mjs` 报错里的指引：`BUILD_STANDALONE=1 pnpm build`。）
- **没留存的信息**：源 chunk 的文件名 / 内容哈希、生成当天 Next 的精确版本（构建副本是一次性的，构建完就删了）。
  所以能证明的是「夹具自己没被改过」（长度 + sha256），证明不了「它就是某次构建产物的逐字节子串」。
  要更强的来源证据，就按下面的步骤重抠一份，并把 chunk 文件名与内容哈希记在这一节。
- 当前仓库：Next 15.5.28（`package.json` 写 `^15.5.28`）、引擎 1.4.0（精确版本）。

## 8 段各自对应哪些位点

段与段之间用单独一行 `/* ---- */` 隔开（分隔符是 `\n/* ---- */\n`）；括号里是位点 id（`PPTX_PATCH_SITES`）：

1. `let l9=new Set(["srgbClr",…` —— 引擎的特征串（`isPptxEngineChunk` 靠它认出「这是引擎 chunk」）
2. `function er(e){return void 0===e||…` —— `theme-hex-guard`（flowshipHexOnly 本体）
3. `let t=e.child("srgbClr");if(t.exists())return er(t…` —— `theme-srgb-guarded`、`theme-sysclr-guarded`
4. `function tu(e,t){let i=/^#?(?:…` —— `ot-hex-only`（Ot）
5. `function re(e){return lT.map(t=>e.theme.colorSchem…` —— `hc-exit-guarded`
6. `function io(e){let t=id(e);return ii.has(t)?t:…` —— `font-family-control-chars`
7. `formatter:e=>{let t=e=>String(e).replace(/[&<>"']/…` —— `bubble-tooltip-escape-fn`、`bubble-tooltip-escape-applied`
8. `catch{if("sysClr"===a){let e=n.attr("lastClr");if(…` —— `gradient-sysclr-fallback`

十六进制白名单正则字面量（`hex-whitelist-literals`，计数型 ≥ 3）分布在第 2、4、8 段，各一处：夹具里恰好 3 处，没有余量。

## 钉住了什么

- 长度 **1315 字节**（15 行）、sha256 `331d695a938c0727104f1c85534becfe82bfb13752c57756e8377d252ac95eb0`；
  另有 8 段各自的 sha256（`tests/pptx-patch-bundle.test.ts` 的 `FIXTURE_PIN`），漂了能指出是哪一段。
- 位点正则对「改了一个标识符名 / 调换了两段」的夹具照样认得出，所以光靠位点用例发现不了夹具被手滑改了——这就是要钉的原因。
- **行尾按 LF 归一后再算**（Windows 的 `core.autocrlf` 会把它检出成 CRLF）。建议在仓库根 `.gitattributes` 加一行
  `tests/fixtures/pptx-engine-patched.min.txt text eol=lf`（共享文件，第 40 轮评审 P3-9 没改）。
- 测试同时核对本文件里写的长度与整体 sha256 和夹具一致（只改夹具、不改说明会红）。

## 有意重抠（升级 Next / SWC / 引擎，压缩后的形状变了）

1. 在 `/tmp` 下拷一份仓库，真跑一次生产构建（产物在 `.next/static`）。
2. 在 `.next/static/chunks/` 里找引擎 chunk（`isPptxEngineChunk` 为真的那个）。**把 chunk 文件名与内容哈希记到上面的「来源」一节。**
3. 按上面 8 项各截一小段（只截位点正则要看的那一段），段间用单独一行 `/* ---- */` 连接，文件末尾留一个换行；一个字符不改。
4. 同步更新：`FIXTURE_PIN`（长度、整体 sha256、8 段 sha256）、本文件里的长度与 sha256、`tests/pptx-patch-bundle.test.ts` 的 `UNPATCH_MIN`（压缩后的标识符名变了就要改）、必要时 `scripts/lib/pptx-patch-bundle.mjs` 的位点正则。
5. 重新算钉住的数：

   ```sh
   node -e 'const c=require("crypto"),t=require("fs").readFileSync("tests/fixtures/pptx-engine-patched.min.txt","utf8").replace(/\r\n/g,"\n");const h=s=>c.createHash("sha256").update(s).digest("hex");console.log(Buffer.byteLength(t),h(t));t.split("\n/* ---- */\n").forEach((s,i)=>console.log(i+1,h(s)))'
   ```

6. `pnpm exec vitest run tests/pptx-patch-bundle.test.ts`

## 能不能用 Next 自带的 SWC 现场复现、不再留夹具？（2026-12-02 评估：能近似复现，不换夹具）

做法：`require("next/dist/build/swc").minify(引擎 dist, 选项)`，选项抄自生产构建压缩客户端 chunk 的那一份
（`next/dist/build/webpack/plugins/minify-webpack-plugin/src/index.js` + `next/dist/build/webpack-config.js` 里 MinifyPlugin 的参数）：
`compress: { inline: 2, global_defs: { "process.env.__NEXT_PRIVATE_MINIMIZE_MACRO_FALSE": false } }`、`mangle: { reserved: ["AbortSignal"], disableCharFreq: false }`（客户端）、`module: "unknown"`、`output: { comments: false }`。

实测（Next 15.5.28）：

- 压缩已装 dist：十个位点一个不缺；注释被删光（`flowship-patch` 为 0）。
- 压缩「真·未打补丁原版」（已装 dist 反向应用补丁）：十个位点全判缺。
- 夹具对应的 9 条「压缩后片段」（`UNPATCH_MIN`）里有 6 条与单文件压缩的产物**逐字一致**，其余 3 条只差顶层函数名
  （夹具里是 `er`，单文件压缩是 `et`：真产物里引擎被 webpack 并进 chunk，短名字按整个 chunk 分配）。
- 两次压缩合计约 1 秒，在 vitest 的 forks 池里能直接加载。

结论：它**比手写的「压缩后还原」更像真产物**，已作为一组用例加进 `tests/pptx-patch-bundle.test.ts`（「压缩器现场复现」那一组；
Next / SWC 升级后形状变了，静态夹具不会红、这组会先红）；但它的输入是引擎 dist 单文件、不是 webpack 并入 chunk 之后的样子，
顶层名字与真产物不同，所以**不能替代**「从真产物里抠出来」的夹具——夹具照留。
