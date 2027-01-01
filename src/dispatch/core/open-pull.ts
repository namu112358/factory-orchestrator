/**
 * AI の PR を、オーケストレーターの GitHub App が作る（AI が作った PR の作者を、持ち主でなく bot にする）。クラウドのセッションは GitHub への呼び出しの
 * 資格を持ち主のものに差し替えるので、Routine が自分で PR を作ると作者が持ち主になり、持ち主が Code Owner として Approve できない。
 * Routine は push して、`/done`（pr-created）の pull_request でブランチ・題・本文を渡す。
 */
import * as v from "valibot";

import { isRepositoryName } from "../../github/core/app-token.ts";
import { id, nested, orNull, present, rows, text } from "../../github/core/schema.ts";
import { matchBranch, type Naming } from "../../repository/core/naming.ts";
import { SessionIdSchema } from "./session-id.ts";

/**
 * PR を作るトークンに頼む権限。App にも同じ権限を入れる（App に無い権限を頼むと作れない）。
 * contents: 非公開のリポジトリでは、読めないとブランチを見つけられず、PR を作れないと見ている（公開なら、権限が無くても読める）
 */
export const OPEN_PULL_PERMISSIONS = { pull_requests: "write", contents: "read" } as const;

/** GitHub の題の上限 256 字・本文の上限 65,536 字 */
const MAX_TITLE = 256;
const MAX_BODY = 65_536;
/** 証拠と解説の、それぞれの長さの上限。GitHub の文書に上限の記載が無いので、PR の Artifacts に置けると試した長さにする */
const MAX_ARTIFACT = 900_000;
/** git の決まりのうち素直なもの（区切りの頭に `.` を置かない・`..` を含まない） */
const HEAD = /^(?!.*\.\.)[A-Za-z0-9_-][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/u;

export const PullRequestInputSchema = v.strictObject({
  head: v.pipe(v.string(), v.maxLength(255), v.regex(HEAD)),
  title: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(MAX_TITLE)),
  body: v.pipe(v.string(), v.maxLength(MAX_BODY)),
  evidence: v.optional(v.string()),
  explainer: v.optional(v.string()),
});

export type PullRequestInput = v.InferOutput<typeof PullRequestInputSchema>;

/** `POST /pull` の本文。base は、積む PR で下の層のブランチを指すときだけ。証拠と解説はセッションが自分で置くので受けない */
const SessionPullSchema = v.strictObject({
  ...v.omit(PullRequestInputSchema, ["evidence", "explainer"]).entries,
  base: v.optional(PullRequestInputSchema.entries.head),
  session_id: SessionIdSchema,
});

export type SessionPull = { pull: PullRequestInput; base?: string; sessionId: string };

export function parseSessionPull(input: unknown): SessionPull | null {
  const parsed = v.safeParse(SessionPullSchema, input);
  if (!parsed.success) return null;
  const { session_id: sessionId, base, ...pull } = parsed.output;
  return { pull, sessionId, ...(base === undefined ? {} : { base }) };
}

export type PrAppEnv = {
  GITHUB_PR_APP_ID?: string;
  GITHUB_PR_APP_PRIVATE_KEY?: string;
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  GITHUB_REPOSITORY?: string;
};

/**
 * PR を作る App の ID。GITHUB_PR_APP_ID は、PR を別の App に作らせるときだけ置く。無ければ読み書きの App
 * （App を 1 つ入れれば、PR までその App で作る）
 */
export const prAppId = (env: PrAppEnv): string =>
  (env.GITHUB_PR_APP_ID?.trim() ?? "") || (env.GITHUB_APP_ID?.trim() ?? "");

/**
 * PR を作る App の秘密鍵。PR を作る App が読み書きの App と同じなら、読み書きの App の鍵を使う（同じ鍵を 2 か所に置かせない）。
 * 別の App だったころの GITHUB_PR_APP_PRIVATE_KEY は、GitHub の環境から消しても Cloudflare に残る（配りは秘密の値を消さない）
 * ので、ID が同じなら読み書きの App の鍵を先にし、GITHUB_PR_APP_ID が無ければ残った鍵には倒さない（ID と合わない鍵で app と答えない）
 */
export const prAppKey = (env: PrAppEnv): string => {
  const shared = env.GITHUB_APP_PRIVATE_KEY ?? "";
  const separate = (env.GITHUB_PR_APP_ID?.trim() ?? "") !== "";
  if (!separate) return shared;
  const own = env.GITHUB_PR_APP_PRIVATE_KEY ?? "";
  return prAppId(env) === (env.GITHUB_APP_ID?.trim() ?? "") ? shared || own : own;
};

/**
 * `/claim` の答えの pr_creator。PR を作る App の ID と秘密鍵がそろい、PR を作る先のリポジトリ（GITHUB_REPOSITORY）が読めれば app
 * （Routine は PR を作らず、`/done` の pull_request で渡す）、ほかは routine（作る手段が無いので、Routine は PR を作らずに止まる。docs/jobs/implement.md）。`/done` で作れない設定で app と答えない
 */
export const prCreator = (env: PrAppEnv): "app" | "routine" =>
  prAppId(env) !== "" && prAppKey(env) !== "" && isRepositoryName(env.GITHUB_REPOSITORY)
    ? "app"
    : "routine";

/** 渡されたブランチが、設定の形でその Issue に戻るか（ほかの Issue のブランチから PR を作らない） */
export const headFitsIssue = (head: string, issue: number, naming: Naming): boolean =>
  matchBranch(head, naming)?.issue === issue;

/**
 * Issue のブランチなら、その Issue の番号（ほかのブランチは null）。
 * `refs/heads/`・`heads/` を付けた名前も GitHub が同じブランチと読むかもしれないので、外して見る
 */
export const issueOfBranch = (head: string, naming: Naming): number | null =>
  matchBranch(head.replace(/^(?:refs\/)?heads\//u, ""), naming)?.issue ?? null;

/** `POST /repos/{owner}/{repo}/pulls` の本文。AI の PR は draft で作る（Ready にするのはオーケストレーター） */
export const openPullBody = (input: PullRequestInput, base: string) => ({
  title: input.title,
  head: input.head,
  base,
  body: input.body,
  draft: true,
});

/**
 * `/done` の pull_request の項目と、PR の Artifacts での名前（`PUT /repos/{owner}/{repo}/pulls/{pull_number}/artifacts/{identifier}`）。
 * evidence: 動かして確かめた証拠。explainer: 人が先に読む図解の解説
 */
export const ARTIFACT_NAMES = { evidence: "evidence", explainer: "解説" } as const;
export type ArtifactKey = keyof typeof ARTIFACT_NAMES;
export const ARTIFACT_KEYS = ["evidence", "explainer"] as const satisfies readonly ArtifactKey[];

/** commit_oid は付けない（付けると、次の push の後に既定の一覧から外れる） */
export const artifactBody = (html: string) => ({ type: "embedded_html", body: html }) as const;
/** 長すぎて置けない項目（無ければ null） */
export const tooLongArtifact = (input: Pick<PullRequestInput, ArtifactKey>): ArtifactKey | null =>
  ARTIFACT_KEYS.find((key) => (input[key]?.length ?? 0) > MAX_ARTIFACT) ?? null;

/** 置き直す前に待つ時間。Routine の `/done` を待たせるので、短く 2 回まで */
const ARTIFACT_WAITS_MS = [1000, 3000];
/** 置けなかったとき、置き直すまでに待つ時間。待っても変わらない断り（4xx）と、使い切ったときは null。tried: もう置き直した回数 */
export const artifactWaitMs = (status: number, tried: number): number | null =>
  status === 0 || status >= 500 ? (ARTIFACT_WAITS_MS[tried] ?? null) : null;

/** 置いた結果。`/done` の答えの evidence と explainer（渡された項目だけ） */
export type PlacedArtifacts = Partial<Record<ArtifactKey, "placed" | "failed">>;

const numbered = nested({ number: id });

/** sha: 頭の commit（答えが読めなければ null） */
export type PullHead = { number: number; sha: string | null };

const pullRow = nested({ number: id, head: nested({ sha: text }) });
const pullHeadOf = (row: v.InferOutput<typeof pullRow> | null): PullHead | null =>
  row === null || row.number === null ? null : { number: row.number, sha: row.head.sha };

/** 作った PR（答えが読めなければ null） */
export const createdPull = (json: unknown): PullHead | null => pullHeadOf(v.parse(pullRow, json));

/** 理由に入れる GitHub の文の上限（ログと `/done` の答えを長くしない） */
const MAX_REFUSAL = 500;

const refusal = nested({
  message: text,
  errors: rows(
    v.union([v.string(), nested({ message: text, resource: text, field: text, code: text })]),
  ),
});

/**
 * GitHub が断った答えの message と errors の文（読めなければ空）。errors の行は、code が custom のときしか message を持たないので、
 * 無ければどの欄が何で断られたかを並べる
 */
export function refusalText(json: unknown): string {
  const { message, errors } = v.parse(refusal, json);
  const lines = errors
    .filter(present)
    .map((e) =>
      typeof e === "string"
        ? e
        : (e.message ?? [e.resource, e.field, e.code].filter(present).join(" ")),
    );
  return [message ?? "", ...lines]
    .map((line) => line.replaceAll(/\s+/gu, " ").trim())
    .filter((line) => line !== "")
    .join(" / ")
    .slice(0, MAX_REFUSAL);
}

/** 積んだ PR をスタックにつないだ結果。`POST /pull` の答えの stack。http_status は GitHub の答え（届かなければ 0） */
export type StackLink =
  | { linked: true; number: number | null }
  | { linked: false; http_status: number; detail: string };

/** スタックで隣り合う 2 つの PR の番号（lower が下の層） */
export type Layers = { lower: number; upper: number };

const stackRows = rows(
  nested({ number: id, open: orNull(v.boolean()), pull_requests: rows(numbered) }),
);

const holds = (
  { pull_requests: pulls }: { pull_requests: ({ number: number | null } | null)[] },
  pr: number,
): boolean => pulls.some((pull) => pull?.number === pr);

/**
 * `GET /stacks?pull_request=<下の PR>` の答えから決める、積んだ PR のつなぎ方。
 * linked: もうつながっている。add: 下の PR のスタックに足す。create: 2 つで新しく作る。
 * 公開プレビューの口なので、絞り込みが効かない答えで関係ないスタックに足さないよう、下の PR が入っているかも見る
 */
export function stackStep(
  json: unknown,
  { lower, upper }: Layers,
): { kind: "linked" | "add"; number: number } | { kind: "create" } {
  const usable = v
    .parse(stackRows, json)
    .filter(present)
    .filter(({ open }) => open !== false);
  for (const row of usable.filter((stack) => holds(stack, lower))) {
    if (row.number === null) continue;
    return { kind: holds(row, upper) ? "linked" : "add", number: row.number };
  }
  return { kind: "create" };
}

/** 作ったスタックの番号（答えが読めなければ null） */
export const createdStackNumber = (json: unknown): number | null => v.parse(numbered, json).number;

/** `GET /pulls?head=&state=open` の答えの PR の全部（同じブランチでも、向き先が違えば 2 つ以上開ける） */
export const openPulls = (json: unknown): PullHead[] =>
  v
    .parse(rows(pullRow), json)
    .map((row) => pullHeadOf(row))
    .filter(present);
