import * as v from "valibot";

import { login } from "../../flow/core/person.ts";
import { positiveInt, record } from "../../flow/core/schema.ts";
import { DEFAULT_NAMING, matchBranch, type Naming } from "../../repository/core/naming.ts";
import { ownPull } from "./github.ts";
import { MARK, nested, present, pullShape, read, rows, text } from "./schema.ts";

/**
 * Claude のセッションが人の名義で開いた PR を、App の名義で作り直す頼み。受け口（ingest）が積み、写しの受け手（dispatch）が PR を引き直して
 * 作り直す。開いたときだけ積む（人が元の PR を開き直したら、人の名義のまま進める意思なので触らない）
 */
const PullRetakeRequestSchema = record({ kind: v.literal("pull-retake"), pr: positiveInt });

export type PullRetakeRequest = v.InferOutput<typeof PullRetakeRequestSchema>;

export const isPullRetakeRequest = (x: unknown): x is PullRetakeRequest =>
  v.is(PullRetakeRequestSchema, x);

/** 遅れて届いた頼みで、進み始めた PR を閉じない。検査を通って自分で列に入るより短く、受け直し 1 回は待てる長さ */
const FRESH_MS = 2 * 60_000;

/** Claude Code が PR の本文の終わりに足す署名の行。文の途中で触れただけのものは数えない */
const SIGNATURE = /^(?:🤖 |_)?Generated (?:by|with) \[Claude Code\]\(/mu;

/** 作り直してよい PR の形。人が作った・署名のある・マージしていないもの */
const retakeShape = record({
  number: positiveInt,
  state: v.string(),
  title: v.string(),
  body: v.pipe(v.string(), v.regex(SIGNATURE)),
  user: record({
    login: v.pipe(
      v.string(),
      v.check((name) => login(name) !== null),
    ),
  }),
  head: record({ ref: v.string() }),
  base: record({ ref: v.string() }),
  merged_at: v.optional(v.null()),
});

export type Retake = {
  pr: number;
  open: boolean;
  author: string;
  pull: { head: string; title: string; body: string };
  base: string;
};

/**
 * Webhook の pull_request か `GET /pulls/{n}` の答えが、作り直す PR なら、作り直す材料。ほかは null。
 * Issue のブランチの PR は、その Issue の回が受け持つので触らない
 */
export function retakeOf(json: unknown, naming: Naming = DEFAULT_NAMING): Retake | null {
  const pull = read(retakeShape, json);
  if (pull === null || !ownPull(read(pullShape, json))) return null;
  const { number: pr, title, body, head, base, user } = pull;
  if (matchBranch(head.ref, naming) !== null) return null;
  const open = pull.state === "open";
  return { pr, open, author: user.login, pull: { head: head.ref, title, body }, base: base.ref };
}

const eventShape = record({ action: text, pull_request: v.unknown() });

export function pullRetakeRequestOf(
  event: string,
  payload: unknown,
  naming?: Naming,
): PullRetakeRequest | null {
  const p = event === "pull_request" ? read(eventShape, payload) : null;
  if (p?.action !== "opened") return null;
  const found = retakeOf(p.pull_request, naming);
  return found?.open === true ? { kind: "pull-retake", pr: found.pr } : null;
}

export const isFresh = (json: unknown, now: number): boolean => {
  const created = read(pullShape, json)?.created_at ?? null;
  return created !== null && now - created < FRESH_MS;
};

const commentRows = rows(record({ user: nested({ login: text }), body: text }));

/**
 * 人が書いたコメントがあるか（列に入れるコメントも、これで見る）。フックが人の資格で書く記録は、印で除く。
 * 読むのは `GET /issues/{n}/comments` の答え
 */
export const hasHumanComment = (json: unknown): boolean =>
  (read(commentRows, json) ?? [])
    .filter(present)
    .some((c) => login(c.user.login) !== null && !MARK.test(c.body ?? ""));

const closedShape = record({ closed_by: nested({ login: text }) });

/** 閉じた後、作る前に止まった受け直しか。人が閉じた PR は作り直さない */
export const closedByBot = (issue: unknown): boolean =>
  read(closedShape, issue)?.closed_by.login?.endsWith("[bot]") === true;

export const retakenComment = (to: number): string =>
  [
    "<!-- routines-metrics:retaken -->",
    `この PR は人の名義で作られたので閉じ、同じブランチから、オーケストレーターの bot の名義で #${to} を作りました（draft）。続きは #${to} で進めます。`,
    "",
    `- この PR に付けた証拠（Artifacts）・レビューの依頼・見張り・Stack のつながりは引き継がれません。#${to} に付け直してください。`,
    "- 人の名義のまま進めるなら、新しいほうを閉じて、この PR を開き直してください（もう一度は作り直しません）。",
  ].join("\n");
