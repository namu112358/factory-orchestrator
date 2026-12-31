import * as v from "valibot";

import { intAtLeast, nonEmptyText, record } from "../../flow/core/schema.ts";
import { recordComment, type RecordComment } from "./record-comment.ts";

/**
 * Local CI の記録のコメント（Local CI のプラグインが PR に書く）を読む。1 回が 1 行の JSON で、形の合わない回は丸ごと捨てる
 * （検査の一部だけを残すと、全部流したかの印（complete）が嘘になる）
 */
const MARKER = /^<!-- local-ci-record clone=([0-9a-f-]{36}) -->$/u;

const sha = v.pipe(v.string(), v.regex(/^[0-9a-f]{40}$/u));
/** 検査の id・ジョブ・道具の名前は、宣言の側では字を縛っていないので、長さだけを見る */
const name = nonEmptyText(200);
const few = <S extends v.GenericSchema>(item: S) => v.pipe(v.array(item), v.maxLength(50));

const checkShape = record({
  id: name,
  verdict: v.picklist(["pass", "fail", "void"]),
  reasons: few(v.pipe(v.string(), v.regex(/^[a-z-]{1,40}$/u))),
  ms: intAtLeast(0),
  tools: few(
    record({
      name,
      version: v.nullable(v.pipe(v.string(), v.maxLength(40), v.regex(/^[\d.]+$/u))),
    }),
  ),
  jobs: few(name),
});

const runShape = record({
  head: sha,
  base: v.nullable(sha),
  at: v.pipe(v.string(), v.isoTimestamp(), v.transform(Date.parse), v.finite()),
  complete: v.boolean(),
  checks: v.pipe(v.array(checkShape), v.minLength(1), v.maxLength(200)),
});

const lineShape = v.pipe(v.string(), v.parseJson(), runShape);

type LocalCiRun = v.InferOutput<typeof runShape>;

export type LocalCiComment = Omit<RecordComment, "lines"> & {
  runs: LocalCiRun[];
  /** 形が合わずに捨てた回の数 */
  dropped: number;
};

function runOf(line: string): LocalCiRun | null {
  const result = v.safeParse(lineShape, line);
  return result.success ? result.output : null;
}

/** 記録のコメントでなければ null。書き手を信じてよいかは決めない */
export function localCiComment(event: string, payload: unknown): LocalCiComment | null {
  const comment = recordComment(event, payload, MARKER);
  if (comment === null) return null;
  const { lines, ...rest } = comment;
  const written = lines.filter((line) => line.startsWith("{")).map(runOf);
  const runs = written.filter((run) => run !== null);
  return { ...rest, runs, dropped: written.length - runs.length };
}
