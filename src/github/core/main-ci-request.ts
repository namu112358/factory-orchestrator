import * as v from "valibot";

import { nonEmptyText, positiveInt, record } from "../../flow/core/schema.ts";
import { id, present, read, rows, text } from "./schema.ts";

/**
 * 土台のブランチの CI が落ちたときにオーケストレーターが作る Issue の印と、GitHub への写しのキューに積む頼み。突き合わせ（reconcile）が積み、
 * 写しの受け手（dispatch）が書く。両方が読むので、共有の部品に置く
 */

/** 人だけが付ける priority:p0 は使わない */
export const MAIN_CI_LABEL = "priority:p1";

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

const MARKER = /^<!-- routines-metrics:main-ci sha=([0-9a-f]{40}|[0-9a-f]{64}) -->$/u;

/** 本文の 1 行め */
export const mainCiMarker = (sha: string): string => `<!-- routines-metrics:main-ci sha=${sha} -->`;

const FENCE = /^(?:`{3}|~{3})/u;

/**
 * 印の行。オーケストレーターは 1 行めに書くが、リファインメントは元の本文を末尾の「元の本文」へ移す（docs/jobs/refine.md）ので、
 * どの行でも読む。コードの囲みの中は、人が印を写しただけと見て読まない
 */
function markedLine(body: string | null, marker: RegExp): RegExpExecArray | null {
  let fenced = false;
  for (const line of body?.split("\n") ?? []) {
    const trimmed = line.trim();
    if (FENCE.test(trimmed)) fenced = !fenced;
    const found = fenced ? null : marker.exec(trimmed);
    if (found !== null) return found;
  }
  return null;
}

export const markedSha = (body: string | null): string | null =>
  markedLine(body, MARKER)?.[1] ?? null;

const issueRowShape = record({
  number: id,
  body: text,
  labels: rows(record({ name: text })),
  pull_request: v.optional(v.unknown()),
});

/**
 * `GET /repos/{owner}/{repo}/issues` の答えのうち、自動で作った Issue の番号。印だけでは数えない（誰でも本文に印を書いてオーケストレーターに
 * 閉じさせたり、作らせなくしたりできるため）。ラベルは書き込みの権限がある人とオーケストレーターしか付けられないので、ラベルも要る
 */
export function markedIssues(
  json: unknown,
  marker: RegExp,
  ourLabel: (name: string | null) => boolean,
): number[] {
  const list = read(v.array(v.unknown()), json) ?? [];
  return list.flatMap((row) => {
    const r = read(issueRowShape, row);
    const ours =
      r !== null &&
      r.pull_request === undefined &&
      markedLine(r.body, marker) !== null &&
      r.labels.filter(present).some((l) => ourLabel(l.name));
    return ours && r.number !== null ? [r.number] : [];
  });
}

export const mainCiIssues = (json: unknown): number[] =>
  markedIssues(json, MARKER, (name) => name === MAIN_CI_LABEL);

const MainCiRequestSchema = v.union([
  record({
    kind: v.literal("main-ci-issue"),
    action: v.literal("create"),
    sha: v.pipe(v.string(), v.regex(SHA)),
    title: nonEmptyText(256),
    body: nonEmptyText(65_536),
  }),
  record({
    kind: v.literal("main-ci-issue"),
    action: v.literal("close"),
    issue: positiveInt,
  }),
]);

/** create の body の 1 行めは印。close は自動で作った Issue（mainCiIssues で読んだもの）だけ */
export type MainCiRequest = v.InferOutput<typeof MainCiRequestSchema>;

export function isMainCiRequest(x: unknown): x is MainCiRequest {
  return v.is(MainCiRequestSchema, x);
}
