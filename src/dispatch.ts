import type { Action } from "./core/types.ts";

/**
 * 影でないとき（`DIRECTOR_MODE` が "live"）に、指揮が決めた「すること」を送る口。
 * Routine の起動の依頼は FIRE_QUEUE へ、ラベルの写しは GITHUB_SYNC_QUEUE へ送る。中身は次の PR で作る。
 * 指揮は、送った後に D1 に書けなかったとき同じ「すること」をもう一度渡すので、受け手は id ではなく
 * （Issue・回・仕事）で重複を捨てる必要がある。
 */
export async function sendActions(_env: Env, _actions: readonly Action[]): Promise<void> {}
