/**
 * 按码点截断，且不劈开字符（评审 r55 / r56 / r58 小项）。
 *
 * `String.prototype.slice` 按 UTF-16 单元数：截断点正好落在 emoji（代理对）中间时会留下一个孤立的高代理项，
 * 渲染成「�」，写进 JSON / 转给别的服务时也可能被拒。排队条预览、对话标题、群问题预览这类「截一截给人看」的地方统一用它。
 * 只按码点计还不够：ZWJ 序列（👨‍👩‍👧）、国旗（🇨🇳）、组合符（e + 重音）由好几个码点拼成一个字符，终点落在中间同样会截出半个字符——
 * 所以最后再交给 {@link sliceHeadSafe}（`@/lib/text-slice`，按字素簇退到上一个字符边界）。
 */

import { sliceHeadSafe } from "@/lib/text-slice";

/**
 * 至多保留前 `max` 个码点（`max` 是码点数、不是单元数）；本来就没超长的原样返回同一个字符串。
 * 终点落在一个字符（字素簇）中间时再往前退到上一个字符边界：结果可能比 `max` 个码点少，但不留半个字符。
 * 不补省略号——调用方各有各的收尾写法。`max` 不是正数 → 空串（`slice` 对负数是「去掉末尾」的语义，会返回残缺文本）。
 */
export const clipByCodePoints = (text: string, max: number): string => {
  if (!(max > 0)) return "";
  if (text.length <= max) return text; // UTF-16 单元数都不超，码点数更不会超
  // max 个码点至多占 2×max 个单元：先粗切再拆，超长文本不必整段拆成数组；
  // 粗切的末尾即使劈开了半个 emoji，也落在要取的前 max 个码点之外（它们最多占 2×max 个单元，都在粗切范围内）
  const head = Array.from(text.slice(0, max * 2)).slice(0, max).join("");
  return sliceHeadSafe(text, head.length);
};
