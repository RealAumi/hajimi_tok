/**
 * Input: vitest 断言工具与 src/lib/brandBlessings 祝福语文案及洗牌抽签函数。
 * Output: 验证 MiTok 彩蛋恰好包含 30 句唯一且无 emoji 的吉祥话，且单轮 30 次抽签全覆盖不重复。
 * Pos: 品牌彩蛋文案与洗牌袋状态机单元测试（tests/blessings.test.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { describe, expect, it } from "vitest";
import { BRAND_BLESSINGS, drawNextBlessing, type BlessingDeckState } from "../src/lib/brandBlessings";

const EMOJI_RE = /\p{Extended_Pictographic}/u;

describe("brandBlessings", () => {
  it("contains exactly 30 unique, non-empty blessings without emoji", () => {
    expect(BRAND_BLESSINGS).toHaveLength(30);
    const seen = new Set<string>();
    for (const line of BRAND_BLESSINGS) {
      expect(line.trim().length).toBeGreaterThanOrEqual(8);
      expect(line.trim().length).toBeLessThanOrEqual(14);
      expect(EMOJI_RE.test(line)).toBe(false);
      seen.add(line);
    }
    expect(seen.size).toBe(30);
  });

  it("cycles through all 30 unique blessings without repeating across a full deck and avoids boundary repeat", () => {
    let seed = 42;
    const rng = () => {
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      return seed / 4294967296;
    };

    let state: BlessingDeckState | null = null;
    const round1 = new Set<string>();
    let lastRound1Text = "";
    for (let i = 0; i < 30; i += 1) {
      const res = drawNextBlessing(state, rng);
      expect(res.total).toBe(30);
      expect(res.index).toBeGreaterThanOrEqual(1);
      expect(res.index).toBeLessThanOrEqual(30);
      round1.add(res.text);
      lastRound1Text = res.text;
      state = res.nextState;
    }
    expect(round1.size).toBe(30);

    const firstRound2 = drawNextBlessing(state, rng);
    expect(firstRound2.text).not.toBe(lastRound1Text);
  });
});
