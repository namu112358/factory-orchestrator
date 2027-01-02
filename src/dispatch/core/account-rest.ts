/**
 * 使用量の上限で休んだアカウントの見分けと、休みの終わりの時刻（docs/design/routines.md）。
 *
 * 使用量の上限に当たったアカウントの口は、起動（`/fire`）は成功するが、セッションが `/claim` を呼べずに止まる。
 * オーケストレーターには「起動は成功したのに、取る知らせが期限（START_DEADLINE_MS）までに来なかった回」としか見えない。
 * そこで、同じアカウントでその回が REST_STRIKES 回続いたら休みとみなす（1 回では休みにしない。ほかの理由の失敗を数えすぎないため）。
 * 休みの終わりを過ぎたら、そのアカウントの口を試す。試した回で取る知らせが来たら休みを解き、来なければ（1 回で）また同じ長さだけ休む。
 *
 * 見分けは judgeAccountRest の 1 つにまとめる。後から別の材料（OTel の記録など）を足すときは、回の並びの結果の種類を足す。
 */
import { limitOf } from "../../flow/core/limits.ts";
import { decimalInt, envValue } from "../../flow/core/schema.ts";

const REST_STRIKES = limitOf("account-rest-strikes");

export const DEFAULT_ACCOUNT_REST_MINUTES = limitOf("account-rest");

const MAX_ACCOUNT_REST_MINUTES = 24 * 60;

export function parseAccountRest(raw: string | undefined): {
  restMs: number;
  problems: string[];
} {
  const minutes = envValue(decimalInt(1, MAX_ACCOUNT_REST_MINUTES), raw);
  return {
    restMs: (minutes ?? DEFAULT_ACCOUNT_REST_MINUTES) * 60_000,
    problems: minutes === null ? ["ACCOUNT_REST_MINUTES が合いません"] : [],
  };
}

/** unclaimed: 取る知らせが来ないまま期限切れ・pending: まだ分からない */
export type AccountRun = { firedAt: number; result: "claimed" | "unclaimed" | "pending" };

export type RestVerdict = { kind: "rest"; until: number } | { kind: "lift" } | { kind: "keep" };

/**
 * 回の結果が分かったときに呼ぶ。runs の順は問わない。
 * rest: 今の休み（休みの終わりを過ぎていても、解くまでは持つ）。
 */
export function judgeAccountRest(input: {
  runs: readonly AccountRun[];
  rest: { until: number } | null;
  restMs: number;
  now: number;
}): RestVerdict {
  const known = input.runs
    .filter((r) => r.result !== "pending")
    .toSorted((a, b) => a.firedAt - b.firedAt);
  const last = known.at(-1);
  if (last === undefined) return { kind: "keep" };
  const again: RestVerdict = { kind: "rest", until: input.now + input.restMs };
  if (input.rest !== null) {
    if (last.result === "claimed") return { kind: "lift" };
    const until = input.rest.until;
    const tried = known.some((r) => r.result === "unclaimed" && r.firedAt >= until);
    return tried && until <= input.now ? again : { kind: "keep" };
  }
  return trailingUnclaimed(known) >= REST_STRIKES ? again : { kind: "keep" };
}

/** known: 起動した時刻の古い順 */
function trailingUnclaimed(known: readonly AccountRun[]): number {
  let count = 0;
  for (const r of known.toReversed()) {
    if (r.result !== "unclaimed") break;
    count++;
  }
  return count;
}

/**
 * どのアカウントも休みのときの、いちばん早く休みが解ける時刻。resting: core/ports.ts の restingPorts。
 * 休みでない口が 1 つでもあれば null（待たせない）
 */
export function allRestingUntil(
  candidates: readonly string[],
  resting: ReadonlyMap<string, number>,
): number | null {
  if (candidates.length === 0) return null;
  let until: number | null = null;
  for (const port of candidates) {
    const t = resting.get(port);
    if (t === undefined) return null;
    until = until === null ? t : Math.min(until, t);
  }
  return until;
}

/**
 * 休みの知らせを 1 回だけ出す「ひと続き」の判定。accounts: core/ports.ts の ownerAccounts。
 * resting: 休みの行（account_rests）があるアカウントの名前。休みの終わりを過ぎて試している最中のアカウントも、行が消える
 * （lift）までは休みとして数える（試した回が失敗して休みが延びるたびに、知らせ直さないため）。
 */
export function allAccountsResting(
  accounts: readonly (string | null)[],
  resting: ReadonlySet<string>,
): boolean {
  return accounts.length > 0 && accounts.every((a) => a !== null && resting.has(a));
}

/**
 * owner: 小文字のログイン名（既定の口は null）・since: 全部休みに入った時刻。
 * 休みが続く間は変わらない（休みが延びても入った時刻は同じ）。どれかの休みが解けた後に、また全部休みになれば替わる
 */
export function restNoticeId(owner: string | null, since: number): string {
  return `account-rest:${owner ?? ""}:${since}`;
}
