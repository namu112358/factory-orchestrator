import { limitMs } from "../../flow/core/limits.ts";
import { CHECKS_PASSED_DELAY_SECONDS } from "../../github/core/checks-passed.ts";

/** 判定より早く閉じる。閉じる間際の出来事が、GitHub の読みに出る前に判定されないように */
const WINDOW_MS = (CHECKS_PASSED_DELAY_SECONDS - 5) * 1000;

/** commit ごとの、頼みをまとめている間。メモリにだけ持つ（オーケストレーターが作り直されて消えても、判定が 1 回増えるだけ） */
export class CheckWindows {
  private readonly closesAt = new Map<string, number>();

  /** まとめ始めたら true（判定を頼む）。もうまとめている間なら false */
  open(sha: string, now: number): boolean {
    for (const [key, at] of this.closesAt) if (at <= now) this.closesAt.delete(key);
    if (this.closesAt.has(sha)) return false;
    this.closesAt.set(sha, now + WINDOW_MS);
    return true;
  }

  /** 頼みを積めなかったので、次の出来事でまた頼む */
  close(sha: string): void {
    this.closesAt.delete(sha);
  }
}

/** 頼みを積めなかった commit（since: 最初に積めなかった時刻・last: 最後に積めなかった時刻・at: 次に積み直す時刻） */
export type UnaskedCheck = { sha: string; since: number; last: number; at: number };

/** 受け口で積めなかったときも、アラームで積み直せなかったときも、この間を空けて積み直す */
const RETRY_MS = 60_000;

/** この間には毎時の突き合わせが 1 回あるので、その後はそちらに任せる */
const GIVE_UP_MS = limitMs("check-ask");

const kept = (unasked: readonly UnaskedCheck[], now: number): UnaskedCheck[] =>
  unasked.filter((u) => now - u.since < GIVE_UP_MS);

/** もう覚えている commit は last だけ進める（出来事が続いても、積み直しもやめる時も遅らせない） */
export function withUnasked(
  unasked: readonly UnaskedCheck[],
  sha: string,
  now: number,
): UnaskedCheck[] {
  const rest = kept(unasked, now);
  if (rest.some((u) => u.sha === sha)) {
    return rest.map((u) => (u.sha === sha ? { ...u, last: now } : u));
  }
  return [...rest, { sha, since: now, last: now, at: now + RETRY_MS }];
}

/** 最後の出来事が GitHub の読みに出る前に判定されないよう、積み直す頼みを遅らせる秒数 */
export const askDelaySeconds = (u: UnaskedCheck, now: number): number =>
  Math.max(0, Math.ceil((u.last - now) / 1000) + CHECKS_PASSED_DELAY_SECONDS);

/** next: 積み直せなかったときに残す姿。due: そのうち今積み直すもの（やめる時を過ぎたものは、どちらにも入らない） */
export function retryUnasked(
  unasked: readonly UnaskedCheck[],
  now: number,
): { due: UnaskedCheck[]; next: UnaskedCheck[] } {
  const due: UnaskedCheck[] = [];
  const next = kept(unasked, now).map((u) => {
    if (u.at > now) return u;
    const moved = { ...u, at: now + RETRY_MS };
    due.push(moved);
    return moved;
  });
  return { due, next };
}

export const nextUnaskedAt = (unasked: readonly UnaskedCheck[]): number | null =>
  unasked.length === 0 ? null : Math.min(...unasked.map((u) => u.at));
