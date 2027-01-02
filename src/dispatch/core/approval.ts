/**
 * PR が持ち主の Approve を待つかの判定に要るものを GraphQL の答えから読み、App が書くチェックの中身を作る（区分の読み方は
 * src/flow/core/change-class.ts）。
 */
import * as v from "valibot";

import {
  type ApprovalAnswer,
  type ApprovalMode,
  approvalOutput,
  approvalReason,
  policyOf,
} from "../../flow/core/change-class.ts";
import { APPROVAL_CHECK_NAME } from "../../flow/core/rules.ts";
import { positiveInt, record } from "../../flow/core/schema.ts";
import { linkedIssues } from "../../github/core/linked.ts";
import { read, text } from "../../github/core/schema.ts";
import type { Naming } from "../../repository/core/naming.ts";
import { issueOfBranch } from "./open-pull.ts";
import type { Compared } from "./protected-paths.ts";

/** これより多く書き換えた本文は、全部の版を確かめられないので、承認を待たせる */
const MAX_EDITS = 100;
/** これより多い Issue に結べば、全部は確かめられないので、方針を当てない */
const MAX_CLOSING = 50;
/** これより多い PR が同じ commit を含めば、全部は確かめられないので、承認を待たせる */
const MAX_PULLS = 50;

const PULL = `number headRefOid headRefName baseRefName body userContentEdits(first: ${MAX_EDITS}) { totalCount nodes { diff } }`;

export const APPROVAL_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      state isCrossRepository ${PULL}
      closingIssuesReferences(first: ${MAX_CLOSING}) { totalCount nodes { number repository { nameWithOwner } } }
      commits(last: 1) { nodes { commit {
        oid associatedPullRequests(first: ${MAX_PULLS}) { totalCount nodes { ${PULL} } }
      } } }
    }
  }
}`;

const pullEntries = {
  number: positiveInt,
  headRefOid: v.string(),
  headRefName: v.string(),
  baseRefName: v.string(),
  body: v.string(),
  userContentEdits: v.nullable(
    record({
      totalCount: v.number(),
      nodes: v.array(v.nullable(record({ diff: v.nullable(v.string()) }))),
    }),
  ),
};
const pullShape = record(pullEntries);
type Pull = v.InferOutput<typeof pullShape>;

const answerShape = record({
  errors: v.optional(v.undefined()),
  data: record({
    repository: record({
      pullRequest: record({
        ...pullEntries,
        state: v.string(),
        isCrossRepository: v.boolean(),
        closingIssuesReferences: v.nullable(
          record({
            totalCount: v.number(),
            nodes: v.array(
              v.nullable(
                record({ number: positiveInt, repository: record({ nameWithOwner: v.string() }) }),
              ),
            ),
          }),
        ),
        commits: record({
          nodes: v.tuple([
            record({
              commit: record({
                oid: v.string(),
                associatedPullRequests: record({
                  totalCount: v.number(),
                  nodes: v.array(pullShape),
                }),
              }),
            }),
          ]),
        }),
      }),
    }),
  }),
});

export type ApprovalPull = v.InferOutput<typeof answerShape>["data"]["repository"]["pullRequest"];

/** 誤りの付いた答え・欠けのある答え・PR と commit の頭がまだ合っていない答えは null */
export const approvalPullOf = (answer: unknown): ApprovalPull | null => {
  const parsed = v.safeParse(answerShape, answer);
  if (!parsed.success) return null;
  const pull = parsed.output.data.repository.pullRequest;
  return pull.commits.nodes[0].commit.oid === pull.headRefOid ? pull : null;
};

/** 列の試しの PR と版の PR は、本文を AI が書かない。fork の PR は自動でマージしない */
const UNJUDGED_HEADS = ["mergify/merge-queue/", "release-please--"];

export const judged = (pull: ApprovalPull): boolean =>
  pull.state === "OPEN" &&
  !pull.isCrossRepository &&
  !UNJUDGED_HEADS.some((head) => pull.headRefName.startsWith(head));

/** 頭の commit が同じほかの PR（閉じたものも）。チェックは commit に付くので、1 つの答えがどれにも効く */
const sharingHead = (pull: ApprovalPull): Pull[] =>
  pull.commits.nodes[0].commit.associatedPullRequests.nodes.filter(
    (other) => other.number !== pull.number && other.headRefOid === pull.headRefOid,
  );

/** AI の回の PR か（Issue のブランチの形で見分ける）。同じ頭の commit の PR のどれか 1 つでもそうなら当てる */
export const byRoutine = (pull: ApprovalPull, naming: Naming): boolean =>
  [pull, ...sharingHead(pull)].some((one) => issueOfBranch(one.headRefName, naming) !== null);

/** 作り直しに関わるかを、オーケストレーターに聞く形 */
export const remakeQuery = (pull: ApprovalPull) => ({
  pr: pull.number,
  branch: pull.headRefName,
  sha: pull.headRefOid,
  sharing: sharingHead(pull).map((other) => other.number),
});

type Rule = { mode: ApprovalMode; base: string };

/** 本文の前の版（読めなかった版は null）。全部を取れていなければ undefined */
const historyOf = ({ userContentEdits: edits }: Pull): (string | null)[] | undefined =>
  // 1 度も書き換えていなければ、nodes は空で totalCount は 0
  edits === null || edits.totalCount !== edits.nodes.length
    ? undefined
    : edits.nodes.map((edit) => edit?.diff ?? null);

const reasonOfOne = (pull: Pull, { mode, base }: Rule): string | undefined => {
  if (pull.baseRefName !== base) return `向き先が ${base} でない`;
  const history = historyOf(pull);
  return history === undefined
    ? "本文の前の版を、全部は読めない"
    : approvalReason(pull.body, history, mode);
};

const HAS_LINK_WORD =
  /(?<![\p{L}\p{N}])(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|refs?)(?![\p{L}\p{N}])/iu;
const REFERENCE = /(?:(?<![\w.-])([\w.-]+\/[\w.-]+))?(?:#|\/issues\/|\/pull\/|\bGH-)(\d+)/giu;

/** 結ぶ言葉のある行と、番号か URL で始まるその続きの行の番号（name は、別のリポジトリかもしれない `owner/name`） */
const mentionsIn = (body: string) =>
  body
    .split(/\n(?![^\p{L}\n]*(?:#\d|GH-|https?:))/iu)
    .filter((line) => HAS_LINK_WORD.test(line))
    .flatMap((line) => [...line.matchAll(REFERENCE)])
    .map(([, name, issue]) => ({ name, issue: Number(issue) }));

/** GitHub が結んだ Issue（画面の横の欄で結んだものは、本文に出ない）。全部を読めていなければ undefined */
const closingOf = ({ closingIssuesReferences: closing }: ApprovalPull) => {
  const found = closing?.nodes.flatMap((node) =>
    node === null ? [] : [{ name: node.repository.nameWithOwner, issue: node.number }],
  );
  return found?.length === closing?.totalCount ? found : undefined;
};

type Place = { repository: string; naming: Naming };

/**
 * PR が結ぶ Issue。本文に結ぶ行が無いか、別のリポジトリのものがあれば空。linkedIssues は読めない形（URL・引用・飾り）を落とすので、
 * mentionsIn の番号も全部足す（数えすぎても、待つだけで済む）。ブランチの名前が指す Issue は、本文に無くても結ばれている
 */
const linkedAnyhow = (pull: ApprovalPull, { repository, naming }: Place): number[] => {
  const { body, headRefName } = pull;
  const linked = linkedIssues(body, repository);
  const closing = closingOf(pull);
  if (closing === undefined) return [];
  const mentions = [...mentionsIn(body), ...closing];
  const elsewhere = mentions.some(
    ({ name }) => name && name.toLowerCase() !== repository.toLowerCase(),
  );
  if (elsewhere || linked.length === 0) return [];
  const own = issueOfBranch(headRefName, naming);
  const written = [...linked, ...mentions.map(({ issue }) => issue)];
  return [...new Set(own === null ? written : [...written, own])];
};

/** 有効なら待たせなくてよい方針（ID は本文が指すもの）と、PR が結ぶ Issue。方針では外せない理由があれば undefined */
export const claimedPolicy = (pull: ApprovalPull, { mode, base }: Rule, place: Place) => {
  const history = historyOf(pull);
  if (pull.baseRefName !== base || history === undefined) return undefined;
  const id = policyOf(pull.body, history, mode);
  const issues = linkedAnyhow(pull, place);
  return id === undefined || issues.length === 0 ? undefined : { id, issues };
};

/** 待たせる理由。待たせなければ undefined。covered は、この PR の区分を有効な方針で外せたか */
export const waitingReason = (
  pull: ApprovalPull,
  rule: Rule,
  covered = false,
): string | undefined => {
  const own = covered ? undefined : reasonOfOne(pull, rule);
  if (own !== undefined) return own;
  const { associatedPullRequests: sharing } = pull.commits.nodes[0].commit;
  if (sharing.totalCount !== sharing.nodes.length) return "同じ commit の PR を、全部は読めない";
  const waiting = sharingHead(pull).find((other) => reasonOfOne(other, rule) !== undefined);
  return waiting && `同じ commit の #${waiting.number} が、承認を待っている`;
};

/** 複雑度の例外の一覧（scripts/complexity-ratchet.ts）。置いていないリポジトリでは見ない */
export const EXCEPTION_LIST = ".oxlint-complexity.json";

/**
 * PR が一覧を変えたか（読み切れなければ、変えたとみなす）。renamed は「今の名前 → 前の名前」。
 * 今の土台でなく枝分かれした所と比べるのは、main が先に減らした分を、PR が増やしたと数えないため
 */
export const listChange = ({ from, files, partial }: Compared) => ({
  from,
  touched: partial || files.some((f) => [f.filename, f.previous_filename].includes(EXCEPTION_LIST)),
  renamed: new Map(
    files.flatMap((f) =>
      f.previous_filename === null ? [] : [[f.filename, f.previous_filename] as const],
    ),
  ),
});

/** 待つときは neutral（失敗ではなく承認の待ちなので、赤くしない） */
export const approvalCheckRun = (sha: string, answer: ApprovalAnswer) => ({
  name: APPROVAL_CHECK_NAME,
  head_sha: sha,
  status: "completed" as const,
  conclusion: answer.reason === undefined ? ("success" as const) : ("neutral" as const),
  output: approvalOutput(answer),
});

const runsShape = record({
  check_runs: v.array(
    record({
      name: text,
      conclusion: text,
      app: record({ id: v.nullable(v.number()) }),
      output: record({ summary: text }),
    }),
  ),
});

/** `GET /check-runs` の答え（App ごとに最新の 1 件）に、この App の同じ答えがあるか。読めなければ、無いとみなして書き直す */
export const alreadyAnswered = (
  json: unknown,
  { appId, ...answer }: ApprovalAnswer & { appId: string | undefined },
): boolean => {
  const { conclusion, output } = approvalCheckRun("", answer);
  const mine = read(runsShape, json)?.check_runs.filter(
    (run) => run.name === APPROVAL_CHECK_NAME && String(run.app.id) === appId,
  );
  return mine?.[0]?.conclusion === conclusion && mine[0].output.summary === output.summary;
};
