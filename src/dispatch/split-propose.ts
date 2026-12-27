import { isShadow } from "../director/contract.ts";
import {
  AUTO_APPROVER,
  splitComment,
  type SplitPlan,
  type SplitRequest,
  splitsAlone,
  splitSeed,
} from "../flow/core/split.ts";
import { rejectJson } from "../ingest/rejection.ts";
import type { Deps } from "./deps.ts";
import { SplitClient } from "./split-client.ts";
import { SplitStore } from "./split-store.ts";

type Proposal = { issue: number; run: number; plan: SplitPlan };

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
  const { labels } = await github.issue(o.issue);
  const auto = splitsAlone(o.plan, labels);
  const written = await write({ ...o, auto }, parent, { store, github, now: deps.now() });
  if (auto && typeof written === "number") await requestSplit(o, env);
  return written;
}

/** 答え待ちのラベルが付くまでの見込み（受け手は、付いてから作る） */
const HELD_AFTER_SECONDS = 30;

/** 回を終える前に積む。積めなければ 502 になり、呼び直しで積み直せる（重なっても、作るのは 1 度だけ） */
async function requestSplit(o: Proposal, env: Env): Promise<void> {
  const body: SplitRequest = {
    kind: "split-issue",
    issue: o.issue,
    plan: await planId(o.issue, o.run, o.plan),
    login: AUTO_APPROVER,
  };
  await env.GITHUB_SYNC_QUEUE.sendBatch([{ body, delaySeconds: HELD_AFTER_SECONDS }]);
}

async function write(
  o: Proposal & { auto: boolean },
  parent: number | null,
  { store, github, now }: { store: SplitStore; github: SplitClient; now: number },
): Promise<number | Response> {
  const id = await planId(o.issue, o.run, o.plan);
  await store.propose({ id, run: o.run, plan: o.plan, parent, auto: o.auto }, now);
  // コメントを書いた後に答えを失った呼び直し
  const before = await store.latest();
  if (before?.plan_id === id && before.comment_id !== null) return before.comment_id;
  const body = splitComment({ issue: o.issue, id, plan: o.plan, auto: o.auto });
  const comment = await github.comment(o.issue, body);
  if (comment === null) return unavailable();
  await store.commented(id, comment.id, comment.author);
  return comment.id;
}

/**
 * `/done` の split を D1 に残し、案のコメントを書いて、その番号を返す（人の番の DM が、問いのコメントと同じに文を出す）。
 * 自動で進める範囲なら、分ける頼みも積む。残せなければ 502 で、回は終わらない。影では書かずに null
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
