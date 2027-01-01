import * as v from "valibot";

import { positiveInt, record } from "../../flow/core/schema.ts";
import { id, nested, read, text } from "./schema.ts";

/**
 * 前提（blocked by）を外された Issue を見直す頼み。受け口（ingest）が積み、写しの受け手（dispatch）がオーケストレーターに渡す
 */
const UnblockedRequestSchema = record({ kind: v.literal("unblocked"), issue: positiveInt });

export type UnblockedRequest = v.InferOutput<typeof UnblockedRequestSchema>;

export const isUnblockedRequest = (x: unknown): x is UnblockedRequest =>
  v.is(UnblockedRequestSchema, x);

/**
 * 依存を変えた直後の数秒は、GitHub が前の前提の数を返す（#762）。見直しの合図の時刻だけを遅らせると、同じ Issue の早い合図に
 * まとまって前の数を読むので、頼みごと遅らせて、必ず後でもう一度読む
 */
export const UNBLOCKED_DELAY_SECONDS = 60;

const eventShape = record({
  action: text,
  blocked_issue: nested({ number: id, state: text, repository_url: text }),
  repository: nested({ id, full_name: text }),
});

type Repository = v.InferOutput<typeof eventShape>["repository"];

/** Issue の `repository_url` が、このリポジトリを指すか。名前（`/repos/<owner>/<repo>`）の形と、GitHub の文書の例にある ID（`/repositories/<id>`）の形がある */
export function isOwnUrl(url: string | null, { id: own, full_name: name }: Repository): boolean {
  if (url === null) return false;
  const path = url.toLowerCase();
  if (name !== null && path.endsWith(`/repos/${name.toLowerCase()}`)) return true;
  return own !== null && path.endsWith(`/repositories/${own}`);
}

/**
 * `issue_dependencies` の Webhook から積む頼み。同じ解除は、前提だった側にも `blocking_removed` で届くが、待っていた側が
 * 別のリポジトリのことがあるので積まない。待っていた Issue がこの出来事のリポジトリのものと確かめられなければ、番号を
 * 取り違えないよう積まない（毎時の突き合わせが拾う）
 */
export function unblockedRequestOf(event: string, payload: unknown): UnblockedRequest | null {
  if (event !== "issue_dependencies") return null;
  const p = read(eventShape, payload);
  if (p?.action !== "blocked_by_removed") return null;
  const { number: issue, state, repository_url } = p.blocked_issue;
  if (issue === null || state !== "open") return null;
  return isOwnUrl(repository_url, p.repository) ? { kind: "unblocked", issue } : null;
}
