import { closingIssues } from "../github/core/linked.ts";
import { patchIn } from "./core/later-changes.ts";
import {
  type ChangedFile,
  changedFilesOf,
  CODEOWNERS_PATHS,
  MAX_FILES,
  type RequestedIssue,
  requestedIssueOf,
  type TargetPull,
} from "./core/pull-risk.ts";
import type { Deps } from "./deps.ts";
import { type GithubAsk, githubAsk } from "./github-ask.ts";

/** 判定の材料を GitHub から読む口。読めなければ Unanswered を投げる */
export type RiskReader = {
  pull: (pr: number) => Promise<unknown>;
  /** 無いか、文字のファイルでなければ null */
  file: (path: string, ref: string) => Promise<string | null>;
  /** その commit の、そのファイルの差分。変えていなければ null */
  patch: (path: string, sha: string) => Promise<string | null>;
  /** 大きすぎて返らなければ null */
  diff: (pr: number) => Promise<string | null>;
  files: (pr: number) => Promise<ChangedFile[]>;
  issues: (body: string) => Promise<RequestedIssue[]>;
};

const PAGE = 100;
/** 題と本文を丸ごと渡すので、多くは読まない */
export const MAX_ISSUES = 5;
const NOT_FOUND = [404];
/** 番号の書き間違いと、消された Issue */
const NO_ISSUE = [404, 410];
/** 差分が大きすぎるときの答え */
const NOT_ACCEPTABLE = [406];

async function fileAt(ask: GithubAsk, path: string, ref: string): Promise<string | null> {
  const params = { path, ref, mediaType: { format: "raw" } };
  const body = await ask("GET /repos/{owner}/{repo}/contents/{path}", params, NOT_FOUND);
  // ディレクトリの答えは一覧の JSON で、非公開のリポジトリでは、中身を取る URL に一時の鍵が入る。Claude に渡さない
  return typeof body === "string" ? body : null;
}

/** 大きすぎて返らなければ null */
export async function diffOf(ask: GithubAsk, pr: number): Promise<string | null> {
  const params = { pull_number: pr, mediaType: { format: "diff" } };
  const body = await ask("GET /repos/{owner}/{repo}/pulls/{pull_number}", params, NOT_ACCEPTABLE);
  return typeof body === "string" ? body : null;
}

async function filesOf(ask: GithubAsk, pr: number): Promise<ChangedFile[]> {
  const files: ChangedFile[] = [];
  for (let page = 1; page * PAGE <= MAX_FILES; page++) {
    const params = { pull_number: pr, per_page: PAGE, page };
    const found = changedFilesOf(
      await ask("GET /repos/{owner}/{repo}/pulls/{pull_number}/files", params),
    );
    files.push(...found);
    if (found.length < PAGE) break;
  }
  return files;
}

/** 無い番号と、PR の番号は除く。多すぎる分は読まない */
export async function issuesOf(
  ask: GithubAsk,
  numbers: readonly number[],
): Promise<RequestedIssue[]> {
  const found = await Promise.all(
    numbers
      .slice(0, MAX_ISSUES)
      .map((issue_number) =>
        ask("GET /repos/{owner}/{repo}/issues/{issue_number}", { issue_number }, NO_ISSUE),
      ),
  );
  return found.flatMap((json) => (json === null ? null : requestedIssueOf(json)) ?? []);
}

export async function riskReader(env: Env, d: Deps, attempts: number): Promise<RiskReader> {
  const ask = await githubAsk(env, d, attempts);
  return {
    pull: (pr) => ask("GET /repos/{owner}/{repo}/pulls/{pull_number}", { pull_number: pr }),
    file: (path, ref) => fileAt(ask, path, ref),
    patch: async (path, sha) =>
      patchIn(await ask("GET /repos/{owner}/{repo}/commits/{ref}", { ref: sha }), path),
    diff: (pr) => diffOf(ask, pr),
    files: (pr) => filesOf(ask, pr),
    issues: (body) => issuesOf(ask, closingIssues(body, env.GITHUB_REPOSITORY)),
  };
}

/**
 * 判定の決まりは、PR で書き換えられないよう、向き先のブランチから読む。PR の base.sha は、PR を作ったときの
 * commit のまま進まないことがあるので、ブランチの名前で読む
 */
export const ruleFile = (reader: RiskReader, pull: TargetPull, path: string) =>
  reader.file(path, pull.baseRef);

export async function codeownersAt(reader: RiskReader, pull: TargetPull): Promise<string> {
  for (const path of CODEOWNERS_PATHS) {
    const found = await ruleFile(reader, pull, path);
    if (found !== null) return found;
  }
  return "";
}
