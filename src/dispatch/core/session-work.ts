import * as v from "valibot";

import { SessionIdSchema } from "./session-id.ts";

/** 人と進めるセッションの作業の種類。名前は管理画面、意味は scripts/session-work.ts の使い方に出す */
export const WORK_KINDS = {
  survey: { name: "調査", meaning: "調べて答える・原因を探す" },
  design: { name: "設計", meaning: "案を比べて決める・見本を作る" },
  build: { name: "実装", meaning: "新しい振る舞いを作る" },
  fix: { name: "直し", meaning: "不具合・指摘を直す" },
  upkeep: { name: "手入れ", meaning: "文書・テスト・設定・整理" },
  talk: { name: "相談", meaning: "作る物の無いやりとり" },
} as const;

export type WorkKind = keyof typeof WORK_KINDS;

export const isWorkKind = (kind: string): kind is WorkKind => Object.hasOwn(WORK_KINDS, kind);

/** 会話や出力を貼れない長さにする */
const MAX_TITLE = 100;

const SessionWorkSchema = v.strictObject({
  session_id: SessionIdSchema,
  kind: v.pipe(v.string(), v.check(isWorkKind)),
  title: v.pipe(
    v.string(),
    v.trim(),
    v.minLength(1),
    v.maxLength(MAX_TITLE),
    v.regex(/^\P{Cc}+$/u),
  ),
});

type SessionWork = v.InferOutput<typeof SessionWorkSchema>;

export function parseSessionWork(input: unknown): SessionWork | null {
  const parsed = v.safeParse(SessionWorkSchema, input);
  return parsed.success ? parsed.output : null;
}

const PULL_KINDS: Readonly<Record<string, WorkKind>> = {
  feat: "build",
  perf: "build",
  fix: "fix",
  revert: "fix",
  refactor: "upkeep",
  docs: "upkeep",
  test: "upkeep",
  build: "upkeep",
  ci: "upkeep",
  chore: "upkeep",
};
const PULL_TITLE = /^([a-z]+)(?:\([^)]*\))?!?:(.+)$/u;

/** 作業を伝えなかったセッションの種類を、作った PR の題（`<種類>(<scope>): <題>`）から読む。読めなければ null */
export function workOfPull(title: string): { kind: WorkKind | null; title: string } {
  const [, type = "", rest = title] = PULL_TITLE.exec(title) ?? [];
  const kind = Object.hasOwn(PULL_KINDS, type) ? PULL_KINDS[type] : undefined;
  return kind === undefined ? { kind: null, title } : { kind, title: rest.trim() };
}
