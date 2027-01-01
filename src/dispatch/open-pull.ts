/**
 * `/done` の pull_request から、PR を作る App（core/open-pull.ts の prAppId・prAppKey）でdraft の PR を作る。
 * トークンは呼ぶたびに、OPEN_PULL_PERMISSIONS だけに絞って作る（PR を作るのは 1 回の実装で 1 回なので、控えない）。
 */
import type { GithubClient } from "../github/client.ts";
import { accessTokenRequest } from "../github/core/app-token.ts";
import { answerOf, appClient, appFrom, mintAppToken } from "../github/read-token.ts";
import {
  ARTIFACT_KEYS,
  ARTIFACT_NAMES,
  artifactBody,
  type ArtifactKey,
  artifactWaitMs,
  createdPull,
  createdStackNumber,
  type Layers,
  OPEN_PULL_PERMISSIONS,
  openPullBody,
  openPulls,
  type PlacedArtifacts,
  prAppId,
  prAppKey,
  type PrAppEnv,
  type PullHead,
  type PullRequestInput,
  refusalText,
  type StackLink,
  stackStep,
} from "./core/open-pull.ts";
import { assigned } from "./core/pull-people.ts";
import type { Deps } from "./deps.ts";

export type OpenPullEnv = PrAppEnv & { GITHUB_API_URL?: string };

/**
 * assignment: 担当者を足した結果（足す人を渡したときだけ）。status は GitHub の答え（届かなければ 0）
 * placed: 証拠と解説を PR の Artifacts に置いた結果
 * sha: PR の頭の commit（GitHub の答えから読めなければ null）
 * stack: 下の PR とスタックにつないだ結果（stackOn を渡し、番号か、そのブランチの開いた PR があったときだけ）
 */
export type OpenedPull = {
  ok: true;
  number: number;
  sha: string | null;
  assignment?: { status: number; assigned: boolean };
  placed: PlacedArtifacts;
  stack?: StackLink;
};
type OpenPullResult = OpenedPull | { ok: false; reason: string };

type Target = { client: GithubClient; owner: string; repo: string };

/** PR を作る App のトークンで呼ぶ口。作れなければ理由の文 */
async function targetOf(env: OpenPullEnv, deps: Deps): Promise<Target | string> {
  const app = appFrom({
    idName: "GITHUB_PR_APP_ID",
    keyName: "GITHUB_PR_APP_PRIVATE_KEY",
    appId: prAppId(env),
    pem: prAppKey(env),
    repository: env.GITHUB_REPOSITORY,
    api: env.GITHUB_API_URL,
  });
  if (app === null) return "PR を作る App の値か GITHUB_REPOSITORY がありません";
  const minted = await mintAppToken(
    app,
    deps.fetch,
    deps.now(),
    accessTokenRequest(app.repository, OPEN_PULL_PERMISSIONS),
  );
  if (typeof minted === "string") return minted;
  const [owner = "", repo = ""] = app.repository.split("/");
  return { client: appClient(app, deps.fetch, minted.token), owner, repo };
}

/** PR を作る。作れなければ理由の文 */
async function create(
  target: Target,
  input: PullRequestInput,
  base: string,
): Promise<PullHead | string> {
  const { client, owner, repo } = target;
  const made = await answerOf(() =>
    client.request("POST /repos/{owner}/{repo}/pulls", {
      owner,
      repo,
      ...openPullBody(input, base),
    }),
  );
  return madeOrOpen(made, { ...target, head: input.head, base });
}

/**
 * PR を作る。同じブランチの PR がもう開いていれば（GitHub は 422 で断る。`/done` の呼び直しなど）、その PR を作ったものとする。
 * reuse なら、向き先が違っても、そのブランチの開いた PR があれば作らずにそれを返す（GitHub は、向き先が違えば 2 つめを作れてしまう）。
 * 作れなければ理由の文を返す（App の値・トークン・GitHub の答え）。assignee を渡せば、作った（開いていた）PR の担当者に足す。
 * stackOn（下の層のブランチか、下の PR の番号）を渡せば、その PR とスタックにつなぐ。つなげなくても PR は返す
 */
export async function openPull(
  env: OpenPullEnv,
  deps: Deps,
  input: PullRequestInput,
  {
    base,
    assignee = null,
    reuse = false,
    stackOn = null,
  }: { base: string; assignee?: string | null; reuse?: boolean; stackOn?: string | number | null },
): Promise<OpenPullResult> {
  const target = await targetOf(env, deps);
  if (typeof target === "string") return { ok: false, reason: target };
  const open = reuse ? await findOpen({ ...target, head: input.head }) : null;
  const pull = open ?? (await create(target, input, base));
  if (typeof pull === "string") return { ok: false, reason: pull };
  const { number } = pull;
  const assignment = assignee === null ? null : await addAssignee(target, number, assignee);
  const placed = await placeArtifacts(target, number, input, deps.sleep);
  const stack = stackOn === null ? null : await linkTo(target, stackOn, number);
  return {
    ok: true,
    ...pull,
    ...(assignment === null ? {} : { assignment }),
    placed,
    ...(stack === null ? {} : { stack }),
  };
}

const linkTo = (target: Target, below: string | number, upper: number): Promise<StackLink | null> =>
  typeof below === "number"
    ? linkLayers(target, { lower: below, upper })
    : linkStack({ ...target, head: below }, upper);

/**
 * 下の層（below のブランチ）の開いた PR と、upper の PR をスタックにつなぐ。下の層の開いた PR が無ければ、何もせず null。
 * 2 つ以上あれば、どれに積んだのか分からないので、選ばずにつなげなかったと答える
 */
async function linkStack(below: Branch, upper: number): Promise<StackLink | null> {
  const listed = await listOpen(below);
  if (listed.status !== 200) return unlinked(listed);
  const [lower, ...others] = openPulls(listed.json).map(({ number }) => number);
  if (lower === undefined) return null;
  if (others.length > 0) {
    const open = [lower, ...others].map((number) => `#${number}`).join("・");
    const detail = `下の層のブランチに開いた PR が 2 つ以上あり（${open}）、どれにつなぐか決められません`;
    return { linked: false, http_status: listed.status, detail };
  }
  return await linkLayers(below, { lower, upper });
}

async function linkLayers(target: Target, layers: Layers): Promise<StackLink> {
  const { client, owner, repo } = target;
  const found = await answerOf(() =>
    client.request("GET /repos/{owner}/{repo}/stacks", { owner, repo, pull_request: layers.lower }),
  );
  if (found.status !== 200) return unlinked(found);
  const step = stackStep(found.json, layers);
  if (step.kind === "linked") return { linked: true, number: step.number };
  return step.kind === "add"
    ? await addToStack(target, { stack: step.number, upper: layers.upper })
    : await createStack(target, layers);
}

async function addToStack(
  { client, owner, repo }: Target,
  { stack, upper }: { stack: number; upper: number },
): Promise<StackLink> {
  const added = await answerOf(() =>
    client.request("POST /repos/{owner}/{repo}/stacks/{stack_number}/add", {
      owner,
      repo,
      stack_number: stack,
      pull_requests: [upper],
    }),
  );
  return added.status === 200 ? { linked: true, number: stack } : unlinked(added);
}

async function createStack(
  { client, owner, repo }: Target,
  { lower, upper }: Layers,
): Promise<StackLink> {
  const made = await answerOf(() =>
    client.request("POST /repos/{owner}/{repo}/stacks", {
      owner,
      repo,
      // 下から順
      pull_requests: [lower, upper],
    }),
  );
  return made.status === 201
    ? { linked: true, number: createdStackNumber(made.json) }
    : unlinked(made);
}

const unlinked = (answer: { status: number; refused?: unknown }): StackLink => ({
  linked: false,
  http_status: answer.status,
  detail: refusalText(answer.refused),
});

/** 渡されたものを 1 つずつ置く（GitHub は書き込みを並べて送らないよう求めている）。片方を置けなくても、もう片方は置く */
async function placeArtifacts(
  target: Target,
  number: number,
  input: PullRequestInput,
  sleep: Deps["sleep"],
): Promise<PlacedArtifacts> {
  const placed: PlacedArtifacts = {};
  for (const key of ARTIFACT_KEYS) {
    const html = input[key];
    if (html !== undefined) placed[key] = await placeArtifact(target, { number, key, html }, sleep);
  }
  return placed;
}

/**
 * 1 つ置く（同じ名前なら新しい版になるので、置き直しても重ならない）。作ったばかりの PR には、GitHub が一時的に 500 で断ることがある。
 * 置けなくても PR はできているので、`/done` は断らず、結果だけを答える
 */
async function placeArtifact(
  c: Target,
  { number, key, html }: { number: number; key: ArtifactKey; html: string },
  sleep: (ms: number) => Promise<void> = (ms) => scheduler.wait(ms),
): Promise<"placed" | "failed"> {
  for (let tried = 0; ; tried += 1) {
    const put = await answerOf(() =>
      c.client.request("PUT /repos/{owner}/{repo}/pulls/{pull_number}/artifacts/{identifier}", {
        owner: c.owner,
        repo: c.repo,
        pull_number: number,
        identifier: ARTIFACT_NAMES[key],
        ...artifactBody(html),
      }),
    );
    if (put.status === 200 || put.status === 201) return "placed";
    const wait = artifactWaitMs(put.status, tried);
    if (wait === null) {
      console.error("PR に置けませんでした", { key, pr: number, status: put.status, tried });
      return "failed";
    }
    await sleep(wait);
  }
}

/** 担当者を足す（足すだけなので、何度しても同じ。人が付けた担当者は外さない）。Pull requests の書き込みで、PR にも足せる */
async function addAssignee(
  c: Target,
  number: number,
  assignee: string,
): Promise<NonNullable<OpenedPull["assignment"]>> {
  const added = await answerOf(() =>
    c.client.request("POST /repos/{owner}/{repo}/issues/{issue_number}/assignees", {
      owner: c.owner,
      repo: c.repo,
      issue_number: number,
      assignees: [assignee],
    }),
  );
  return { status: added.status, assigned: assigned(added.json, assignee) };
}

type Branch = Target & { head: string };

/** そのブランチの開いた PR の一覧の答え。base を渡せば、その向き先のものだけ */
const listOpen = ({ client, owner, repo, head }: Branch, base?: string) =>
  answerOf(() =>
    client.request("GET /repos/{owner}/{repo}/pulls", {
      owner,
      repo,
      head: `${owner}:${head}`,
      ...(base === undefined ? {} : { base }),
      state: "open",
    }),
  );

/** そのブランチの開いた PR（無ければ null）。読めなければ理由の文 */
async function findOpen(c: Branch, base?: string): Promise<PullHead | string | null> {
  const listed = await listOpen(c, base);
  return listed.status === 200
    ? (openPulls(listed.json)[0] ?? null)
    : `開いた PR を読めません（HTTP ${listed.status}）`;
}

/** 作った PR か、同じブランチの開いた PR。どちらも無ければ理由の文 */
async function madeOrOpen(
  made: { status: number; json: unknown; refused?: unknown },
  c: Branch & { base: string },
): Promise<PullHead | string> {
  const created = createdPull(made.json);
  if (created !== null) return created;
  const refused = refusalText(made.refused);
  const said = refused === "" ? "" : `。GitHub の答え: ${refused}`;
  if (made.status !== 422) return `PR を作れません（HTTP ${made.status}）${said}`;
  const open = await findOpen(c, c.base);
  if (open !== null && typeof open !== "string") return open;
  return `PR を作れません（HTTP 422。${open ?? "同じブランチの開いた PR もありません"}）${said}`;
}
