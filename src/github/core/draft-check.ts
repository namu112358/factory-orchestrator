import { APPROVAL_CHECK_NAME } from "../../flow/core/rules.ts";
import type { Naming } from "../../repository/core/naming.ts";
import { CHECK_NAME as PROTECTIONS_CHECK_NAME } from "./merge-protections.ts";

const MERGIFY_APP_SLUG = "mergify";

/** オーケストレーターの App が書くチェック */
const OWN_CHECKS: readonly string[] = [APPROVAL_CHECK_NAME, PROTECTIONS_CHECK_NAME];

/** PR を作る bot の App の slug（`<slug>[bot]`）。bot でなければ、App が分からないので null */
const ownAppSlug = ({ prAuthor }: Pick<Naming, "prAuthor">): string | null =>
  /^(.+)\[bot\]$/u.exec(prAuthor.toLowerCase())?.[1] ?? null;

/** checks が null なら、その App のチェックを全部除く */
type Uncounted = { app: string; checks: readonly string[] | null };

/**
 * draft の間も数えないチェック。Ready の後か人の Approve の後でしか通らないものだけ（リポジトリごとに外す設定は作らない。例外が
 * 増えると、決まりが読めなくなる）。同じ名前でも、ほかの App が付けたチェックは数える
 */
export function uncountedInDraft(naming: Pick<Naming, "prAuthor">): Uncounted[] {
  const own = ownAppSlug(naming);
  const mergify = { app: MERGIFY_APP_SLUG, checks: null };
  return own === null ? [mergify] : [mergify, { app: own, checks: OWN_CHECKS }];
}

export function countsInDraft(
  check: { name: string; appSlug: string | null },
  naming: Pick<Naming, "prAuthor">,
): boolean {
  const slug = check.appSlug?.toLowerCase();
  return !uncountedInDraft(naming).some(
    ({ app, checks }) => app === slug && (checks === null || checks.includes(check.name)),
  );
}
