/**
 * PR の区分（docs/jobs/classify.md）を読み、人の承認を待たずにマージしてよければ、チェック `change-class` を success にする。
 * 待つなら neutral にする（赤くしない）。Mergify（.mergify.yml）は、success でなければ持ち主の Approve を待つ。
 *
 *   GH_TOKEN=… GITHUB_REPOSITORY=<owner>/<repo> PR_NUMBER=… node --experimental-strip-types scripts/check-change-class.ts
 *
 * 本文は出来事の中身でなく今のものを読む（続けて書き換えられたとき、後から終わった古い実行が、古い本文で決めないように）。
 */
import { resolve } from "node:path";

import { approvalReason } from "../src/flow/core/change-class.ts";
import { CLASS_CHECK_NAME } from "../src/flow/core/rules.ts";
import { type Api, api } from "./release-review.ts";

/** これより多く書き換えた本文は、全部の版を確かめられないので、承認を待たせる */
const MAX_EDITS = 100;

const QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      body
      userContentEdits(first: ${MAX_EDITS}) { totalCount nodes { diff } }
    }
  }
}`;

type Answer = {
  data?: {
    repository?: {
      pullRequest?: {
        body: string;
        userContentEdits: { totalCount: number; nodes: ({ diff: string | null } | null)[] } | null;
      } | null;
    } | null;
  };
  errors?: unknown;
};

type Target = { repository: string; number: number; sha: string; token: string };

const reasonOf = async (target: Target, fetcher: typeof fetch): Promise<string | undefined> => {
  const [owner, name] = target.repository.split("/");
  const response = await fetcher("https://api.github.com/graphql", {
    method: "POST",
    headers: { Authorization: `Bearer ${target.token}` },
    body: JSON.stringify({ query: QUERY, variables: { owner, name, number: target.number } }),
  });
  if (!response.ok) throw new Error(`GraphQL: HTTP ${response.status}`);
  const answer = (await response.json()) as Answer;
  const pull = answer.data?.repository?.pullRequest;
  if (answer.errors !== undefined || !pull) throw new Error("GraphQL の答えを読めない");
  // 1 度も書き換えていなければ、nodes は空で totalCount は 0
  const edits = pull.userContentEdits;
  if (edits === null || edits.totalCount !== edits.nodes.length) {
    return "本文の前の版を、全部は読めない";
  }
  return approvalReason(
    pull.body,
    edits.nodes.map((edit) => edit?.diff ?? null),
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
          title: reason === undefined ? "承認を待たずにマージできる" : "持ち主の Approve を待つ",
          summary:
            reason ??
            "区分は「守りを弱める」ではない（守りのファイルに触っていれば、別の規則で Approve を待つ）",
        },
      },
    },
  );

/** 読めなかったときも、前の実行の success を残さないように neutral を書いてから投げる */
export const checkChangeClass = async (
  target: Target,
  fetcher: typeof fetch,
): Promise<string | undefined> => {
  const call = api(target.repository, target.token, fetcher);
  let reason: string | undefined;
  try {
    reason = await reasonOf(target, fetcher);
  } catch (error) {
    await report(call, target.sha, "区分を確かめられなかった");
    throw error;
  }
  await report(call, target.sha, reason);
  return reason;
};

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
    };
    const reason = await checkChangeClass(target, fetch);
    console.log(reason ?? "承認を待たずにマージできる");
  } catch (error) {
    // 改行を残すと、GitHub の答えの値で、ログに別の行（Actions のコマンド）を作れる
    console.error(String(error).replaceAll(/[\r\n]/gu, " "));
    process.exitCode = 1;
  }
}
