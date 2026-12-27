/**
 * PR の区分（docs/jobs/classify.md）を読み、人の承認を待たずにマージしてよければ、チェック `change-class` を success にする。
 * 待つなら neutral にする（赤くしない）。Mergify（.mergify.yml）は、success でなければ持ち主の Approve を待つ。
 *
 *   GH_TOKEN=… GITHUB_REPOSITORY=<owner>/<repo> PR_NUMBER=… HEAD_SHA=… MERGE_MODE=hitl|hotl node --experimental-strip-types scripts/check-change-class.ts
 *
 * 本文は出来事の中身でなく今のものを読む（続けて書き換えられたとき、後から終わった古い実行が、古い本文で決めないように）。
 * チェックは commit に付くので、同じ頭の commit の開いている PR も全部見る（軽い区分の PR をもう 1 つ開いて、success を付けられないように）。
 */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

import {
  approvalReason,
  CLASS_CHECK_NAME,
  exceptionReason,
  type MergeMode,
  mergeModeOf,
} from "../src/flow/core/change-class.ts";
import { type Api, api } from "./release-review.ts";

/** これより多く書き換えた本文は、全部の版を確かめられないので、承認を待たせる */
const MAX_EDITS = 100;

/** これより多い PR が同じ commit を含めば、全部は確かめられないので、承認を待たせる */
const MAX_PULLS = 50;

const PULL = `number headRefOid body userContentEdits(first: ${MAX_EDITS}) { totalCount nodes { diff } }`;
const QUERY = `query($owner: String!, $name: String!, $number: Int!, $sha: GitObjectID!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) { ${PULL} }
    object(oid: $sha) {
      ... on Commit { associatedPullRequests(first: ${MAX_PULLS}) { totalCount nodes { ${PULL} } } }
    }
  }
}`;

type Pull = {
  number: number;
  headRefOid: string;
  body: string;
  userContentEdits: { totalCount: number; nodes: ({ diff: string | null } | null)[] } | null;
};

type Answer = {
  data?: {
    repository?: {
      pullRequest?: Pull | null;
      object?: { associatedPullRequests?: { totalCount: number; nodes: Pull[] } | null } | null;
    } | null;
  };
  errors?: unknown;
};

type Target = {
  repository: string;
  number: number;
  sha: string;
  token: string;
  mode: MergeMode;
};

const pullReason = (pull: Pull, mode: MergeMode): string | undefined => {
  // 1 度も書き換えていなければ、nodes は空で totalCount は 0
  const edits = pull.userContentEdits;
  if (edits === null || edits.totalCount !== edits.nodes.length) {
    return "本文の前の版を、全部は読めない";
  }
  return approvalReason(
    pull.body,
    edits.nodes.map((edit) => edit?.diff ?? null),
    mode,
  );
};

const read = async (target: Target, fetcher: typeof fetch) => {
  const [owner, name] = target.repository.split("/");
  const variables = { owner, name, number: target.number, sha: target.sha };
  const response = await fetcher("https://api.github.com/graphql", {
    method: "POST",
    headers: { Authorization: `Bearer ${target.token}` },
    body: JSON.stringify({ query: QUERY, variables }),
  });
  if (!response.ok) throw new Error(`GraphQL: HTTP ${response.status}`);
  const answer = (await response.json()) as Answer;
  const repository = answer.data?.repository;
  const own = repository?.pullRequest;
  const sharing = repository?.object?.associatedPullRequests;
  if (answer.errors !== undefined || !own || !sharing) throw new Error("GraphQL の答えを読めない");
  return { own, sharing };
};

const LIST = ".oxlint-complexity.json";
/** PATH から探さない理由は scripts/debt-gate.ts の GIT と同じ */
const GIT = "/usr/bin/git";

const git = (root: string, ...args: string[]): string => {
  const result = spawnSync(GIT, args, { cwd: root, encoding: "utf8" });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
};

/**
 * PR を main に合わせた commit（root の HEAD）の例外の一覧が、origin/main より増えたか。
 * ほかの枝に向けた PR は待たせる。合わせる枝の中身で、増やした分を隠せるため（main に向け直すと、edited で確かめ直す）
 */
export const listReason = (root: string, base: string): string | undefined => {
  if (base !== "main") return "向き先が main でない";
  const at = (ref: string): string | null =>
    git(root, "ls-tree", "--name-only", ref, LIST) === ""
      ? null
      : git(root, "show", `${ref}:${LIST}`);
  const renames = git(
    root,
    "diff",
    "--name-status",
    "-M",
    "--diff-filter=R",
    "origin/main",
    "HEAD",
  );
  const renamed = renames
    .split("\n")
    .filter((line) => line !== "")
    .map((line): [string, string] => {
      const [, before = "", after = ""] = line.split("\t");
      return [after, before];
    });
  return exceptionReason(at("origin/main"), at("HEAD"), new Map(renamed));
};

const reasonOf = async (
  target: Target,
  fetcher: typeof fetch,
  list: () => string | undefined,
): Promise<string | undefined> => {
  const { own, sharing } = await read(target, fetcher);
  if (sharing.totalCount !== sharing.nodes.length) return "同じ commit の PR を、全部は読めない";
  const sameHead = sharing.nodes.filter(
    (pull) => pull.number !== own.number && pull.headRefOid === target.sha,
  );
  const waiting = sameHead.find((pull) => pullReason(pull, target.mode) !== undefined);
  return (
    pullReason(own, target.mode) ??
    list() ??
    (waiting && `同じ commit の #${waiting.number} が、承認を待っている`)
  );
};

const report = (call: Api, sha: string, reason: string | undefined): Promise<unknown> =>
  call(
    "check-runs",
    {},
    {
      method: "POST",
      body: {
        name: CLASS_CHECK_NAME,
        head_sha: sha,
        status: "completed",
        conclusion: reason === undefined ? "success" : "neutral",
        output: {
          title:
            reason === undefined
              ? "人は見ていない（承認を待たずにマージできる）"
              : "持ち主の答えを待つ",
          summary:
            reason ??
            "人を待たせる区分ではない（番人のパス（CODEOWNERS）に触っていれば、別の規則で Approve を待つ）",
        },
      },
    },
  );

/** 読めなかったときも、前の実行の success を残さないように neutral を書いてから投げる */
export const checkChangeClass = async (
  target: Target,
  fetcher: typeof fetch,
  list: () => string | undefined,
): Promise<string | undefined> => {
  const call = api(target.repository, target.token, fetcher);
  let reason: string | undefined;
  try {
    reason = await reasonOf(target, fetcher, list);
  } catch (error) {
    await report(call, target.sha, "区分を確かめられなかった");
    throw error;
  }
  await report(call, target.sha, reason);
  return reason;
};

/** 改行を残すと、GitHub の答えの値やファイルの名前で、ログに別の行（Actions のコマンド）を作れる */
const oneLine = (text: string): string => text.replaceAll(/[\r\n]/gu, " ");

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) {
  try {
    const env = (name: string): string => {
      const value = process.env[name];
      if (!value) throw new Error(`${name} が要る`);
      return value;
    };
    const target = {
      repository: env("GITHUB_REPOSITORY"),
      number: Number(env("PR_NUMBER")),
      sha: env("HEAD_SHA"),
      token: env("GH_TOKEN"),
      mode: mergeModeOf(process.env["MERGE_MODE"]),
    };
    const reason = await checkChangeClass(target, fetch, () =>
      listReason(resolve(import.meta.dirname, ".."), env("BASE_REF")),
    );
    console.log(oneLine(reason ?? "承認を待たずにマージできる"));
  } catch (error) {
    console.error(oneLine(String(error)));
    process.exitCode = 1;
  }
}
