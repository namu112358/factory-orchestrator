import { closingIssues } from "../github/core/linked.ts";
import { Unanswered } from "./app-github.ts";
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
import { githubCall } from "./github-call.ts";
import { readerOf } from "./label-ask.ts";

/** 判定の材料を GitHub から読む口。読めなければ Unanswered を投げる */
export type RiskReader = {
  pull: (pr: number) => Promise<unknown>;
  /** 無いか、文字でなければ null */
  file: (path: string, ref: string) => Promise<string | null>;
  /** 大きすぎて返らなければ null */
  diff: (pr: number) => Promise<string | null>;
  files: (pr: number) => Promise<ChangedFile[]>;
  issues: (body: string) => Promise<RequestedIssue[]>;
};

const PAGE = 100;
/** 題と本文を丸ごと渡すので、多くは読まない */
const MAX_ISSUES = 5;
const NOT_FOUND = [404];
/** 番号の書き間違いと、消された Issue */
const NO_ISSUE = [404, 410];
/** 差分が大きすぎるときの答え */
const NOT_ACCEPTABLE = [406];

/** missing の番号の答えは null にする */
type Ask = (route: string, params: object, missing?: readonly number[]) => Promise<unknown>;

async function fileAt(ask: Ask, path: string, ref: string): Promise<string | null> {
  const params = { path, ref, mediaType: { format: "raw" } };
  const body = await ask("GET /repos/{owner}/{repo}/contents/{path}", params, NOT_FOUND);
  if (body === null || body instanceof ArrayBuffer) return null;
  // Octokit は、JSON の形で返ったものを読み解いてしまう。ディレクトリなら、中の一覧になる
  return typeof body === "string" ? body : JSON.stringify(body);
}

async function diffOf(ask: Ask, pr: number): Promise<string | null> {
  const params = { pull_number: pr, mediaType: { format: "diff" } };
  const body = await ask("GET /repos/{owner}/{repo}/pulls/{pull_number}", params, NOT_ACCEPTABLE);
  return typeof body === "string" ? body : null;
}

async function filesOf(ask: Ask, pr: number): Promise<ChangedFile[]> {
  const files: ChangedFile[] = [];
  for (let page = 1; files.length < MAX_FILES; page++) {
    const params = { pull_number: pr, per_page: PAGE, page };
    const found = changedFilesOf(
      await ask("GET /repos/{owner}/{repo}/pulls/{pull_number}/files", params),
    );
    files.push(...found);
    if (found.length < PAGE) break;
  }
  return files;
}

async function issuesOf(ask: Ask, numbers: readonly number[]): Promise<RequestedIssue[]> {
  const found = await Promise.all(
    numbers.map((issue_number) =>
      ask("GET /repos/{owner}/{repo}/issues/{issue_number}", { issue_number }, NO_ISSUE),
    ),
  );
  return found.flatMap((json) => (json === null ? null : requestedIssueOf(json)) ?? []);
}

export async function riskReader(env: Env, d: Deps, attempts: number): Promise<RiskReader> {
  const { client, repo } = await readerOf(env, d);
  const ask: Ask = async (route, params, missing = []) => {
    const call = () => client.request(route, { ...repo, ...params });
    const { verdict, body, status } = await githubCall(d, call, attempts);
    if (missing.includes(status)) return null;
    if (verdict.kind !== "ok") throw new Unanswered(verdict);
    return body;
  };
  return {
    pull: (pr) => ask("GET /repos/{owner}/{repo}/pulls/{pull_number}", { pull_number: pr }),
    file: (path, ref) => fileAt(ask, path, ref),
    diff: (pr) => diffOf(ask, pr),
    files: (pr) => filesOf(ask, pr),
    issues: (body) =>
      issuesOf(ask, closingIssues(body, env.GITHUB_REPOSITORY).slice(0, MAX_ISSUES)),
  };
}

/** 判定の決まりは、PR で書き換えられないよう、向き先のブランチから読む */
export async function codeownersAt(reader: RiskReader, pull: TargetPull): Promise<string> {
  for (const path of CODEOWNERS_PATHS) {
    const found = await reader.file(path, pull.baseSha);
    if (found !== null) return found;
  }
  return "";
}
