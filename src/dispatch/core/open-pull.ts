/**
 * 係の PR を、指揮の GitHub App が作る（係の PR の作者を、持ち主でなく bot にする）。クラウドのセッションは GitHub への呼び出しの
 * 資格を持ち主のものに差し替えるので、係が自分で作ると作者が持ち主になり、持ち主が Code Owner として Approve できない。
 * 係は push して、`/done`（pr-created）の pull_request でブランチ・題・本文を渡す。
 */
import * as v from "valibot";

import { isRepositoryName } from "../../github/core/app-token.ts";
import { id, nested, rows } from "../../github/core/schema.ts";
import { matchBranch, type Naming } from "../../repository/core/naming.ts";

/** PR を作るトークンに頼む権限。App にも Pull requests の Read and write を入れる（App に無い権限を頼むと作れない） */
export const OPEN_PULL_PERMISSIONS = { pull_requests: "write" } as const;

/** GitHub の題の上限 256 字・本文の上限 65,536 字 */
const MAX_TITLE = 256;
const MAX_BODY = 65_536;
/** git の決まりのうち素直なもの（区切りの頭に `.` を置かない・`..` を含まない） */
const HEAD = /^(?!.*\.\.)[A-Za-z0-9_-][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/u;

export const PullRequestInputSchema = v.strictObject({
  head: v.pipe(v.string(), v.maxLength(255), v.regex(HEAD)),
  title: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(MAX_TITLE)),
  body: v.pipe(v.string(), v.maxLength(MAX_BODY)),
});

export type PullRequestInput = v.InferOutput<typeof PullRequestInputSchema>;

export type PrAppEnv = {
  GITHUB_PR_APP_ID?: string;
  GITHUB_PR_APP_PRIVATE_KEY?: string;
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  GITHUB_REPOSITORY?: string;
};

/**
 * PR を作る App の秘密鍵。App を 1 つにまとめたとき（GITHUB_PR_APP_ID が GITHUB_APP_ID と同じ）は、読み書きの App の鍵を
 * 使う（同じ鍵を 2 か所に置かせない）。別の App だったころの GITHUB_PR_APP_PRIVATE_KEY は、GitHub の環境から消しても
 * Cloudflare に残る（配りは秘密の値を消さない）ので、ID が同じなら読み書きの App の鍵を先にする。
 * GITHUB_PR_APP_ID を置かなければ、読み書きの App があっても PR は作らない
 * （PR の作者が bot に替わると、ROUTINE_PR_AUTHOR と merge-queue.yml の付け替えが要るので、黙って替えない）
 */
export const prAppKey = (env: PrAppEnv): string => {
  const own = env.GITHUB_PR_APP_PRIVATE_KEY ?? "";
  const appId = env.GITHUB_PR_APP_ID?.trim() ?? "";
  const shared =
    appId !== "" && appId === (env.GITHUB_APP_ID?.trim() ?? "")
      ? (env.GITHUB_APP_PRIVATE_KEY ?? "")
      : "";
  return shared || own;
};

/**
 * `/claim` の答えの pr_creator。PR を作る App の ID と秘密鍵がそろい、PR を作る先のリポジトリ（GITHUB_REPOSITORY）が読めれば app
 * （係は PR を作らず、`/done` の pull_request で渡す）、ほかは routine（係が PR を作る）。`/done` で作れない設定で app と答えない
 */
export const prCreator = (env: PrAppEnv): "app" | "routine" =>
  (env.GITHUB_PR_APP_ID?.trim() ?? "") !== "" &&
  prAppKey(env) !== "" &&
  isRepositoryName(env.GITHUB_REPOSITORY)
    ? "app"
    : "routine";

/** 渡されたブランチが、設定の形でその Issue に戻るか（ほかの Issue のブランチから PR を作らない） */
export const headFitsIssue = (head: string, issue: number, naming: Naming): boolean =>
  matchBranch(head, naming)?.issue === issue;

/** `POST /repos/{owner}/{repo}/pulls` の本文。係の PR は draft で作る（Ready にするのは指揮） */
export const openPullBody = (input: PullRequestInput, base: string) => ({
  title: input.title,
  head: input.head,
  base,
  body: input.body,
  draft: true,
});

const numbered = nested({ number: id });

/** 作った PR の番号（答えが読めなければ null） */
export const createdPullNumber = (json: unknown): number | null => v.parse(numbered, json).number;

/** `GET /pulls?head=&state=open` の答えの PR の番号（同じブランチの PR がもう開いていたとき。無ければ null） */
export const openPullNumber = (json: unknown): number | null =>
  v.parse(rows(numbered), json)[0]?.number ?? null;
