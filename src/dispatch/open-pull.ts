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
  createdPullNumber,
  OPEN_PULL_PERMISSIONS,
  openPullBody,
  openPullNumber,
  type PlacedArtifacts,
  prAppId,
  prAppKey,
  type PrAppEnv,
  type PullRequestInput,
  refusalText,
} from "./core/open-pull.ts";
import { assigned } from "./core/pull-people.ts";
import type { Deps } from "./deps.ts";

export type OpenPullEnv = PrAppEnv & { GITHUB_API_URL?: string };

/**
 * assignment: 担当者を足した結果（足す人を渡したときだけ）。status は GitHub の答え（届かなければ 0）
 * placed: 証拠と解説を PR の Artifacts に置いた結果
 */
export type OpenedPull = {
  ok: true;
  number: number;
  assignment?: { status: number; assigned: boolean };
  placed: PlacedArtifacts;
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

/** PR を作り、番号を返す。作れなければ理由の文 */
async function create(
  target: Target,
  input: PullRequestInput,
  base: string,
): Promise<number | string> {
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
 * 作れなければ理由の文を返す（App の値・トークン・GitHub の答え）。assignee を渡せば、作った（開いていた）PR の担当者に足す
 */
export async function openPull(
  env: OpenPullEnv,
  deps: Deps,
  input: PullRequestInput,
  {
    base,
    assignee = null,
    reuse = false,
  }: { base: string; assignee?: string | null; reuse?: boolean },
): Promise<OpenPullResult> {
  const target = await targetOf(env, deps);
  if (typeof target === "string") return { ok: false, reason: target };
  const open = reuse ? await findOpen({ ...target, head: input.head }) : null;
  const number = open ?? (await create(target, input, base));
  if (typeof number === "string") return { ok: false, reason: number };
  const assignment =
    assignee === null ? {} : { assignment: await assign(target, number, assignee) };
  const placed = await placeArtifacts(target, number, input, deps.sleep);
  return { ok: true, number, ...assignment, placed };
}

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
      console.error("PR の Artifacts に置けませんでした", {
        artifact: key,
        pr: number,
        status: put.status,
        tried,
      });
      return "failed";
    }
    await sleep(wait);
  }
}

/** 担当者を足す（足すだけなので、何度しても同じ。人が付けた担当者は外さない）。Pull requests の書き込みで、PR にも足せる */
async function assign(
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

/** そのブランチの開いた PR の番号（無ければ null）。base を渡せば、その向き先のものだけ。読めなければ理由の文 */
async function findOpen(
  { client, owner, repo, head }: Branch,
  base?: string,
): Promise<number | string | null> {
  const listed = await answerOf(() =>
    client.request("GET /repos/{owner}/{repo}/pulls", {
      owner,
      repo,
      head: `${owner}:${head}`,
      ...(base === undefined ? {} : { base }),
      state: "open",
    }),
  );
  return listed.status === 200
    ? openPullNumber(listed.json)
    : `開いた PR を読めません（HTTP ${listed.status}）`;
}

/** 作った PR の番号か、同じブランチの開いた PR の番号。どちらも無ければ理由の文 */
async function madeOrOpen(
  made: { status: number; json: unknown; refused?: unknown },
  c: Branch & { base: string },
): Promise<number | string> {
  const created = createdPullNumber(made.json);
  if (created !== null) return created;
  const refused = refusalText(made.refused);
  const said = refused === "" ? "" : `。GitHub の答え: ${refused}`;
  if (made.status !== 422) return `PR を作れません（HTTP ${made.status}）${said}`;
  const open = await findOpen(c, c.base);
  if (typeof open === "number") return open;
  return `PR を作れません（HTTP 422。${open ?? "同じブランチの開いた PR もありません"}）${said}`;
}
