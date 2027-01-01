/**
 * 比べの全部の回で使う額（$）の上限。並べて流しても超えないように、動いている回の上限まで足して数える。
 */

/**
 * `--max-budget-usd` は、返事が 1 つ終わってから確かめるので、最後の返事の分だけ超えて止まる。その分を空けておく。
 * `refine` でいちばん大きい返事は、整えた本文の書き込み（見本では 7 千字まで）。考える分と読み込みを足しても収まる額で、
 * 1 回の平均が約 $0.19 のまま、$4 で 20 回を始められる額にする
 */
const SLACK = 0.15;

/** 残りがこれより少なければ始めない。`refine` の 1 回の平均（約 $0.19）に足りず、途中で止まって払い損になる */
const LEAST = 0.2;

/** settle: 取り置いた上限を返し、使った額を数えて返す。額が分からなければ（null）、その回の上限まで使ったと数える */
type Held = { budget: number; settle: (cost: number | null) => number };

export class Purse {
  private readonly total: number;
  /** 動いている回に取り置いた額 */
  private readonly held = new Map<symbol, number>();
  private wake = Promise.withResolvers<void>();
  spent = 0;
  /** 1 回でも始めたか。始めた後は、spent が 0 でも、動いている回が払っていることがある */
  started = false;

  constructor(total: number) {
    this.total = total;
  }

  /**
   * 1 回の上限を most までで取り置く。残りが足りなければ、動いている回の終わりを待ち、それでも足りなければ、残りに合わせて下げる。
   * 始めても払い損になる残りなら null
   */
  async take(most: number): Promise<Held | null> {
    while (this.left() < most && this.held.size > 0) await this.wake.promise;
    const budget = Math.min(most, this.left());
    if (budget < Math.min(most, LEAST)) return null;
    const key = Symbol("回");
    this.held.set(key, budget + SLACK);
    this.started = true;
    return { budget, settle: (cost) => this.settle(key, cost ?? budget) };
  }

  /** 次の回に渡せる上限 */
  private left(): number {
    const held = [...this.held.values()].reduce((sum, one) => sum + one, 0);
    return this.total - this.spent - held - SLACK;
  }

  private settle(key: symbol, cost: number): number {
    this.held.delete(key);
    this.spent += cost;
    this.wake.resolve();
    this.wake = Promise.withResolvers<void>();
    return cost;
  }
}
