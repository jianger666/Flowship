/**
 * clipByCodePoints：按码点截断（评审 r55 / r56 小项），且不劈开多码点拼成的字符（ZWJ 序列 / 国旗 / 组合符，评审 r58）。
 * 预览 / 标题这类「截一截给人看」的地方用它，别用 `String.slice`——后者按 UTF-16 单元，会把 emoji 劈成孤立代理项。
 */
import { describe, expect, it } from "vitest";

import { clipByCodePoints } from "@/lib/clip-text";

/** 有没有孤立的代理项：高代理项后面不是低代理项，或低代理项前面不是高代理项 */
const hasLoneSurrogate = (s: string): boolean =>
  new RegExp("[\\ud800-\\udbff](?![\\udc00-\\udfff])|(?<![\\ud800-\\udbff])[\\udc00-\\udfff]").test(s);

describe("clipByCodePoints", () => {
  it("没超长原样返回（同一个字符串）；恰好 max 个码点也原样——emoji 算一个字，不是两个", () => {
    const s = "短消息😀";
    expect(clipByCodePoints(s, 120)).toBe(s);
    expect(clipByCodePoints("字".repeat(5), 5)).toBe("字".repeat(5));
    const tenEmoji = "😀".repeat(10); // 20 个 UTF-16 单元、10 个码点
    expect(tenEmoji.length).toBe(20);
    expect(clipByCodePoints(tenEmoji, 10)).toBe(tenEmoji);
  });

  it("按码点计数：超出的截掉，不补省略号", () => {
    expect(clipByCodePoints("字".repeat(10), 5)).toBe("字".repeat(5));
    expect(clipByCodePoints("😀".repeat(10), 5)).toBe("😀".repeat(5));
    expect(clipByCodePoints("ab😀cd", 3)).toBe("ab😀");
  });

  it("截断点落在 emoji 中间：整个 emoji 要么留、要么不留，任何 max 都不留孤立代理项", () => {
    const s = `${"字".repeat(23)}😀😀`; // 25 个码点、27 个单元：UTF-16 的 slice(0, 24) 会劈开第一个 emoji
    expect(clipByCodePoints(s, 24)).toBe(`${"字".repeat(23)}😀`);
    expect(clipByCodePoints(s, 23)).toBe("字".repeat(23));
    for (let max = 0; max <= 26; max += 1) {
      expect(hasLoneSurrogate(clipByCodePoints(s, max)), `max=${max}`).toBe(false);
    }
    // 对照：UTF-16 的 slice 确实会留下孤立代理项（这就是要换掉它的原因）
    expect(hasLoneSurrogate(s.slice(0, 24))).toBe(true);
  });

  it("max = 0 → 空串", () => {
    expect(clipByCodePoints("字😀", 0)).toBe("");
    expect(clipByCodePoints("", 0)).toBe("");
  });

  // 多个码点拼成一个字符：用转义写，免得编辑器 / 工具链吞掉不可见的 ZWJ
  const FAMILY = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}"; // 👨‍👩‍👧：👨 ZWJ 👩 ZWJ 👧，5 个码点、8 个 UTF-16 单元，显示为 1 个字符
  const CN = "\u{1F1E8}\u{1F1F3}"; // 🇨🇳：两个区域指示符，2 个码点、4 个单元，显示为 1 面旗
  const US = "\u{1F1FA}\u{1F1F8}";
  const JP = "\u{1F1EF}\u{1F1F5}";
  const ACCENTED = "cafe\u0301x"; // e + 组合重音符 = é（2 个码点、显示为 1 个字符），后面跟个 x

  it("截断点落在多码点拼成的字符中间：整个字符要么留、要么不留（ZWJ 序列 / 国旗 / 组合符；评审 r58）", () => {
    expect(Array.from(FAMILY)).toHaveLength(5);
    const s = `ab${FAMILY}cd`;
    // 终点分别落在 👨 之后 / 第一个 ZWJ 之后 / 👩 之后 / 第二个 ZWJ 之后：都只能退回到 "ab"
    for (const max of [3, 4, 5, 6]) expect(clipByCodePoints(s, max), `max=${max}`).toBe("ab");
    // 整个家庭装得下就整个保留
    expect(clipByCodePoints(s, 7)).toBe(`ab${FAMILY}`);
    expect(clipByCodePoints(s, 8)).toBe(`ab${FAMILY}c`);

    const flags = `ab${CN}${US}${JP}`;
    expect(clipByCodePoints(flags, 3)).toBe("ab"); // 只剩半面 🇨
    expect(clipByCodePoints(flags, 4)).toBe(`ab${CN}`);
    expect(clipByCodePoints(flags, 5)).toBe(`ab${CN}`); // 第二面旗只有半面
    expect(clipByCodePoints(flags, 6)).toBe(`ab${CN}${US}`);

    expect(clipByCodePoints(ACCENTED, 4)).toBe("caf"); // e 和它的重音符不能拆开
    expect(clipByCodePoints(ACCENTED, 5)).toBe("cafe\u0301");
  });

  it("通用性质：任何 max 截出来的长度都落在字素簇边界上（不留半个字符）", () => {
    const seg = new Intl.Segmenter(undefined, { granularity: "grapheme" });
    const edges = (t: string) => new Set([...[...seg.segment(t)].map((g) => g.index), t.length]);
    for (const t of [`ab${FAMILY}cd`, `ab${CN}${US}${JP}`, ACCENTED, `字${FAMILY}😀${CN}`]) {
      const ok = edges(t);
      for (let max = 1; max <= Array.from(t).length + 1; max += 1) {
        expect(ok.has(clipByCodePoints(t, max).length), `${JSON.stringify(t)} max=${max}`).toBe(true);
      }
    }
  });

  it("max 不是正数 → 空串（负数不再按 slice「去掉末尾」的语义返回残缺文本）", () => {
    expect(clipByCodePoints("字😀字", -1)).toBe("");
    expect(clipByCodePoints("字😀字", Number.NaN)).toBe("");
  });

  it("输入本来就带孤立代理项：不抛、不多造", () => {
    const lone = "a\ud83db"; // 孤立的高代理项
    expect(clipByCodePoints(lone, 2)).toBe("a\ud83d");
    expect(clipByCodePoints(lone, 3)).toBe(lone);
  });

  it("超长文本只拆开头一小段（粗切 2×max 个单元），不整段拆数组", () => {
    const big = "字😀".repeat(500_000); // 100 万个码点
    const t0 = Date.now();
    const out = clipByCodePoints(big, 120);
    expect(Date.now() - t0).toBeLessThan(200);
    expect(Array.from(out)).toHaveLength(120);
    expect(out).toBe("字😀".repeat(60));
  });
});
