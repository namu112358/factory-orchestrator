import * as v from "valibot";

import { intAtLeast, positiveInt, record } from "../../flow/core/schema.ts";
import { approvedPlan } from "../../flow/core/split.ts";

/**
 * GitHub の答え・Webhook の本文の欄のスキーマ。欄ごとに、無い・形が合わないなら null にする（1 つの欄の誤りで、ほかの欄の値を
 * 捨てない）。知らない欄があっても落とさない
 */
export const orNull = <S extends v.GenericSchema>(schema: S) =>
  v.optional(v.fallback(v.nullable(schema), null), null);

export const text = orNull(v.string());

/** 1 以上の安全な整数 */
export const id = orNull(positiveInt);

/** 0 以上の安全な整数 */
const count = orNull(intAtLeast(0));

const flag = orNull(v.boolean());

/** ISO の時刻の文字列を UNIX 時刻のミリ秒にする */
export const time = v.pipe(v.string(), v.transform(Date.parse), v.finite());

export const isoTime = orNull(time);

/**
 * 無い・形が合わないなら、どの欄も無い object（欄はそれぞれ null）にする。shape の欄は、どれも無くても読めるものにする
 * （v.parse(shape, {}) が通る）
 */
const orEmpty = <S extends v.GenericSchema>(shape: S) => {
  const empty = v.parse(shape, {});
  return v.optional(v.fallback(shape, empty), empty);
};

/** object でない（配列を含む）なら、どの欄も null の object */
export const nested = <const E extends v.ObjectEntries>(entries: E) => orEmpty(record(entries));

/** 配列でなければ空。行ごとに読み、形の合わない行は null にする（呼び手が捨てる） */
export const rows = <S extends v.GenericSchema>(item: S) =>
  v.optional(v.fallback(v.array(v.fallback(v.nullable(item), null)), []), []);

/** 形が合わなければ null */
export function read<S extends v.GenericSchema>(
  schema: S,
  value: unknown,
): v.InferOutput<S> | null {
  const result = v.safeParse(schema, value);
  return result.success ? result.output : null;
}

export const present = <T>(row: T | null): row is T => row !== null;

/** ラベルの `{ name }` */
const named = nested({ name: text });

/** PR の頭・土台の側の、ブランチとリポジトリ */
const side = nested({
  ref: text,
  sha: text,
  repo: nested({ full_name: text, id }),
});

/** PR（Webhook の pull_request・REST の pulls・check_run の pull_requests の行）のうち、コードが読む欄 */
export const pullShape = record({
  number: id,
  node_id: text,
  title: text,
  head: side,
  base: side,
  /** 欄が無い（undefined）ことと、形が合わない（null）ことを分けて読む所があるので、無いときは undefined のまま */
  state: v.optional(v.fallback(v.nullable(v.string()), null)),
  draft: flag,
  merged: flag,
  user: nested({ login: text }),
  created_at: isoTime,
  updated_at: isoTime,
  closed_at: isoTime,
  merged_at: isoTime,
  merge_commit_sha: text,
  labels: rows(nested({ name: text })),
  additions: count,
  deletions: count,
  changed_files: count,
});

export type Pull = v.InferOutput<typeof pullShape>;

/** check_run（Webhook・REST の check-runs の行）のうち、コードが読む欄 */
export const checkRunShape = record({
  id,
  name: text,
  status: text,
  conclusion: text,
  head_sha: text,
  started_at: isoTime,
  completed_at: isoTime,
  app: nested({ id, slug: text }),
  check_suite: nested({ head_branch: text }),
  output: nested({ title: text }),
  pull_requests: rows(pullShape),
  details_url: text,
  html_url: text,
});

export type CheckRun = v.InferOutput<typeof checkRunShape>;

export const userShape = nested({ login: text, type: text });

/** レビュー（Webhook の review・REST の reviews の行）のうち、コードが読む欄 */
export const reviewShape = record({
  id,
  state: text,
  commit_id: text,
  author_association: text,
  submitted_at: isoTime,
  user: userShape,
  body: text,
});

export type Review = v.InferOutput<typeof reviewShape>;

/**
 * オーケストレーターが書くコメントの印（`docs/jobs/questions.md`・`src/flow/core/interactive-note.ts`・`leftovers.ts` が付ける隠しコメント）。
 * PoC では持ち主と Routine が同じアカウントなので、書き手でなく印で自動コメントを見分ける。push-check-findings と
 * local-ci-record は、フック（`.claude/hooks/push-report.mjs` と、Local CI のプラグイン）が人の資格で PR に書く記録（回の終わりに
 * 書くので、問いより後になる）
 */
const MARK = /<!--\s*(?:routines-metrics:|(?:push-check-findings|local-ci-record)\b)/u;

/**
 * issue_comment のコメント。本文は、自動コメントの印があるか・分割の案を認めるものか（marked）の真偽にして読み、文そのものは持たない（本文が読めなければ null）
 */
const commentShape = orEmpty(
  v.pipe(
    record({
      id,
      created_at: isoTime,
      user: userShape,
      author_association: text,
      body: orNull(
        v.pipe(
          v.string(),
          // 分割の案を認めるコメントも、問いへの答えと数えない（数えると、認めた Issue の整えがもう一度始まる）
          v.transform((body) => MARK.test(body) || approvedPlan(body) !== null),
        ),
      ),
    }),
    v.transform(({ body, ...comment }) => ({ ...comment, marked: body })),
  ),
);

/** Webhook の本文のうち、コードが読む欄（出来事の種類ごとに、ある欄だけが埋まる） */
export const eventShape = record({
  action: text,
  ref: text,
  deleted: flag,
  issue: nested({
    number: id,
    labels: rows(named),
    /** issue_comment の Issue が PR なら、この欄が object */
    pull_request: orNull(record({})),
    closed_at: isoTime,
    updated_at: isoTime,
    user: nested({ login: text }),
    assignees: rows(nested({ login: text })),
  }),
  comment: commentShape,
  pull_request: orEmpty(pullShape),
  label: named,
  /** edited の出来事で、替わった欄だけがある。前の値は読まない */
  changes: nested({ body: orNull(record({})) }),
  /** check_run が無いときだけ check_suite を読む所があるので、無いことを null で分ける */
  check_run: orNull(checkRunShape),
  check_suite: nested({
    conclusion: text,
    head_branch: text,
    head_sha: text,
    app: nested({ id, slug: text }),
    pull_requests: rows(pullShape),
  }),
  review: orEmpty(reviewShape),
  /** status の出来事だけが、一番上に持つ欄 */
  sha: text,
  state: text,
  context: text,
  /** その commit を含むブランチ（10 本まで）。commit は、ブランチの頭 */
  branches: rows(nested({ name: text, commit: nested({ sha: text }) })),
  sender: nested({ login: text }),
  repository: nested({ default_branch: text }),
});

export type GithubEvent = v.InferOutput<typeof eventShape>;

const emptyEvent = v.parse(eventShape, {});

/** 本文が object でなければ、どの欄も無いものとして読む */
export const readEvent = (payload: unknown): GithubEvent => read(eventShape, payload) ?? emptyEvent;

/** 一覧の答えの 1 ページ。配列でなければ空（行の形は、読む関数が行ごとに確かめる） */
export function pageRows(json: unknown): unknown[] {
  return read(v.array(v.unknown()), json) ?? [];
}
