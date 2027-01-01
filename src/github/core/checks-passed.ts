/** 人の Approve のほかに、付いたチェックが全部通ったか（チェック `checks-passed`）の頼みと答え。値の数え方は observe.ts の countedRuns */
import * as v from "valibot";

import { CHECKS_PASSED_NAME } from "../../flow/core/rules.ts";
import { record } from "../../flow/core/schema.ts";
import type { Naming } from "../../repository/core/naming.ts";
import { extraStateOf, gatesOf, stateOf } from "./check-state.ts";
import { settledStatusSha } from "./commit-status.ts";
import { countsInDraft, withoutOwn } from "./draft-check.ts";
import { ownPull } from "./github.ts";
import { countedRuns } from "./observe.ts";
import { isMergifyQueueBranch, isQueueHead } from "./queue-pulls.ts";
import { present, type Pull, pullShape, readEvent, rows } from "./schema.ts";

/** sha が null なら、開いている PR の頭の commit ごとに頼み直す（毎時の突き合わせ） */
const ChecksPassedRequestSchema = record({
  kind: v.literal("checks-passed"),
  sha: v.nullable(v.string()),
});

export type ChecksPassedRequest = v.InferOutput<typeof ChecksPassedRequestSchema>;

export const isChecksPassedRequest = (x: unknown): x is ChecksPassedRequest =>
  v.is(ChecksPassedRequestSchema, x);

/** 出来事を受けてから判定するまで。この間の出来事は、1 回の判定にまとめる（src/director/core/check-windows.ts） */
export const CHECKS_PASSED_DELAY_SECONDS = 60;

type Event = ReturnType<typeof readEvent>;
type App = { id: number | null; slug: string | null };

/** 自分の App は、名前（PR の作者）だけでなく ID でも見る。PR の作者が bot でない設定でも、自分の書き込みで判定を繰り返さないため */
type OwnApp = Pick<Naming, "prAuthor"> & { appId: string | undefined };

const counts = (name: string, app: App, own: OwnApp): boolean =>
  countsInDraft({ name, appSlug: app.slug }, own) &&
  withoutOwn([{ name, app }], own.appId).length > 0;

const isMain = (branch: string | null, e: Event): boolean =>
  branch !== null && branch === e.repository.default_branch;

const isOffBranch = (branch: string | null, e: Event): boolean =>
  isMain(branch, e) || (branch !== null && isMergifyQueueBranch(branch));

/** 列の試しのブランチは元の PR の commit も含むので、この commit を頭に持つブランチだけで見分ける */
function isOffStatus(e: Event): boolean {
  const branches = e.branches.filter(present);
  const tips = branches.filter((b) => b.commit.sha === e.sha);
  return (
    branches.some((b) => isMain(b.name, e)) ||
    (tips.length > 0 && tips.every((b) => isOffBranch(b.name, e)))
  );
}

/**
 * 既定のブランチか、列の試しの commit の出来事。PR の頭ではないので、オーケストレーターに聞く前に捨てる。ブランチが分からなければ
 * 捨てない
 */
function isOffPulls(event: string, e: Event): boolean {
  if (event === "check_run") return isOffBranch(e.check_run?.check_suite.head_branch ?? null, e);
  if (event === "check_suite") return isOffBranch(e.check_suite.head_branch, e);
  // fork のブランチの名前は、だれでも付けられる
  if (event === "pull_request")
    return ownPull(e.pull_request) && isOffBranch(e.pull_request.head.ref, e);
  return isOffStatus(e);
}

/** 始まりと、通った終わりでは頼まない（通った終わりは、組の終わりで 1 回にまとまる） */
function changedRunSha({ action, check_run: run }: Event, own: OwnApp): string | null {
  if (run === null || !counts(run.name ?? "", run.app, own)) return null;
  return action === "completed" && extraStateOf(run) !== "success" ? run.head_sha : null;
}

/** 数えないチェックだけの組（Mergify と、この App）では頼まない */
const endedSuiteSha = ({ action, check_suite: suite }: Event, own: OwnApp): string | null =>
  action === "completed" && counts(CHECKS_PASSED_NAME, suite.app, own) ? suite.head_sha : null;

const NEW_HEAD: ReadonlySet<string | null> = new Set(["opened", "reopened", "synchronize"]);

function changedSha(event: string, payload: unknown, own: OwnApp): string | null {
  const read = readEvent(payload);
  if (event === "check_run") return changedRunSha(read, own);
  if (event === "check_suite") return endedSuiteSha(read, own);
  if (event === "pull_request")
    return NEW_HEAD.has(read.action) ? read.pull_request.head.sha : null;
  return settledStatusSha(event, payload);
}

/** 答えが変わりうる出来事なら、その commit。開いている PR の頭かは、受け手が確かめる */
export const changedChecksSha = (event: string, payload: unknown, own: OwnApp): string | null =>
  isOffPulls(event, readEvent(payload)) ? null : changedSha(event, payload, own);

/**
 * 版の PR。名前だけで外すと、似せた名前の PR にチェックが付かないので、作者と出所も見る。ほかの作者が作る版の PR には付く
 * （付いても困らない。CI が流れなければ、終わらないまま残る）
 */
const isRelease = (pull: Pull): boolean =>
  pull.user.login === "github-actions[bot]" &&
  pull.head.ref?.startsWith("release-please--") === true;

/** 開いている PR の一覧から、チェックを付ける頭の commit。版の PR（CI を流さない）と、列の一時的な PR には付けない */
export function headsToMark(json: unknown): string[] {
  const marked = v
    .parse(rows(pullShape), json)
    .filter(present)
    .filter((p) => !(ownPull(p) && (isRelease(p) || isQueueHead(p.user.login, p.head.ref))));
  return [...new Set(marked.map((p) => p.head.sha).filter(present))];
}

/** 終わりを待つもの（付いていない名前も）と、落ちたものの名前 */
type OpenChecks = { failed: string[]; waiting: string[] };

/**
 * 通っていないチェック。数えるものと 1 つずつの読み方は、readChecks に draft を渡したときと同じ（列に入っている間も数える）。レビューの合否は、付いていれば数え、付くのは待たない
 * （レビュー役が見ない PR もあるため）
 */
export function openChecks(
  json: unknown,
  naming: Naming,
  knownGates: readonly string[],
): OpenChecks {
  const { runs, named, review, extra } = countedRuns(json, naming);
  const states = [
    ...[...named, ...review].map((run) => ({ name: run.name ?? "", state: stateOf(run) })),
    ...extra.map((run) => ({ name: run.name ?? "", state: extraStateOf(run) })),
  ];
  const absent = naming.ciChecks.filter((name) => !runs.some((r) => r.name === name));
  const namesOf = (pending: boolean) =>
    states
      .filter((s) => s.state !== "success" && (s.state === "pending") === pending)
      .map((s) => s.name);
  const missing = [...absent, ...gatesOf(runs, knownGates).gateMissing];
  const sorted = (names: string[]) => [...new Set(names)].toSorted((a, b) => a.localeCompare(b));
  return { failed: sorted(namesOf(false)), waiting: sorted([...namesOf(true), ...missing]) };
}

export type Passed = OpenChecks & {
  /** unread: チェックを読めなかった。denied: commit status を読む権限が無い（チェックだけで決めた） */
  note?: "unread" | "denied" | undefined;
};

/** 前の success を残さないために書く。待てば読めるようになるので、落ちたとはしない */
export const UNREAD: Passed = { failed: [], waiting: [], note: "unread" };

const NOTES = {
  unread: "GitHub からチェックを読めなかったので、確かめ直すまで通しません。",
  denied:
    "commit status を読む権限が無いので、数えていません（App の Commit statuses の Read-only が要る）。",
} as const;

const row = (name: string): string => `- \`${name}\``;

const list = (title: string, names: readonly string[]): string[] =>
  names.length === 0 ? [] : [`### ${title}`, names.map(row).join("\n")];

function answerOf({ failed, waiting, note }: Passed) {
  if (failed.length > 0)
    return { status: "completed", conclusion: "failure", title: "落ちたチェックがある" };
  if (waiting.length > 0 || note === "unread")
    return { status: "in_progress", conclusion: undefined, title: "チェックを待っている" };
  return { status: "completed", conclusion: "success", title: "付いたチェックが全部通った" };
}

/** `POST /check-runs` の本文 */
export function checksPassedRun(sha: string, passed: Passed) {
  const { title, ...answer } = answerOf(passed);
  const summary = [
    ...list("落ちた", passed.failed),
    ...list("待っている（まだ付いていないものも）", passed.waiting),
    ...(passed.note === undefined ? [] : [NOTES[passed.note]]),
  ].join("\n\n");
  return {
    name: CHECKS_PASSED_NAME,
    head_sha: sha,
    ...answer,
    output: { title, summary: summary || title },
  };
}
