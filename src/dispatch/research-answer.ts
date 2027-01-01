/** 調査の回の終わり（`/done` の researched）を受ける前に、その回の答えのコメントが Issue にあるかを確かめる */
import { allPages } from "../github/pull-verdict.ts";
import { directorOf } from "../repository/scope.ts";
import { answerAuthors } from "./core/research-answer.ts";
import type { Deps } from "./deps.ts";
import { githubAsk } from "./github-ask.ts";

const COMMENTS = "GET /repos/{owner}/{repo}/issues/{issue_number}/comments";

/** answer-missing: 答えが無い・answer-unreadable: 確かめられなかった（無いとは言えないので、分ける） */
type AnswerProblem = "answer-missing" | "answer-unreadable";

async function problemOf(
  env: Env,
  deps: Deps,
  { issue, run }: { issue: number; run: number },
): Promise<AnswerProblem | null> {
  const ask = await githubAsk(env, deps, 1);
  const comments = await allPages(
    async (page) => (await ask(COMMENTS, { issue_number: issue, ...page })) as unknown[],
  );
  let problem: AnswerProblem = "answer-missing";
  for (const login of answerAuthors(comments, run)) {
    const { writer } = await directorOf(env).isWriter(login);
    if (writer === true) return null;
    if (writer === null) problem = "answer-unreadable";
  }
  return problem;
}

/** 書き込みの権限がある人のアカウントで書かれた、その回の答えが Issue にあれば null */
export async function answerProblem(
  env: Env,
  deps: Deps,
  at: { issue: number; run: number },
): Promise<AnswerProblem | null> {
  try {
    return await problemOf(env, deps, at);
  } catch (error) {
    console.error("調査の答えのコメントを読めませんでした", at.issue, error);
    return "answer-unreadable";
  }
}
