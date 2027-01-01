import { isShadow } from "../director/contract.ts";
import {
  AUTO_APPROVER,
  type AutoReason,
  splitComment,
  type SplitPlan,
  type SplitRequest,
  splitsAlone,
  splitSeed,
} from "../flow/core/split.ts";
import { excluded } from "../flow/core/triage.ts";
import { fetchWriter } from "../github/writer.ts";
import { rejectJson } from "../ingest/rejection.ts";
import { readAutoStage } from "../repository/auto-stage.ts";
import type { Deps } from "./deps.ts";
import { CALL_TIMEOUT_MS } from "./github-call.ts";
import { SplitClient } from "./split-client.ts";
import { type SplitRow, SplitStore } from "./split-store.ts";

/** asked: 問いのコメントが一緒に届いた */
type Proposal = { issue: number; run: number; plan: SplitPlan; asked: boolean };
type SplitIssue = Awaited<ReturnType<SplitClient["issue"]>>;

async function planId(issue: number, run: number, plan: SplitPlan): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(splitSeed(issue, run, plan)),
  );
  return new Uint8Array(digest).toHex().slice(0, 12);
}

const unavailable = () =>
  Response.json({ error: "分割の案を残せませんでした", reason: "split-failed" }, { status: 502 });

/** 孫を作らないよう、Epic の子なら rest を求め、そうでなければ断る */
function misfit(plan: SplitPlan, parent: number | null): Response | null {
  if ((plan.rest !== undefined) === (parent !== null)) return null;
  return rejectJson(
    parent === null
      ? "親の無い Issue なので、split に rest は付けません"
      : "もう Epic の子なので、split に rest（この Issue に残す仕事）が要ります",
    400,
    "bad-shape",
  );
}

/** 書いた人を、自動で拾うときと同じに信頼できるか。確かめられなければ false */
export async function trusts(
  { standing }: Pick<SplitIssue, "standing">,
  env: Env,
  deps: Deps,
): Promise<boolean> {
  if (standing.trusted || standing.login === null) return standing.trusted;
  const options = { timeoutMs: CALL_TIMEOUT_MS };
  return (await fetchWriter(env, standing.login, deps.fetch as typeof fetch, options)) === true;
}

/**
 * 承認を待たずに分ける理由。待つなら null。問いと書いた人を見るのは、設定「レビューする対象」の段で初めて自動になる案だけ（自動の範囲の案は、
 * どの設定でも同じに分ける）
 */
async function autoReasonOf(
  o: Proposal,
  issue: SplitIssue,
  env: Env,
  deps: Deps,
): Promise<AutoReason | null> {
  if (splitsAlone(o.plan, issue.labels)) return "scope";
  if (o.asked || excluded(issue.labels)) return null;
  if ((await readAutoStage(env)) !== "wide") return null;
  return (await trusts(issue, env, deps)) ? "wide" : null;
}

async function record(o: Proposal, env: Env, deps: Deps): Promise<number | Response> {
  const store = new SplitStore(env, o.issue);
  if (await store.alreadySplit())
    return rejectJson("もう 1 度分けた Issue なので、これ以上は分けません", 409, "already-split");
  const github = await SplitClient.open(env, deps, 1);
  const parent = await github.parent(o.issue);
  if (parent === "elsewhere")
    return rejectJson("親が別のリポジトリにあるので、分けられません", 400, "bad-shape");
  const refused = misfit(o.plan, parent);
  if (refused !== null) return refused;
  return keep(o, parent, { store, github, env, deps });
}

type Tools = { store: SplitStore; github: SplitClient; env: Env; deps: Deps };

/** 案を D1 に残してコメントに書き、承認を待たない案なら、分ける頼みを積む */
async function keep(
  o: Proposal,
  parent: number | null,
  { store, github, env, deps }: Tools,
): Promise<number | Response> {
  const auto = await autoReasonOf(o, await github.issue(o.issue), env, deps);
  const id = await planId(o.issue, o.run, o.plan);
  await store.propose({ id, run: o.run, plan: o.plan, parent, auto }, deps.now());
  // 呼び直しの間に設定やラベルが変わっても、初めに残した決め方のまま進める
  const row = await store.latest();
  if (row?.plan_id !== id) return unavailable();
  const written = await write(o, row, { store, github });
  if (row.approved_by === AUTO_APPROVER && typeof written === "number")
    await requestSplit(o, id, env);
  return written;
}

/** 答え待ちのラベルが付くまでの見込み（受け手は、付いてから作る） */
const HELD_AFTER_SECONDS = 30;

/** 回を終える前に積む。積めなければ 502 になり、呼び直しで積み直せる（重なっても、作るのは 1 度だけ） */
async function requestSplit(o: Proposal, plan: string, env: Env): Promise<void> {
  const body: SplitRequest = {
    kind: "split-issue",
    issue: o.issue,
    plan,
    login: AUTO_APPROVER,
  };
  await env.GITHUB_SYNC_QUEUE.sendBatch([{ body, delaySeconds: HELD_AFTER_SECONDS }]);
}

async function write(
  o: Proposal,
  { plan_id: id, comment_id: before, approved_by: by, auto_reason: reason }: SplitRow,
  { store, github }: { store: SplitStore; github: SplitClient },
): Promise<number | Response> {
  // コメントを書いた後に答えを失った呼び直し
  if (before !== null) return before;
  const auto = by === AUTO_APPROVER ? (reason ?? "scope") : null;
  const body = splitComment({ issue: o.issue, id, plan: o.plan, auto });
  const comment = await github.comment(o.issue, body);
  if (comment === null) return unavailable();
  await store.commented(id, comment.id, comment.author);
  return comment.id;
}

/**
 * `/done` の split を D1 に残し、案のコメントを書いて、その番号を返す（人の番の DM が、問いのコメントと同じに文を出す）。
 * 承認を待たない案なら、分ける頼みも積む。残せなければ 502 で、回は終わらない。影では書かずに null
 */
export async function proposeSplit(
  o: Proposal,
  env: Env,
  deps: Deps,
): Promise<number | Response | null> {
  if (isShadow(env.DIRECTOR_MODE)) {
    console.warn("影なので、分割の案を書かずに捨てます", o.issue);
    return null;
  }
  try {
    return await record(o, env, deps);
  } catch (error) {
    console.error("分割の案を残せませんでした", o.issue, error);
    return unavailable();
  }
}
