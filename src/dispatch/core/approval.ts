/**
 * PR が持ち主の Approve を待つかの判定に要るものを GraphQL の答えから読み、App が書くチェックの中身を作る（区分の読み方は
 * src/flow/core/change-class.ts）。
 */
import * as v from "valibot";

import { approvalReason, type MergeMode } from "../../flow/core/change-class.ts";
import { positiveInt, record } from "../../flow/core/schema.ts";
import { read, text } from "../../github/core/schema.ts";

/** 今の `change-class`（.github/workflows/change-class.yml）と並べて動かし、合うことを確かめてから、マージの条件をこちらに替える */
export const APPROVAL_CHECK_NAME = "merge-approval";

/** これより多く書き換えた本文は、全部の版を確かめられないので、承認を待たせる */
const MAX_EDITS = 100;
/** これより多い PR が同じ commit を含めば、全部は確かめられないので、承認を待たせる */
const MAX_PULLS = 50;

const PULL = `number headRefOid baseRefName body userContentEdits(first: ${MAX_EDITS}) { totalCount nodes { diff } }`;

export const APPROVAL_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      state isCrossRepository headRefName ${PULL}
      commits(last: 1) { nodes { commit {
        oid associatedPullRequests(first: ${MAX_PULLS}) { totalCount nodes { ${PULL} } }
      } } }
    }
  }
}`;

const pullEntries = {
  number: positiveInt,
  headRefOid: v.string(),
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
        headRefName: v.string(),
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

type ApprovalPull = v.InferOutput<typeof answerShape>["data"]["repository"]["pullRequest"];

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

export type Rule = { mode: MergeMode; base: string };

const reasonOfOne = (pull: Pull, { mode, base }: Rule): string | undefined => {
  if (pull.baseRefName !== base) return `向き先が ${base} でない`;
  const edits = pull.userContentEdits;
  // 1 度も書き換えていなければ、nodes は空で totalCount は 0
  return edits === null || edits.totalCount !== edits.nodes.length
    ? "本文の前の版を、全部は読めない"
    : approvalReason(
        pull.body,
        edits.nodes.map((edit) => edit?.diff ?? null),
        mode,
      );
};

/** 待たせる理由。待たせなければ undefined。チェックは commit に付くので、同じ頭の commit の PR は、閉じたものも全部見る */
export const waitingReason = (pull: ApprovalPull, rule: Rule): string | undefined => {
  const own = reasonOfOne(pull, rule);
  if (own !== undefined) return own;
  const { associatedPullRequests: sharing } = pull.commits.nodes[0].commit;
  if (sharing.totalCount !== sharing.nodes.length) return "同じ commit の PR を、全部は読めない";
  const waiting = sharing.nodes.find(
    (other) =>
      other.number !== pull.number &&
      other.headRefOid === pull.headRefOid &&
      reasonOfOne(other, rule) !== undefined,
  );
  return waiting && `同じ commit の #${waiting.number} が、承認を待っている`;
};

/** 複雑度の例外の一覧（scripts/complexity-ratchet.ts）。置いていないリポジトリでは見ない */
export const EXCEPTION_LIST = ".oxlint-complexity.json";

const compareShape = record({
  merge_base_commit: record({ sha: v.string() }),
  files: v.array(record({ filename: v.string(), previous_filename: text })),
});

/** `GET /compare` が返すファイルの上限。ここまで来たら、残りがあるかを答えから見分けられない */
const MAX_COMPARED = 300;

/**
 * `GET /compare/{土台}...{頭}` の答えから、PR が一覧を変えたか（読み切れなければ、変えたとみなす）。renamed は「今の名前 → 前の名前」。
 * 今の土台でなく枝分かれした所と比べるのは、main が先に減らした分を、PR が増やしたと数えないため。読めなければ null
 */
export const listChange = (json: unknown) => {
  const found = read(compareShape, json);
  if (found === null) return null;
  const { files, merge_base_commit: from } = found;
  return {
    from: from.sha,
    touched:
      files.length >= MAX_COMPARED ||
      files.some((f) => [f.filename, f.previous_filename].includes(EXCEPTION_LIST)),
    renamed: new Map(
      files.flatMap((f) =>
        f.previous_filename === null ? [] : [[f.filename, f.previous_filename] as const],
      ),
    ),
  };
};

/** 待つときは neutral（失敗ではなく承認の待ちなので、赤くしない） */
export const approvalCheckRun = (sha: string, reason: string | undefined) => ({
  name: APPROVAL_CHECK_NAME,
  head_sha: sha,
  status: "completed" as const,
  conclusion: reason === undefined ? ("success" as const) : ("neutral" as const),
  output: {
    title: reason === undefined ? "承認を待たずにマージできる" : "持ち主の Approve を待つ",
    summary:
      reason ??
      "人を待たせる区分ではない（番人のパス（CODEOWNERS）に触っていれば、別の規則で Approve を待つ）",
  },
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
  { appId, reason }: { appId: string | undefined; reason: string | undefined },
): boolean => {
  const { conclusion, output } = approvalCheckRun("", reason);
  const mine = read(runsShape, json)?.check_runs.filter(
    (run) => run.name === APPROVAL_CHECK_NAME && String(run.app.id) === appId,
  );
  return mine?.[0]?.conclusion === conclusion && mine[0].output.summary === output.summary;
};
