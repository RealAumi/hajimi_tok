/**
 * Input: 无外部运行时依赖，纯函数管理 30 句 MiTok 品牌彩蛋吉祥话与无重复洗牌抽签状态。
 * Output: 导出 BRAND_BLESSINGS（恰好 30 句）与 drawNextBlessing 抽签状态机函数。
 * Pos: 顶栏 MiTok 像素 Logo 三连击隐藏彩蛋的祝福语文案与抽签核心模块（src/lib/brandBlessings.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */

/** 30 句 MiTok 三连击隐藏彩蛋吉祥话（全唯一、零 emoji、兼顾日常好运与顺心好彩头） */
export const BRAND_BLESSINGS: readonly string[] = [
  "祝你天天开心，手头每一件事都顺顺当当。",
  "愿今天阳光正好，烦恼清零，好运满格。",
  "所有奔赴都有回响，所有努力都能开花结果。",
  "祝你心情像晴空一样明亮，日子越过越轻盈。",
  "愿你灵感不断电，所写皆如愿，所求皆可得。",
  "今天也要被温柔以待，吃好睡好，自在舒心。",
  "愿你在忙碌里也有松弛感，每一步都走得从容笃定。",
  "祝你岁岁常欢愉，万事皆胜意，平安又喜乐。",
  "愿好运常伴左右，小确幸每天都不期而遇。",
  "祝你思路清晰如泉涌，难题迎刃而解，效率翻倍。",
  "愿你眼里有光，心里有糖，所行之路皆是坦途。",
  "今天宜开心、宜发财、宜把一切小烦恼随风放下。",
  "祝你一顺百顺，大事稳妥落地，小事称心如意。",
  "愿每次等待都换来好消息，每次出发都满载而归。",
  "祝你身体健康、精力充沛，每天醒来都充满期待。",
  "愿你拥有不被打扰的专注，也有说走就走的惬意。",
  "祝你钱包鼓鼓，额度充裕，花得痛快又安心。",
  "愿生活中的温柔与惊喜，总在转角处悄悄等你。",
  "祝你今天一次跑通，零报错、零返工，早早收工去开心。",
  "愿你所遇皆良善，所念皆平安，所行皆化坦途。",
  "祝你笑口常开，好运自来，把平凡日子过得闪闪发光。",
  "愿你心里装满热爱，脚下踩着清风，前路开阔明亮。",
  "祝你灵感常驻、缓存常暖，好状态一整周都在线。",
  "愿今天的晚风吹散疲惫，只留下踏实与欢喜。",
  "祝你心想事成，不必焦虑赶路，好结果正在靠近。",
  "愿你既有披荆斩棘的底气，也有偷得浮生半日闲的好心情。",
  "祝你每天都有值得微笑的小瞬间，越活越明朗。",
  "愿你一切付出都被看见，所有期待都不被辜负。",
  "祝你风顺水顺人更顺，好消息一个接一个来敲门。",
  "愿你四季平安喜乐，此时此刻，先祝你今天特别开心。",
] as const;

/** 无重复洗牌抽签袋状态 */
export interface BlessingDeckState {
  queue: number[]; // 当前轮次剩余未抽索引队列
  lastIndex: number | null; // 上一次展示的索引（防止新一轮首条撞车）
  drawnCount: number; // 本轮已抽数量（1..30）
}

/** 构造洗牌后的 0..len-1 索引数组，尽量避免首项与 avoidFirst 相同 */
function buildShuffledQueue(
  length: number,
  avoidFirst: number | null,
  random: () => number
): number[] {
  const indices = Array.from({ length }, (_, idx) => idx);
  for (let i = indices.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [indices[i], indices[j]] = [indices[j], indices[i]];
  }
  if (avoidFirst !== null && indices.length > 1 && indices[0] === avoidFirst) {
    const swapIdx = 1 + Math.floor(random() * (indices.length - 1));
    [indices[0], indices[swapIdx]] = [indices[swapIdx], indices[0]];
  }
  return indices;
}

/**
 * 职责：从 30 句吉祥话洗牌袋中抽取下一条不重复祝福语。
 * 参数：prev — 上一次抽签袋状态（首次传 null）；random — 可选随机数源（便于单测注入）。
 * 返回值：{ text, index, total, nextState } 祝福文案、1-based 序号、总数及更新后状态。
 */
export function drawNextBlessing(
  prev: BlessingDeckState | null,
  random: () => number = Math.random
): {
  text: string;
  index: number;
  total: number;
  nextState: BlessingDeckState;
} {
  const total = BRAND_BLESSINGS.length;
  const needReshuffle = !prev || prev.queue.length === 0;
  const queue = needReshuffle
    ? buildShuffledQueue(total, prev?.lastIndex ?? null, random)
    : [...prev.queue];
  const picked = queue.shift() ?? 0;
  const drawnCount = needReshuffle ? 1 : (prev?.drawnCount ?? 0) + 1;

  return {
    text: BRAND_BLESSINGS[picked],
    index: picked + 1,
    total,
    nextState: {
      queue,
      lastIndex: picked,
      drawnCount,
    },
  };
}
