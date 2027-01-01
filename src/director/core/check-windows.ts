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
