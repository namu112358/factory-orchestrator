const DAY_MS = 24 * 60 * 60_000;
const JST_MS = 9 * 60 * 60_000;

/** 日の区切りは日本時間の 0 時 */
const dayOf = (at: number): number => Math.floor((at + JST_MS) / DAY_MS);
export const nextDayAt = (now: number): number => (dayOf(now) + 1) * DAY_MS - JST_MS;

/** 配布の前と後で比べる日数 */
export const WINDOW_DAYS = 7;
const WINDOW_MS = WINDOW_DAYS * DAY_MS;

/** どちらかがこれより少なければ、差があるかを言わない */
const MIN_EACH = 8;
/** 4 つのものさしを配布のたびに見るので、よくある 5% の線では、たまたまの差をしょっちゅう拾う */
const MAX_CHANCE = 0.01;

export type Deploy = { at: number; version: string; sha: string | null; guides: string };

/** 終わった自動の回。分と費用は、仕事の種類で大きく違うので、実装の回だけが持つ */
export type RunPoint = {
  at: number;
  stopped: boolean;
  minutes: number | null;
  cost: number | null;
};

/** マージした自動の PR。settled: 戻された・直しを生んだが、もう増えない */
export type PullPoint = { at: number; troubled: boolean; settled: boolean };

/** few: 記録が足りない・open: 結果がまだ変わりうる・same: 差があるとは言えない */
type Verdict = "few" | "open" | "same" | "up" | "down";
type Rate = { hit: number; total: number };
type Middle = { value: number | null; total: number };
type Comparison =
  | { measure: "stopped" | "troubled"; before: Rate; after: Rate; verdict: Verdict }
  | { measure: "minutes" | "cost"; before: Middle; after: Middle; verdict: Verdict };

/** 1 日の配布をまとめたもの。続けて配ると、間の数分では何も比べられない */
type DeployDay = {
  /** その日の最初と最後の配布 */
  from: number;
  to: number;
  deploys: readonly Pick<Deploy, "at" | "sha">[];
  guides_changed: boolean;
  /** 前の版に戻した配布を含む */
  returned: boolean;
  /** この日より前に動いていた commit（差分のリンクの起点） */
  before_sha: string | null;
  /** 比べる期間に入る、ほかの日の配布の数 */
  others: number;
  comparisons: readonly Comparison[];
};

const few = (before: number, after: number): boolean => Math.min(before, after) < MIN_EACH;

function verdictOf(chance: number, rise: number): Verdict {
  if (chance > MAX_CHANCE || rise === 0) return "same";
  return rise > 0 ? "up" : "down";
}

/** n 個から k 個を選ぶ数の対数 */
function logChoose(n: number, k: number): number {
  let sum = 0;
  for (let i = 1; i <= k; i++) sum += Math.log((n - k + i) / i);
  return sum;
}

/** 2 つの割合の差が、たまたまでも出る確率（フィッシャーの正確確率検定、両側）。数が少なくても使える */
export function rateChance(before: Rate, after: Rate): number {
  const hits = before.hit + after.hit;
  const all = before.total + after.total;
  const likely = (hit: number): number =>
    logChoose(before.total, hit) + logChoose(after.total, hits - hit) - logChoose(all, hits);
  const seen = likely(before.hit);
  let sum = 0;
  for (let hit = Math.max(0, hits - after.total); hit <= Math.min(hits, before.total); hit++) {
    // 足し算の誤差で、見たものと同じ起こりやすさの場合を落とさない
    if (likely(hit) <= seen + 1e-9) sum += Math.exp(likely(hit));
  }
  return Math.min(1, sum);
}

/** 標準正規分布の両側の確率（Abramowitz & Stegun 26.2.17） */
function normalChance(z: number): number {
  const t = 1 / (1 + 0.2316419 * z);
  const curve = [0.31938153, -0.356563782, 1.781477937, -1.821255978, 1.330274429].reduceRight(
    (sum, factor) => (sum + factor) * t,
    0,
  );
  return Math.min(1, (2 * Math.exp((-z * z) / 2) * curve) / Math.sqrt(2 * Math.PI));
}

/** 大きさの差。rise は、後のほうが大きい組が多ければ正 */
export function shiftOf(
  before: readonly number[],
  after: readonly number[],
): { chance: number; rise: number } {
  let rise = 0;
  for (const late of after) for (const early of before) rise += Math.sign(late - early);
  const all = before.length + after.length;
  const ties = [...Map.groupBy([...before, ...after], (value) => value).values()]
    .map(({ length }) => length ** 3 - length)
    .reduce((sum, tie) => sum + tie, 0);
  const spread = Math.sqrt(
    ((before.length * after.length) / 3) * (all + 1 - ties / (all * (all - 1))),
  );
  // 飛び抜けた 1 回に引かれないよう、平均ではなく順位で比べる（マン・ホイットニーの U 検定）
  return { chance: spread > 0 ? normalChance(Math.abs(rise) / spread) : 1, rise };
}

function middleOf(values: readonly number[]): number | null {
  const sorted = values.toSorted((a, b) => a - b);
  const low = sorted[Math.floor((sorted.length - 1) / 2)];
  const high = sorted[Math.floor(sorted.length / 2)];
  return low === undefined || high === undefined ? null : (low + high) / 2;
}

type Sides<T> = { before: readonly T[]; after: readonly T[] };

function compareRates(
  measure: "stopped" | "troubled",
  { before, after }: Sides<boolean>,
  settled: boolean,
): Comparison {
  const rate = (all: readonly boolean[]): Rate => ({
    hit: all.filter(Boolean).length,
    total: all.length,
  });
  const [early, late] = [rate(before), rate(after)];
  const rise = late.hit * early.total - early.hit * late.total;
  const verdict = few(early.total, late.total)
    ? "few"
    : settled
      ? verdictOf(rateChance(early, late), rise)
      : "open";
  return { measure, before: early, after: late, verdict };
}

function compareMiddles(measure: "minutes" | "cost", sides: Sides<number | null>): Comparison {
  const [before, after] = [sides.before, sides.after].map((all) =>
    all.filter((value) => value !== null),
  ) as [number[], number[]];
  const { chance, rise } = shiftOf(before, after);
  return {
    measure,
    before: { value: middleOf(before), total: before.length },
    after: { value: middleOf(after), total: after.length },
    verdict: few(before.length, after.length) ? "few" : verdictOf(chance, rise),
  };
}

type Records = { runs: readonly RunPoint[]; pulls: readonly PullPoint[] };

function compare({ runs, pulls }: Records, from: number, to: number): Comparison[] {
  // 配布の間（その日の最初から最後まで）の記録は、どちらの版か決められないので、どちらにも入れない
  const around = <T extends { at: number }>(all: readonly T[]): Sides<T> => ({
    before: all.filter(({ at }) => at >= from - WINDOW_MS && at < from),
    after: all.filter(({ at }) => at >= to && at < to + WINDOW_MS),
  });
  const pick = <T, U>({ before, after }: Sides<T>, of: (item: T) => U): Sides<U> => ({
    before: before.map(of),
    after: after.map(of),
  });
  const [ran, merged] = [around(runs), around(pulls)];
  const settled = [...merged.before, ...merged.after].every((pull) => pull.settled);
  return [
    compareRates(
      "stopped",
      pick(ran, (run) => run.stopped),
      true,
    ),
    compareMiddles(
      "minutes",
      pick(ran, (run) => run.minutes),
    ),
    compareMiddles(
      "cost",
      pick(ran, (run) => run.cost),
    ),
    compareRates(
      "troubled",
      pick(merged, (pull) => pull.troubled),
      settled,
    ),
  ];
}

/** 配布を日ごとにまとめ、前後を比べる。新しい日から返す。since より前の配布は、起点としてだけ使う */
export function deployDays(given: readonly Deploy[], records: Records, since: number): DeployDay[] {
  const deploys = given.toSorted((a, b) => a.at - b.at);
  const days = Map.groupBy(
    deploys.map((deploy, i) => ({
      ...deploy,
      previous: deploys[i - 1],
      returned: deploys.slice(0, i).some(({ version }) => version === deploy.version),
    })),
    ({ at }) => dayOf(at),
  );
  return [...days.values()]
    .flatMap((day): DeployDay[] => {
      const [first, last] = [day[0], day.at(-1)];
      if (first === undefined || last === undefined || first.at < since) return [];
      const near = deploys.filter(
        ({ at }) => at >= first.at - WINDOW_MS && at < last.at + WINDOW_MS,
      );
      return [
        {
          from: first.at,
          to: last.at,
          deploys: day.map(({ at, sha }) => ({ at, sha })),
          guides_changed: day.some(
            ({ guides, previous }) => previous !== undefined && previous.guides !== guides,
          ),
          returned: day.some(({ returned }) => returned),
          before_sha: first.previous?.sha ?? null,
          others: near.length - day.length,
          comparisons: compare(records, first.at, last.at),
        },
      ];
    })
    .toReversed();
}
