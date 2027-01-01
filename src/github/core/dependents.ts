import * as v from "valibot";

import { positiveInt, record } from "../../flow/core/schema.ts";
import { isOwnUrl } from "./dependencies-event.ts";
import { id, nested, present, read, rows, text } from "./schema.ts";

/**
 * 閉じた Issue を前提（blocked by）にしている Issue を見直す頼み。閉じた出来事は前提の側にだけ届き、待っている Issue の番号を
 * 持たないので、受け口（ingest）が積み、写しの受け手（dispatch）が GitHub に聞く。すぐ読むと前の前提の数が返るので、
 * UNBLOCKED_DELAY_SECONDS だけ遅らせて積む
 */
const DependentsRequestSchema = record({ kind: v.literal("dependents"), closed: positiveInt });

export type DependentsRequest = v.InferOutput<typeof DependentsRequestSchema>;

export const isDependentsRequest = (x: unknown): x is DependentsRequest =>
  v.is(DependentsRequestSchema, x);

const closedShape = record({ action: text, issue: nested({ number: id }) });

/** `issues` の `closed` から積む頼み。待っている Issue があるかは出来事から分からないので、いつも積む */
export function dependentsRequestOf(event: string, payload: unknown): DependentsRequest | null {
  if (event !== "issues") return null;
  const p = read(closedShape, payload);
  if (p?.action !== "closed" || p.issue.number === null) return null;
  return { kind: "dependents", closed: p.issue.number };
}

const dependentRows = v.array(v.unknown());

const dependentList = rows(nested({ number: id, state: text, repository_url: text }));

/** このページの行の数（続きのページがあるかを見る）と、見直す Issue の番号 */
type Dependents = { count: number; issues: number[] };

/**
 * `GET /repos/{owner}/{repo}/issues/{閉じた Issue}/dependencies/blocking` の答えから、repository（owner/name）の開いている
 * Issue を選ぶ。一覧には別のリポジトリの Issue も入り、番号だけでは取り違える。一覧の形でなければ null
 */
export function dependentsOf(json: unknown, repository: string): Dependents | null {
  const all = read(dependentRows, json);
  if (all === null) return null;
  const own = { id: null, full_name: repository };
  const issues = v
    .parse(dependentList, all)
    .filter(present)
    .flatMap((r) =>
      r.number !== null && r.state === "open" && isOwnUrl(r.repository_url, own) ? [r.number] : [],
    );
  return { count: all.length, issues };
}
