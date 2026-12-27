/**
 * PR に置いた証拠が古くなったら、証拠の先頭に印を出す頼みの受け手（積むのは受け口。判定は core/evidence.ts）。
 * 人が証拠を見て承認できるように知らせるだけで、マージは止めない
 */
import { isShadow } from "../director/contract.ts";
import type { EvidenceCheckRequest } from "../github/core/evidence-check.ts";
import { type Pull, pullShape, read } from "../github/core/schema.ts";
import { DEFAULT_RETRY_AFTER_SECONDS, type GithubVerdict, writeResult } from "./core/dispatch.ts";
import {
  changedSince,
  changesOf,
  differing,
  type Evidence,
  evidenceCommits,
  evidencesOf,
  type Freshness,
  markedEvidence,
  type PullCommit,
  pullCommits,
} from "./core/evidence.ts";
import type { Deps } from "./deps.ts";
import { githubCall, writeClient, writeTokenFor } from "./github-call.ts";
import { notConfigured, REPOSITORY } from "./write.ts";

/** GitHub に聞けなかった（やり直すかは verdict が決める） */
class Unanswered extends Error {
  readonly verdict: GithubVerdict;
  readonly status: number | null;
  constructor(verdict: GithubVerdict, status: number | null) {
    super("GitHub に聞けませんでした");
    this.verdict = verdict;
    this.status = status;
  }
}

/** 1 回呼んで本文を返す。2xx でなければ Unanswered を投げる */
type Ask = (route: string, params?: Record<string, string | number>) => Promise<unknown>;

/** 影のときは書かずに捨てる。同じ頼みを 2 回受けても、印が同じなら書かない。上限と 5xx は遅らせて受け直し、ほかの失敗はあきらめる */
export async function handleEvidenceCheck(
  message: Message<unknown>,
  { pr }: EvidenceCheckRequest,
  env: Env,
  d: Deps,
): Promise<void> {
  if (isShadow(env.DIRECTOR_MODE)) {
    console.warn("影なので、証拠の印を確かめずに捨てます", pr);
    message.ack();
    return;
  }
  const { verdict, marked } = await attempt(env, pr, message.attempts, d);
  const result = writeResult(verdict, marked > 0 ? "written" : "unchanged", message.attempts);
  console.log("証拠の印の確かめ", { pr, result, marked, attempts: message.attempts });
  if (result === "retry" && verdict.kind === "retry") {
    message.retry({ delaySeconds: verdict.delaySeconds });
    return;
  }
  if (result === "gave-up") console.error("証拠の印を確かめるのをあきらめました", pr);
  message.ack();
}

type Outcome = { verdict: GithubVerdict; marked: number };

async function attempt(env: Env, pr: number, attempts: number, d: Deps): Promise<Outcome> {
  try {
    const ask = await askerOf(env, pr, attempts, d);
    return { verdict: { kind: "ok" }, marked: await markEvidences(ask) };
  } catch (error) {
    console.error("証拠の印を確かめられませんでした", pr, error);
    const verdict: GithubVerdict =
      error instanceof Unanswered
        ? error.verdict
        : { kind: "retry", delaySeconds: DEFAULT_RETRY_AFTER_SECONDS };
    return { verdict, marked: 0 };
  }
}

async function askerOf(env: Env, pr: number, attempts: number, d: Deps): Promise<Ask> {
  const token = await writeTokenFor(env, d, "evidence");
  if (!token || !REPOSITORY.test(env.GITHUB_REPOSITORY ?? ""))
    throw new Unanswered(notConfigured().verdict, null);
  const { client, repo } = writeClient(env, token, d);
  return async (route, params) => {
    const call = () => client.request(route, { ...repo, pull_number: pr, ...params });
    const { verdict, body, status } = await githubCall(d, call, attempts);
    if (verdict.kind !== "ok") throw new Unanswered(verdict, status);
    return body;
  };
}

const ARTIFACTS = "/repos/{owner}/{repo}/pulls/{pull_number}/artifacts";

const readEvidences = async (ask: Ask): Promise<Evidence[]> =>
  evidencesOf(await ask(`GET ${ARTIFACTS}`, { commit_oid: "all", per_page: 100 }));

/** 印を書き替えた証拠の数 */
async function markEvidences(ask: Ask): Promise<number> {
  const evidences = await readEvidences(ask);
  if (evidences.length === 0) return 0;
  const pull = read(pullShape, await ask("GET /repos/{owner}/{repo}/pulls/{pull_number}"));
  if (pull?.state !== "open") return 0;
  const commits = await readCommits(ask, pull);
  let marked = 0;
  for (const evidence of evidences) {
    const body = markedEvidence(evidence.body, await freshnessOf(ask, evidence, pull, commits));
    if (body === evidence.body) continue;
    // 比べている間に置き直された証拠を、前の中身で上書きしない（置き直しには次の push か Ready で印を付け直す）
    const now = (await readEvidences(ask)).find((e) => e.number === evidence.number);
    if (now?.body !== evidence.body) continue;
    await ask(`PATCH ${ARTIFACTS}/{artifact_number}`, { artifact_number: evidence.number, body });
    marked++;
  }
  return marked;
}

/** GitHub が返す PR の commit は 250 個まで */
const COMMIT_PAGES = [1, 2, 3];

async function readCommits(ask: Ask, pull: Pull): Promise<PullCommit[]> {
  const commits: PullCommit[] = [];
  for (const page of COMMIT_PAGES) {
    const found = pullCommits(
      await ask("GET /repos/{owner}/{repo}/pulls/{pull_number}/commits", { per_page: 100, page }),
    );
    commits.push(...found);
    if (found.length < 100) break;
  }
  const head = pull.head.sha;
  const listed = head === null || commits.some(({ sha }) => sha === head);
  return listed ? commits : [...commits, { sha: head, merge: false }];
}

async function freshnessOf(
  ask: Ask,
  evidence: Evidence,
  pull: Pull,
  commits: readonly PullCommit[],
): Promise<Freshness> {
  const head = pull.head.sha ?? "";
  const { candidates, mergedOnly } = evidenceCommits(evidence.body, commits);
  if (candidates.includes(head)) return { kind: "current" };
  let freshness: Freshness = { kind: "unknown" };
  for (const commit of candidates) {
    const added = await addedBy(ask, pull, commit);
    if (added === "none") continue;
    freshness = await compared(ask, { commit, added, mergedOnly }, pull);
    if (freshness.kind === "current") break;
  }
  return freshness;
}

/** 土台に足した変更。commit でない・土台に入っている（変更前の commit など）なら none、比べられなければ null */
async function addedBy(ask: Ask, pull: Pull, commit: string) {
  try {
    const changes = changesOf(
      await ask("GET /repos/{owner}/{repo}/compare/{basehead}", {
        basehead: `${pull.base.ref ?? ""}...${commit}`,
      }),
    );
    return changes?.size === 0 ? "none" : changes;
  } catch (error) {
    if (error instanceof Unanswered && (error.status === 404 || error.status === 422))
      return "none";
    throw error;
  }
}

type AtEvidence = {
  commit: string;
  added: ReturnType<typeof changesOf>;
  mergedOnly: boolean;
};

async function compared(
  ask: Ask,
  { commit, added, mergedOnly }: AtEvidence,
  pull: Pull,
): Promise<Freshness> {
  const head = pull.head.sha ?? "";
  const atHead = await addedBy(ask, pull, head);
  if (added === null || atHead === null) return { kind: "unclear", commit };
  const changed = changedSince(added, atHead === "none" ? new Map() : atHead, mergedOnly);
  if (changed.length === 0) return { kind: "current" };
  const tree = (sha: string) =>
    ask("GET /repos/{owner}/{repo}/git/trees/{tree_sha}", { tree_sha: sha, recursive: "1" });
  const files = differing(changed, [await tree(commit), await tree(head)]);
  return files.length === 0 ? { kind: "current" } : { kind: "stale", commit, files };
}
