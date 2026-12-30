import { APPROVAL_CHECK_NAME } from "../../flow/core/rules.ts";
import type { Naming } from "../../repository/core/naming.ts";
import { CHECK_NAME as PROTECTIONS_CHECK_NAME } from "./merge-protections.ts";

const MERGIFY_APP_SLUG = "mergify";

/** オーケストレーターの App が書くチェック */
const OWN_CHECKS: ReadonlySet<string> = new Set([APPROVAL_CHECK_NAME, PROTECTIONS_CHECK_NAME]);

/** PR を作る bot の App の slug（`<slug>[bot]`）。bot でなければ、App が分からないので null */
const ownAppSlug = ({ prAuthor }: Pick<Naming, "prAuthor">): string | null =>
  /^(.+)\[bot\]$/u.exec(prAuthor.toLowerCase())?.[1] ?? null;

/**
 * PR が draft の間に数えるチェックか。除くのは、Ready の後か人の Approve の後でしか通らないものだけ（リポジトリごとに外す設定は
 * 作らない。例外が増えると、決まりが読めなくなる）。同じ名前でも、ほかの App が付けたチェックは数える
 */
export function countsInDraft(
  check: { name: string; appSlug: string | null },
  naming: Pick<Naming, "prAuthor">,
): boolean {
  const slug = check.appSlug?.toLowerCase() ?? null;
  if (slug === MERGIFY_APP_SLUG) return false;
  return slug === null || slug !== ownAppSlug(naming) || !OWN_CHECKS.has(check.name);
}
