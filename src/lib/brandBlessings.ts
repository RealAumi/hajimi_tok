/**
 * Input: 无外部运行时依赖，纯函数管理 30 句 MiTok 品牌彩蛋吉祥话与无重复洗牌抽签状态。
 * Output: 导出 BRAND_BLESSINGS（恰好 30 句）与 drawNextBlessing 抽签状态机函数。
 * Pos: 顶栏 MiTok 像素 Logo 三连击隐藏彩蛋的祝福语文案与抽签核心模块（src/lib/brandBlessings.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */

/** 30 句 MiTok 三连击隐藏彩蛋单行短祝福（每句 <=12 字，移动端 390px 稳健单行显示、全唯一、零 emoji） */
export const BRAND_BLESSINGS: readonly string[] = [
  "祝你天天开心，万事顺意。",
  "愿你今日顺遂，好运满格。",
  "祝你平安喜乐，烦恼清零。",
  "愿所有努力，皆有好回响。",
  "祝你阳光正好，心情明亮。",
  "愿你灵感不断，所写皆顺。",
  "祝你吃好睡好，自在舒心。",
  "愿你忙碌之余，常有松弛。",
  "祝你岁岁欢愉，事事胜意。",
  "愿小确幸每天不期而遇。",
  "祝你思路如泉，难题速解。",
  "愿你眼里有光，前路坦途。",
  "今日宜开心，也宜发财。",
  "祝你一顺百顺，称心如意。",
  "愿每次等待，皆是好消息。",
  "祝你身体健康，活力满满。",
  "愿你专注舒心，从容笃定。",
  "祝你钱包鼓鼓，额度充裕。",
  "愿温柔与惊喜常伴左右。",
  "祝你一次跑通，早早收工。",
  "愿所遇皆良善，所念平安。",
  "祝你笑口常开，好运自来。",
  "愿你心怀热爱，脚下生风。",
  "祝你灵感常驻，缓存常暖。",
  "愿晚风吹散所有小疲惫。",
  "祝你心想事成，好梦成真。",
  "愿你偷得浮生半日好心情。",
  "祝你每天都有微笑的瞬间。",
  "愿一切付出，都不被辜负。",
  "此时此刻，祝你特别开心。",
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
