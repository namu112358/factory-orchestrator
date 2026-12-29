import { parseNaming, type Naming, type NamingVars } from "./core/naming.ts";

/**
 * docs/design/naming.md。どれも任意の秘密でない設定の値なので、生成した Env の型には無い（wrangler.jsonc に書かない。無ければ既定）。
 * 合わない値は使わずに既定にし、記録に出す（値そのものは出さない）
 */
export function namingOf(env: object): Naming {
  const vars = env as NamingVars;
  const { naming, problems } = parseNaming({
    ISSUE_BRANCH: str(vars.ISSUE_BRANCH),
    ROUTINE_PR_AUTHOR: str(vars.ROUTINE_PR_AUTHOR),
    BASE_BRANCH: str(vars.BASE_BRANCH),
    CI_CHECK_NAMES: str(vars.CI_CHECK_NAMES),
    IGNORED_CHECKS: str(vars.IGNORED_CHECKS),
    REVIEW_CHECK: str(vars.REVIEW_CHECK),
    MERGE_QUEUE_CHECK: str(vars.MERGE_QUEUE_CHECK),
    MERGE_QUEUE_FAILED_TITLES: str(vars.MERGE_QUEUE_FAILED_TITLES),
  });
  for (const problem of problems) console.error(`名前の設定: ${problem}。既定を使います`);
  return naming;
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
