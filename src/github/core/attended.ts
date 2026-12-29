/**
 * 会話で進めた PR（人と進めるセッションが、オーケストレーターの App に作らせたもの）の今の姿。ブランチの名前から Issue を引けないので、
 * PR の番号をそのまま台帳の番号にする（GitHub の Issue と PR は番号が重ならない）。
 * 中身は会話が進めるので、読むのは土台との衝突だけ（CI とレビューは通ったものとして渡し、決め手にしない）
 */
import {
  DEFAULT_NAMING,
  matchBranch,
  type Naming,
  safeBranch,
} from "../../repository/core/naming.ts";
import type { Check } from "./check-state.ts";
import { ownPull } from "./github.ts";
import { type Observed, type ObservedPull, readMergeable } from "./observe.ts";
import { nested, present, type Pull, pullShape, read, rows, text } from "./schema.ts";

const peopleShape = nested({
  labels: rows(nested({ name: text })),
  assignees: rows(nested({ login: text })),
});

const same = (a: string | null, b: string): boolean => a?.toLowerCase() === b.toLowerCase();

/**
 * オーケストレーターの App が作り、このリポジトリのブランチから土台へ向けた PR だけ。人の名前の PR は、手で書いているものと
 * 見分けられないので触らない。Issue のブランチの PR は、その Issue の台帳が受け持つ
 */
function attendable(pull: Pull, naming: Naming): boolean {
  if (!ownPull(pull) || !same(pull.user.login, naming.prAuthor)) return false;
  const { ref } = pull.head;
  return (
    pull.base.ref === naming.baseBranch && safeBranch(ref) && matchBranch(ref, naming) === null
  );
}

const names = (list: (string | null)[]): string[] => [...new Set(list.filter(present))];

/** ラベルと担当者 */
function peopleOn(json: unknown): Pick<Observed, "labels" | "assignees"> {
  const people = read(peopleShape, json);
  return {
    labels: names((people?.labels ?? []).map((l) => l?.name ?? null)),
    assignees: names((people?.assignees ?? []).map((a) => a?.login ?? null)),
  };
}

const PASSED: Check = { state: "success", completedAt: null };

/**
 * `GET /repos/{owner}/{repo}/pulls/{n}` の答えから読む。直しを受け持てない PR は outside にし、衝突を読まない（受け持った後で
 * 向き先が替わったときに、台帳の回と人待ちを終えられるように、姿は返す）
 */
export function readAttended(json: unknown, naming: Naming = DEFAULT_NAMING): Observed | null {
  const pull = read(pullShape, json);
  if (pull === null) return null;
  const { number, head } = pull;
  if (number === null || head.sha === null) return null;
  return {
    issue: number,
    open: pull.state === "open",
    closedAt: pull.closed_at,
    ...peopleOn(json),
    status: null,
    fields: {},
    pull: observedPull(json, { ...pull, number }, head.sha, !attendable(pull, naming)),
  };
}

function stateOf(pull: Pull): ObservedPull["state"] {
  if (pull.state === "open") return "open";
  return pull.merged_at === null ? "closed" : "merged";
}

function observedPull(
  json: unknown,
  pull: Pull & { number: number },
  headSha: string,
  outside: boolean,
): ObservedPull {
  const state = stateOf(pull);
  const mergeable = state === "open" && !outside ? readMergeable(json, headSha) : "clean";
  return {
    number: pull.number,
    state,
    draft: pull.draft === true,
    headSha,
    closedAt: pull.closed_at,
    ci: PASSED,
    review: PASSED,
    changesRequestedAt: null,
    conflict: mergeable === "conflict",
    conflictPending: mergeable === "unknown",
    reopenedAt: null,
    queueFailed: false,
    queueLeft: false,
    behind: false,
    attended: { quietAt: null, outside },
  };
}
