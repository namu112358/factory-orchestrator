import type { ChecksPassedRequest } from "../github/core/checks-passed.ts";
import { isShadow } from "./contract.ts";
import {
  askDelaySeconds,
  nextUnaskedAt,
  retryUnasked,
  type UnaskedCheck,
  withUnasked,
} from "./core/check-windows.ts";

const UNASKED_KEY = "checks-passed.unasked";

/** キューに 1 度に積める数の上限 */
const BATCH = 100;

/** 受け口が積めなかった `checks-passed` の判定の頼みを、アラームで積み直す（docs/design/worker.md） */
export class CheckRetries {
  private readonly kv: SyncKvStorage;
  /** 台帳の読み直しとテストの台で替わるので、控えずに毎回読む */
  private readonly env: () => Env;
  /** kv の写し。アラームを掛けるたびに読むと、読んだ行の数えが増えるため */
  private unasked: readonly UnaskedCheck[];

  constructor(kv: SyncKvStorage, env: () => Env) {
    this.kv = kv;
    this.env = env;
    this.unasked = kv.get<UnaskedCheck[]>(UNASKED_KEY) ?? [];
  }

  missed(sha: string, now: number): void {
    this.keep(withUnasked(this.unasked, sha, now));
  }

  nextAt(): number | null {
    return nextUnaskedAt(this.unasked);
  }

  /** 例外を投げない（同じアラームの見直し・D1 への書き込み・次のアラームを止めないため） */
  async run(now: number): Promise<void> {
    if (this.unasked.length === 0) return;
    try {
      const { due, next } = retryUnasked(this.unasked, now);
      // 送る前に次の時刻へ進める（途中で落ちても、過ぎた時刻のアラームを詰めて鳴らさない）
      this.keep(next);
      if (isShadow(this.env().DIRECTOR_MODE)) return;
      for (let i = 0; i < due.length; i += BATCH) await this.ask(due.slice(i, i + BATCH), now);
    } catch (error) {
      console.error("付いたチェックの判定を積み直せませんでした", error);
    }
  }

  private async ask(asked: readonly UnaskedCheck[], now: number): Promise<void> {
    await this.env().GITHUB_SYNC_QUEUE.sendBatch(
      asked.map((u) => ({
        body: { kind: "checks-passed", sha: u.sha } satisfies ChecksPassedRequest,
        delaySeconds: askDelaySeconds(u, now),
      })),
    );
    // 送る間に missed が足した分も、同じ commit で作り直した分も消さないよう、sha でなく、送った物そのものだけを除く
    this.keep(this.unasked.filter((u) => !asked.includes(u)));
  }

  private keep(unasked: readonly UnaskedCheck[]): void {
    this.unasked = unasked;
    if (unasked.length === 0) this.kv.delete(UNASKED_KEY);
    else this.kv.put(UNASKED_KEY, unasked);
  }
}
