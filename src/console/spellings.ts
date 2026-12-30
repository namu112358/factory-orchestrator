type Table =
  | "check_results"
  | "github_events"
  | "local_checks"
  | "pr_revisions"
  | "pull_facts"
  | "pull_requests"
  | "repository_mode_changes"
  | "routine_claims"
  | "runs";

/**
 * 表にある綴りだけを、索引の頭を飛び飛びに引いて集める（lower(repository) で絞ると、全部のリポジトリの行を読む）。
 * WITH RECURSIVE の中に置く
 */
export const spellings = (name: string, table: Table): string =>
  `${name}(repository) AS (
     SELECT MIN(repository) FROM ${table}
     UNION ALL
     SELECT (SELECT MIN(t.repository) FROM ${table} t WHERE t.repository > ${name}.repository)
     FROM ${name} WHERE ${name}.repository IS NOT NULL)`;
