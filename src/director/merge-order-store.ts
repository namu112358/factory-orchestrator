/** 人が離れている間（AFK）に Approve を待っていた PR の印を付け外しし、戻った後に、その PR を 1 本ずつ直す順番を決める（Issue #2308） */
import { loginKey } from "../flow/core/person.ts";
import type { Observed, ObservedPull } from "../github/core/observe.ts";
import type { PrFact } from "../github/core/pulls.ts";
import type { ObservedRead } from "../github/observe.ts";
import type { PullLedger } from "../github/pull-ledger.ts";
import { awaitMark, type HoldSpan } from "./core/conflict-hold.ts";
import { runningAt } from "./core/live-run.ts";
import { mergeOrder, waitsTurn } from "./core/merge-order.ts";
import type { PlanHost } from "./plan-host.ts";
import { loadLedger, parseList } from "./plan-store.ts";

/** 始まりをもう見た AFK（ログイン名 → 始まり） */
const SEEN_KEY = "afk.seen";

type Signals = {
  signal(issue: number, cause: string, urgent: boolean, now: number, at: number): void;
};

/** 担当者は、台帳に写す前の、今読んだもので決める */
export function noteAwaiting(
  host: PlanHost,
  issue: number,
  { labels, assignees, pull }: Observed,
): void {
  if (pull === null) return;
  const pulls: PullLedger = host.pulls();
  const mark = pulls.awaitMark(pull.number);
  const since = host.afk(issue, host.now(), assignees)?.since ?? null;
  const next = awaitMark({ labels, pull }, mark, since);
  if (next !== mark) pulls.markAwaiting(pull.number, next);
}

/**
 * 始まりを初めて見た人がいれば、その人が担当で AFK の効く PR を見直しに積む（離れる前から待っていて動きの無い PR は、ほかに見直す
 * きっかけが無く、印が付かない）。会話で進めた PR は担当者が台帳に無いことがあるので、分からないものは、だれの始まりでも積む。
 * D1 を読めないときは控えが空なので、もう見たことも忘れない
 */
export function reviewLeft(host: PlanHost, engine: Signals): void {
  const now = host.now();
  const away = host.away(now);
  const seen = host.kv.get<Record<string, number>>(SEEN_KEY) ?? {};
  const left = new Set(away.filter((a) => seen[a.login] !== a.since).map((a) => a.login));
  if (left.size === 0) return;
  host.kv.put(SEEN_KEY, Object.fromEntries(away.map(({ login, since }) => [login, since])));
  const pulls: PullLedger = host.pulls();
  for (const issue of pulls.openTargets(host.naming().prAuthor)) {
    const on = host.owners().assignees(issue);
    const starts = on?.some((name) => left.has(loginKey(name))) && host.afk(issue, now) !== null;
    if (on === null || starts) engine.signal(issue, "afk-started", false, now, now);
  }
}

/** 入れる順を決めるために、Approve を待つかと変更ファイルを読む PR か。target は Issue か、会話で進めた PR の番号 */
export function tracksOrder(
  host: PlanHost,
  target: number,
  assignees?: readonly string[],
): boolean {
  const pulls: PullLedger = host.pulls();
  return pulls.hasAwaitMark(target) || host.afk(target, host.now(), assignees) !== null;
}

/** files: 変更ファイルの全部（全部は読めていなければ null）。held: 前の見直しで、今の頭の衝突を期限なしに置いた */
type MarkedRow = {
  pr: number;
  target: number;
  files: string | null;
  below: number | null;
  held: number;
};

// 順番に入れるのは、オーケストレーターが直しを受け持つ PR だけ。人が Issue のブランチで進める PR（human-driven）と、Issue だけが閉じた
// PR（done）が先頭になると、だれも直さず、知らせも出ないまま、後ろが止まる。会話で進めた PR の human-driven は、ふだんの姿。
// 積んだ相手は、印のある PR の中だけで探す（印の無い PR は組に入らない）。held に、前の頭で読んだ衝突は入れない（見直しても姿が
// 変わらず、先頭どうしが見直しを積み合い続ける）
const MARKED = `
  SELECT p.pr, COALESCE(p.issue, p.pr) AS target,
    CASE WHEN p.issue IS NOT NULL THEN CASE WHEN i.touch_full = 1 THEN i.touch END
      WHEN p.touch_full_sha = p.touch_sha THEN p.touch END AS files,
    (SELECT MAX(b.pr) FROM pulls b
      WHERE b.afk_since IS NOT NULL AND b.head_ref = p.base_ref AND b.pr != p.pr) AS below,
    i.phase = CASE WHEN p.issue IS NULL THEN 'human-driven' ELSE 'approve-wait' END
      AND i.conflict_sha = p.head_sha AND i.next_at IS NULL AS held
  FROM pulls p LEFT JOIN plan_issues i ON i.issue = COALESCE(p.issue, p.pr)
  WHERE p.afk_since IS NOT NULL
    AND (p.issue IS NULL OR COALESCE(i.phase, '') NOT IN ('human-driven', 'done'))`;

/** 衝突の直しが動いているか */
function fixingConflict(host: PlanHost, target: number, now: number): boolean {
  const { runs } = loadLedger(host.sql, target);
  return runs.at(-1)?.conflictOnly === true && runningAt(runs, now);
}

/** 印のある PR のうち、今は AFK の効かないもの（離れている人の PR は動かないので、順番に入れない）と、順番を待つか */
function turnsOf(host: PlanHost): { rows: MarkedRow[]; waits: (pr: number) => boolean } {
  const now = host.now();
  const rows = host.sql
    .exec<MarkedRow>(MARKED)
    .toArray()
    .filter((r) => host.afk(r.target, now) === null);
  const order = mergeOrder(
    rows.flatMap(({ pr, below, files }) => {
      const all = parseList<string>(files);
      return all === null ? [] : [{ pr, below, files: all }];
    }),
  );
  const fixing = new Set(rows.filter((r) => fixingConflict(host, r.target, now)).map((r) => r.pr));
  return { rows, waits: (pr) => waitsTurn(order, fixing, pr) };
}

/** 衝突だけなら直さずに置く間（AFK の間か、組の先頭でない間）。置かなければ null */
export function holdingOf(
  host: PlanHost,
  target: number,
  pull: ObservedPull | null,
): HoldSpan | null {
  const afk = host.afk(target, host.now());
  if (afk !== null || pull?.conflict !== true) return afk;
  return turnsOf(host).waits(pull.number) ? { until: null } : null;
}

/** 置いた PR のうち、もう順番を待たないものを見直しに積む（先頭が抜けた・変更ファイルか担当者が替わった）。except: 今見直している番号 */
function releaseTurns(host: PlanHost, engine: Signals, except: number | null): void {
  const { rows, waits } = turnsOf(host);
  const now = host.now();
  const held = rows.filter((r) => r.held === 1 && r.target !== except);
  for (const { target } of held.filter((r) => !waits(r.pr))) {
    engine.signal(target, "turn", true, now, now);
  }
}

/** PR が閉じた出来事なら、次の 1 本を見直しに積む（土台が動かないので、ほかにきっかけが無い。印は、出来事を台帳に書いたときに外れている） */
export function noteLeft(host: PlanHost, engine: Signals, fact: PrFact | undefined): void {
  if (fact?.kind === "pull" && !fact.open) releaseTurns(host, engine, null);
}

/** 見直しを終えた後。読めなかった見直しでは積まない（置いたまま読めない先頭を、間を空けずに見直し続ける） */
export function noteReviewed(
  host: PlanHost,
  engine: Signals,
  target: number,
  { observed }: Pick<ObservedRead, "observed">,
): void {
  if (observed !== null) releaseTurns(host, engine, target);
}
