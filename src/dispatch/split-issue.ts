import { isShadow } from "../director/contract.ts";
import { humanHeld, labelFlags, LABELS, onlyAnswer } from "../flow/core/labels.ts";
import { login } from "../flow/core/person.ts";
import {
  approvalComment,
  approvalMarker,
  AUTO_APPROVER,
  AUTO_SPLIT_WAIT_MS,
  CHILD_START,
  childBody,
  childMarker,
  childPriority,
  parseSplitPlan,
  recordedApprover,
  restBody,
  type SplitChild,
  splitOrder,
  splitsAlone,
  type SplitPlan,
  type SplitRequest,
} from "../flow/core/split.ts";
import { excluded } from "../flow/core/triage.ts";
import { assigneeCandidates } from "../github/core/working-assignee.ts";
import { fetchWriter } from "../github/writer.ts";
import { readAutoStage } from "../repository/auto-stage.ts";
import { directorOf } from "../repository/scope.ts";
import { DEFAULT_RETRY_AFTER_SECONDS, writeResult } from "./core/dispatch.ts";
import type { Deps } from "./deps.ts";
import { CALL_TIMEOUT_MS } from "./github-call.ts";
import { SplitClient, SplitStopped } from "./split-client.ts";
import { trusts } from "./split-propose.ts";
import { type SplitChildRow, type SplitRow, SplitStore } from "./split-store.ts";

const retry = { kind: "retry", delaySeconds: DEFAULT_RETRY_AFTER_SECONDS } as const;

type Work = {
  issue: number;
  row: SplitRow;
  plan: SplitPlan;
  labels: string[];
  /** 子の担当者にする人を、試す順に（分割を認めた人は、手を取ってから先頭に足す） */
  owners: string[];
  /** 元の Issue を書いた人を信頼できるか（子の、自動で進める上限に使う） */
  trusted: boolean;
  env: Env;
  github: SplitClient;
  store: SplitStore;
  d: Deps;
};

/**
 * 分ける頼みの受け手。積むのは、認めるコメント（`/split <案の番号>`）を受けた受け口か、自動で分ける案を残したところ（split-propose.ts）。人が認めたなら書き込みの権限を確かめ、いちばん新しい案のとおりに
 * 子の Issue・sub-issue・依存を作る。進みを D1 に書くので、途中で失敗しても、受け直しか同じコメントの書き直しで続きから進む
 */
export async function handleSplit(
  message: Message<unknown>,
  request: SplitRequest,
  env: Env,
  d: Deps,
): Promise<void> {
  let reason: string;
  let verdict: SplitStopped["verdict"] = { kind: "ok" };
  try {
    reason = isShadow(env.DIRECTOR_MODE)
      ? "shadow"
      : await approve(request, env, d, message.attempts);
  } catch (error) {
    console.error("分割の案から子の Issue を作れませんでした", request.issue, error);
    verdict = error instanceof SplitStopped ? error.verdict : retry;
    reason = "failed";
  }
  const result = writeResult(verdict, "written", message.attempts);
  console.log("分割の頼み", { ...request, reason, result, attempts: message.attempts });
  if (result === "retry" && verdict.kind === "retry") {
    message.retry({ delaySeconds: verdict.delaySeconds });
    return;
  }
  if (result === "gave-up") await tellGaveUp(request, env, d);
  message.ack();
}

async function tellGaveUp(request: SplitRequest, env: Env, d: Deps): Promise<void> {
  try {
    const github = await SplitClient.open(env, d, 1);
    await github.comment(request.issue, notice(GAVE_UP(request.plan)));
  } catch (error) {
    console.error("分割をあきらめたことを Issue に書けませんでした", request.issue, error);
  }
}

/** 自動コメントの印を付け、人の答えと数えないようにする */
const notice = (text: string): string => `<!-- routines-metrics:split-notice -->\n${text}`;

const GAVE_UP = (id: string): string =>
  `分割の途中で失敗しました。できた分は残っています。もう一度 \`/split ${id}\` とコメントすると、続きから作ります。`;

const STALE =
  "その案では分けられません（新しい案があるか、この Issue がもう答え待ちでないか、親の Issue が変わりました）。今回は何も作っていません。";

const CHANGED = (id: string): string =>
  `ラベルが変わったので、承認を待たずに分けるのをやめました。まだ何も作っていません。この案で分けるなら、\`/split ${id}\` とコメントしてください。`;

const REVERTED = (id: string): string =>
  `設定「レビューする対象」が「高危険度のみ」か「不可逆のみ」で、自動で始める 1 日の上限もある、と確かめられなかった（設定が変わったか、読めなかった）ので、承認を待たずに分けるのをやめました。まだ何も作っていません。この案で分けるなら、\`/split ${id}\` とコメントしてください。`;

async function approve(
  request: SplitRequest,
  env: Env,
  d: Deps,
  attempts: number,
): Promise<string> {
  const store = new SplitStore(env, request.issue);
  const row = await store.latest();
  if (row === null) return "no-plan";
  const refused = await refusal(request, row, env, d);
  if (refused !== null) return refused;
  const github = await SplitClient.open(env, d, attempts);
  const issue = await github.issue(request.issue);
  const parsed = parseSplitPlan(JSON.parse(row.plan));
  if (!parsed.ok) throw new SplitStopped("残した案を読めません", { kind: "fatal" });
  const { plan } = parsed;
  const unfit = await unfitReason({ request, row, issue, plan, github }, env, d.now());
  if (unfit !== null) return unfit;
  const owners = assigneeCandidates([...issue.assignees, login(issue.author)]);
  const trusted = await trusts(issue, env, d);
  const work = { issue: request.issue, row, plan, labels: issue.labels, owners, trusted, env };
  await buildAlone({ ...work, github, store, d }, issue.body ?? "", request);
  return "split";
}

type Seen = { state: string | null; labels: string[] };
type Look = {
  request: SplitRequest;
  row: SplitRow;
  issue: Seen;
  plan: SplitPlan;
  github: SplitClient;
};

/** 今の Issue では作らない理由。無ければ null。人がすることの残るときは、Issue に知らせる */
async function unfitReason(o: Look, env: Env, now: number): Promise<string | null> {
  const { request, row, issue, github } = o;
  const early =
    request.login === AUTO_APPROVER && row.approved_at === null
      ? await autoUnfit(o, env, now)
      : null;
  if (early !== null) return early;
  if (approvable(request, row, issue) && !(await moved(github, request.issue, row))) return null;
  await github.comment(request.issue, notice(STALE));
  return "stale";
}

/**
 * 案を出してから作るまでに、人が答えた・止めた・見立てを変えたなら、承認なしでは作らない。答え待ちになる前に作ると、
 * 作り終えた Issue に後から答え待ちのラベルが付いて止まるので、なるまで待つ
 */
async function autoUnfit(
  { request, row, issue, plan, github }: Look,
  env: Env,
  now: number,
): Promise<string | null> {
  if (issue.state !== "open") return "closed";
  const held = humanHeld(labelFlags(issue.labels));
  if (!held || (await directorOf(env).waitingRun(request.issue)) !== row.run) {
    if (now - row.proposed_at > AUTO_SPLIT_WAIT_MS) return "not-waiting";
    throw new SplitStopped("案を出した回の答え待ちになっていません", retry);
  }
  const stopped = await stoppedBy(row, plan, issue.labels, env);
  if (stopped === null) return null;
  const text = stopped === "changed" ? CHANGED : REVERTED;
  await github.comment(request.issue, notice(text(row.plan_id)));
  return stopped;
}

/** 承認を待たずに分ける理由が、もう成り立たないか。範囲の内として出した案を、後から設定の段で通すことはしない */
async function stoppedBy(
  row: SplitRow,
  plan: SplitPlan,
  labels: readonly string[],
  env: Env,
): Promise<"changed" | "reverted" | null> {
  if (!onlyAnswer(labelFlags(labels))) return "changed";
  if (row.auto_reason !== "wide") return splitsAlone(plan, labels) ? null : "changed";
  if (excluded(labels)) return "changed";
  return (await readAutoStage(env)) === "wide" ? null : "reverted";
}

/** Issue を読まずに分かる、作らない理由。無ければ null */
async function refusal(
  request: SplitRequest,
  row: SplitRow,
  env: Env,
  d: Deps,
): Promise<string | null> {
  if (row.plan_id === request.plan && row.finished_at !== null) return "finished";
  // 自動の印は、オーケストレーターが案を出したときにだけ付ける
  if (request.login === AUTO_APPROVER)
    return row.approved_by === AUTO_APPROVER && row.plan_id === request.plan ? null : "not-auto";
  const writer = await fetchWriter(env, request.login, d.fetch as typeof fetch, {
    timeoutMs: CALL_TIMEOUT_MS,
  });
  if (writer === null) throw new SplitStopped("書き手の権限を聞けませんでした", retry);
  return writer ? null : "no-permission";
}

/** 案を出した後に親が変わったか（案のまま作ると、孫ができるか、別の Epic に子が付く）。作り始めた後は見ない */
const moved = async (github: SplitClient, issue: number, row: SplitRow): Promise<boolean> =>
  row.approved_at === null && (await github.parent(issue)) !== row.parent;

/** コメントを書き終えたいちばん新しい案で、開いた Issue がまだ答えを待っているか（作り始めた後の続きなら、ラベルは問わない） */
function approvable(request: SplitRequest, row: SplitRow, issue: Seen): boolean {
  if (row.plan_id !== request.plan || row.comment_id === null || issue.state !== "open")
    return false;
  return row.approved_at !== null || humanHeld(labelFlags(issue.labels));
}

/** 同じ頼みが並んで届いても、1 つの受け手だけが作る */
async function buildAlone(w: Work, body: string, request: SplitRequest): Promise<void> {
  const id = w.row.plan_id;
  if (!(await w.store.lease(id, w.d.now())))
    throw new SplitStopped("ほかの受け手が作っています", retry);
  try {
    // 手を取る前に読んだ行では、先の受け手が作り始めていたかが分からない
    const row = (await w.store.latest()) ?? w.row;
    const approver =
      request.via === "console" ? await recordApproval({ ...w, row }, request) : request.login;
    await w.store.approve(id, approver, w.d.now());
    // 作り始めた後の続きなら、先に認めた人のままにする（台帳の印と同じ）
    const first = row.approved_at === null ? approver : row.approved_by;
    const owners = assigneeCandidates([login(first), ...w.owners]);
    await build({ ...w, row, owners }, body);
  } finally {
    await w.store.release(id);
  }
}

/**
 * 管理画面で認めた記録を、作り始める前に書き、記録にある認めた人を返す（前の受け取りが書いていれば、その人）。
 * 書けなければ投げて、作らずに受け直す
 */
async function recordApproval(
  { issue, row, github, store, d }: Work,
  request: SplitRequest,
): Promise<string> {
  // 手を取るまでの間に案が替わった。見ていない案を認めたとは書かず、受け直しで古い案として断る
  if (row.plan_id !== request.plan) throw new SplitStopped("認めた後に案が替わりました", retry);
  if (row.approval_comment_id !== null) return request.login;
  const { plan_id: id, author, proposed_at: since } = row;
  const before =
    author === null
      ? null
      : await github.lostComment(issue, approvalMarker(issue, id), { author, since });
  const written =
    before ?? (await github.comment(issue, approvalComment(issue, id, request.login)));
  // 書けたのに番号を読めないときは、受け直しが印で見つける
  if (written === null) throw new SplitStopped("認めた記録のコメントの番号を読めません", retry);
  const approver = (before === null ? null : recordedApprover(before.body)) ?? request.login;
  await store.approvalCommented(id, written.id, approver, d.now());
  return approver;
}

async function build(w: Work, body: string): Promise<void> {
  const made = await w.store.children(w.row.plan_id);
  for (const child of splitOrder(w.plan.children) ?? []) {
    const row = made.get(child.key) ?? (await create(w, child));
    made.set(child.key, row);
    if (row.linked_at === null) await link(w, child, row, made);
  }
  await (w.plan.rest === undefined
    ? w.github.addLabels(w.issue, ["type:epic"])
    : narrow(w, w.plan.rest, made, body));
  // 止めていたラベルは最後に外す。先に外すと、Epic の印・前提が付く前に、オーケストレーターが次の回を起こす
  const held = [
    LABELS.refine,
    LABELS.research,
    LABELS.implement,
    LABELS.human,
    LABELS.answer,
    LABELS.help,
  ];
  for (const name of held.filter((l) => w.labels.includes(l)))
    await w.github.removeLabel(w.issue, name);
  await w.store.finish(w.row.plan_id, w.d.now());
}

async function create(w: Work, child: SplitChild): Promise<SplitChildRow> {
  const id = w.row.plan_id;
  // 前にも認めて作り始めていれば、作れたのに答えを失った子があるかもしれない
  const lost =
    w.row.approved_at === null || w.row.author === null
      ? null
      : await w.github.lost(childMarker(w.issue, id, child.key), {
          author: w.row.author,
          since: w.row.proposed_at,
        });
  const made =
    lost ??
    (await w.github.create({
      title: child.title,
      body: childBody(w.issue, id, child, w.trusted),
      labels: [child.risk, child.effort, CHILD_HOLD],
    }));
  await w.store.addChild(id, child.key, made);
  return { key: child.key, child: made.number, child_id: made.id, linked_at: null };
}

/** 前提を結び終えるまで、自動で拾わせない印 */
const CHILD_HOLD = LABELS.human;

/** 止める印は最後に外す（外れると自動で拾えるので、前提を結ぶ前に着手させない） */
async function link(
  w: Work,
  child: SplitChild,
  row: SplitChildRow,
  made: ReadonlyMap<string, SplitChildRow>,
): Promise<void> {
  for (const key of child.after) {
    const before = made.get(key);
    if (before !== undefined) await w.github.blockedBy(row.child, before.child_id);
  }
  await w.github.addSubIssue(w.row.parent ?? w.issue, row.child_id);
  await start(w, row.child);
  await w.store.linked(w.row.plan_id, child.key, w.d.now());
}

/**
 * 担当者・優先度・合図の順に付け、止める印を外す。止める印がもう無ければ、前の受け取りで外し終えている（答えだけを失った）ので
 * 触らない。合図を付け直すと、もう始まった整えをやり直させる
 */
async function start(w: Work, child: number): Promise<void> {
  const { labels, assignees } = await w.github.issue(child);
  if (!labels.includes(CHILD_HOLD)) return;
  if (assignees.length === 0) await assignFirst(w, child);
  const priority = childPriority(w.labels);
  await w.github.addLabels(child, [...(priority === null ? [] : [priority]), CHILD_START]);
  await w.github.removeLabel(child, CHILD_HOLD);
}

/** だれも担当者にできなくても、分割は止めない（空のままなら、起動の前に人に聞く。working-assignee.ts） */
async function assignFirst(w: Work, child: number): Promise<void> {
  for (const name of w.owners) if (await w.github.assign(w.env, child, name)) return;
}

/** 元の Issue を残りの仕事に狭め、足した兄弟のすべてを前提にする */
async function narrow(
  w: Work,
  rest: NonNullable<SplitPlan["rest"]>,
  made: ReadonlyMap<string, SplitChildRow>,
  body: string,
): Promise<void> {
  for (const row of made.values()) await w.github.blockedBy(w.issue, row.child_id);
  const next = restBody(w.row.plan_id, rest, body);
  if (next !== null) await w.github.rewrite(w.issue, next);
}
