/**
 * 比べで流す見本の選び方と、並べて流す部品。どの仕事の比べでも同じに使う。
 */

/** 引数で選んだ見本（選ばなければ全部） */
export function pickSamples<T extends { issue: number }>(
  samples: readonly T[],
  issues: readonly number[],
): T[] {
  const unknown = issues.filter((n) => !samples.some((s) => s.issue === n));
  if (unknown.length > 0) throw new Error(`見本に無い Issue: ${unknown.join(", ")}`);
  return samples.filter((s) => issues.length === 0 || issues.includes(s.issue));
}

/** jobs を、width 個まで並べて頭から流す */
export async function inParallel<T>(
  jobs: readonly T[],
  width: number,
  each: (job: T) => Promise<void>,
): Promise<void> {
  const queue = [...jobs];
  const work = async (): Promise<void> => {
    const job = queue.shift();
    if (job === undefined) return;
    await each(job);
    return work();
  };
  await Promise.all(Array.from({ length: width }, work));
}
