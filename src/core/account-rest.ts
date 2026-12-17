/**
 * 使用量の上限で休んだアカウントの見分けと、休みの終わりの時刻（Issue #308。docs/routines.md）。
 *
 * 使用量の上限に当たったアカウントの口は、起動（`/fire`）は成功するが、セッションが `/claim` を呼べずに止まる。
 * 係には「起動は成功したのに、取る知らせが期限（START_DEADLINE_MS）までに来なかった回」としか見えない。
 * そこで、同じアカウントでその回が REST_STRIKES 回続いたら休みとみなす（1 回では休みにしない。ほかの理由の失敗を数えすぎないため）。
 * 休みの長さは設定の値（ACCOUNT_REST_MINUTES。既定 60 分）。休みの終わりを過ぎたら、そのアカウントの口を試す。
 * 試した回で取る知らせが来たら休みを解き、来なければ（1 回で）また同じ長さだけ休む。
 *
 * 見分けは judgeAccountRest の 1 つにまとめる。入力は回の並び（どのアカウントの口で起動したか・取れたか）で、
 * 後から別の材料（OTel の記録など）を足すときは、回の並びの結果の種類を足す。core は GitHub も Cloudflare も読まず、時刻は引数で受ける。
 */

/** 休みとみなす、同じアカウントで続いた「取る知らせの来ない期限切れ」の回の数 */
export const REST_STRIKES = 2;

/** 休みの長さの既定（分。ACCOUNT_REST_MINUTES） */
export const DEFAULT_ACCOUNT_REST_MINUTES = 60;

/** 休みの長さの上限（分。1 日） */
const MAX_ACCOUNT_REST_MINUTES = 24 * 60;

/**
 * 休みの長さ（ACCOUNT_REST_MINUTES）を読む。1 から 1440 の整数（分）だけ。無い・空なら既定。
 * 形が合わなければ既定にし、problems に理由を残す（今の設定の読み方に合わせる）
 */
export function parseAccountRest(raw: string | undefined): {
  restMs: number;
  problems: string[];
} {
  const v = (raw ?? "").trim();
  const fallback = DEFAULT_ACCOUNT_REST_MINUTES * 60_000;
  if (v === "") return { restMs: fallback, problems: [] };
  if (/^[1-9][0-9]{0,3}$/.test(v) && Number(v) <= MAX_ACCOUNT_REST_MINUTES) {
    return { restMs: Number(v) * 60_000, problems: [] };
  }
  return { restMs: fallback, problems: ["ACCOUNT_REST_MINUTES が合いません"] };
}

/**
 * 1 つのアカウントの口で起動した回。firedAt: 起動した時刻・
 * result: claimed（取る知らせが来た）・unclaimed（取る知らせが来ないまま期限切れ）・pending（まだ分からない）
 */
export type AccountRun = { firedAt: number; result: "claimed" | "unclaimed" | "pending" };

/** 見分けの答え。rest: until まで休ませる・lift: 休みを解く・keep: 今のまま */
export type RestVerdict = { kind: "rest"; until: number } | { kind: "lift" } | { kind: "keep" };

/**
 * 1 つのアカウントを休ませるかを決める（回の結果が分かったときに呼ぶ）。
 * runs: そのアカウントの口で起動した回（順は問わない。起動した時刻の順に並べ直す）・
 * rest: 今の休み（休みの終わりの時刻。終わりを過ぎていても、解くまでは持つ。無ければ null）・restMs: 休みの長さ。
 * - 休みが無い: 結果の分かった回を後ろから見て、unclaimed が REST_STRIKES 回続いていれば休ませる
 *   （間に claimed の回があれば、そこで数え直す）。
 * - 休みがある: いちばん新しい結果の分かった回が claimed なら解く。休みの終わりより後に起動した回（試した回）が
 *   unclaimed なら、1 回でまた休ませる。どちらでもなければ今のまま。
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
  let strikes = 0;
  for (const r of known.toReversed()) {
    if (r.result !== "unclaimed") break;
    strikes++;
  }
  return strikes >= REST_STRIKES ? again : { kind: "keep" };
}

/**
 * どのアカウントも休みのときの、いちばん早く休みが解ける時刻（Issue #308）。resting: 試す口のうち休みのアカウントの口と、
 * 休みの終わりの時刻（core/ports.ts の restingPorts）。休みでない口が 1 つでもあれば null（待たせない）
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
 * 持ち主の口のアカウントが、どれも休みか（Issue #326。休みの知らせを 1 回だけ出す「ひと続き」の判定）。
 * accounts: 持ち主の口の帳面のアカウント（core/ports.ts の ownerAccounts。account を書いていない口は null）・
 * resting: 休みの行（account_rests）があるアカウントの名前。休みの終わりを過ぎて試している最中のアカウントも、行が消える
 * （lift）までは休みとして数える（試した回が失敗して休みが延びるたびに、知らせ直さないため）。
 * 口が無い・account を書いていない口が 1 つでもある（休みにならない口がある）なら偽
 */
export function allAccountsResting(
  accounts: readonly (string | null)[],
  resting: ReadonlySet<string>,
): boolean {
  return accounts.length > 0 && accounts.every((a) => a !== null && resting.has(a));
}

/**
 * 休みの知らせの ID（Issue #326）。owner: 持ち主（小文字のログイン名。既定の口は null）・since: 全部休みに入った時刻。
 * 休みが続く間は変わらない（休みが延びても入った時刻は同じ）。どれかの休みが解けた後に、また全部休みになれば替わる
 */
export function restNoticeId(owner: string | null, since: number): string {
  return `account-rest:${owner ?? ""}:${since}`;
}
