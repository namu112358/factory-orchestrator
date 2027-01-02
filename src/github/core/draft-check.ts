import * as v from "valibot";

import { APPROVAL_CHECK_NAME, CHECKS_PASSED_NAME, REVIEW_WRITERS } from "../../flow/core/rules.ts";
import { record } from "../../flow/core/schema.ts";
import type { Naming } from "../../repository/core/naming.ts";
import { latest } from "./check-state.ts";
import { CHECK_NAME as PROTECTIONS_CHECK_NAME } from "./merge-protections.ts";
import { checkRunShape, present, read, reviewShape, rows } from "./schema.ts";

const MERGIFY_APP_SLUG = "mergify";

/** オーケストレーターの App が書くチェック */
const OWN_CHECKS: readonly string[] = [
  APPROVAL_CHECK_NAME,
  PROTECTIONS_CHECK_NAME,
  CHECKS_PASSED_NAME,
];

const ownRunShape = record({
  name: v.picklist(OWN_CHECKS),
  app: record({ id: v.number() }),
});

/**
 * `GET /check-runs` の行から、この App（ID で見る）が書いたチェックを除く。PR の作者が bot でなく、App の名前が分からない設定でも、
 * 自分の答えを待って終わらないことが無いように
 */
export const withoutOwn = (runs: readonly unknown[], appId: string | undefined): unknown[] =>
  runs.filter((run) => {
    const own = v.safeParse(ownRunShape, run);
    return !own.success || String(own.output.app.id) !== appId;
  });

/**
 * `GET /check-runs` の行で、この App（ID で見る）の merge-approval が、持ち主の Approve を待っているか。同じ名前のチェックは
 * ほかの App も付けられるので、数えない
 */
export function awaitsApprovalIn(runs: readonly unknown[], appId: string | undefined): boolean {
  const mine = runs
    .map((run) => read(checkRunShape, run))
    .filter(present)
    .filter((run) => run.name === APPROVAL_CHECK_NAME && String(run.app.id) === appId);
  return latest(mine)[0]?.conclusion === "neutral";
}

const OPINIONS: ReadonlySet<string | null> = new Set([
  "APPROVED",
  "CHANGES_REQUESTED",
  "DISMISSED",
]);

/** writers: author_association では数えないが、権限があると分かった人（小文字） */
type ApprovalReads = { awaitsApproval?: boolean; reviews?: unknown; writers?: ReadonlySet<string> };

/**
 * 持ち主の Approve をまだ待っているか。merge-approval は Approve されても neutral のままなので、書き込みの権限のある人の、今も効く
 * Approve（人ごとに、いちばん後の答え）があれば待っていない。土台を取り込んだだけなら Approve は残り、中身が変われば外される
 * （src/dispatch/approval-recall.ts）ので、どの commit への答えかは見ない
 */
export function stillAwaits({ awaitsApproval, reviews, writers }: ApprovalReads): boolean {
  if (awaitsApproval !== true) return false;
  const given = (read(rows(reviewShape), reviews) ?? [])
    .filter(present)
    .filter((r) => r.user.type === "User" && OPINIONS.has(r.state));
  const last = new Map(given.map((r) => [(r.user.login ?? "").toLowerCase(), r]));
  const mayWrite = (login: string, association: string | null): boolean =>
    REVIEW_WRITERS.includes(association ?? "") || writers?.has(login) === true;
  return ![...last].some(
    ([login, r]) => r.state === "APPROVED" && mayWrite(login, r.author_association),
  );
}

/** PR を作る bot の App の slug（`<slug>[bot]`）。bot でなければ、App が分からないので null */
const ownAppSlug = ({ prAuthor }: Pick<Naming, "prAuthor">): string | null =>
  /^(.+)\[bot\]$/u.exec(prAuthor.toLowerCase())?.[1] ?? null;

/** checks が null なら、その App のチェックを全部除く */
type Uncounted = { app: string; checks: readonly string[] | null };

/**
 * 数えないチェック（draft でも Ready の後でも同じ）。Ready の後か人の Approve の後でしか通らないものだけ（リポジトリごとに外す設定は作らない。例外が
 * 増えると、決まりが読めなくなる）。同じ名前でも、ほかの App が付けたチェックは数える
 */
function uncountedInDraft(naming: Pick<Naming, "prAuthor">): Uncounted[] {
  const own = ownAppSlug(naming);
  const mergify = { app: MERGIFY_APP_SLUG, checks: null };
  return own === null ? [mergify] : [mergify, { app: own, checks: OWN_CHECKS }];
}

/** 直しの回に渡す一覧。Ready の判定が `withoutOwn` で App の ID でも除く分を足す */
export const uncountedForFix = (
  naming: Pick<Naming, "prAuthor">,
  appId: string | undefined,
): (Uncounted | { app_id: string; checks: readonly string[] })[] => [
  ...uncountedInDraft(naming),
  ...(appId ? [{ app_id: appId, checks: OWN_CHECKS }] : []),
];

export function countsInDraft(
  check: { name: string; appSlug: string | null },
  naming: Pick<Naming, "prAuthor">,
): boolean {
  const slug = check.appSlug?.toLowerCase();
  return !uncountedInDraft(naming).some(
    ({ app, checks }) => app === slug && (checks === null || checks.includes(check.name)),
  );
}
