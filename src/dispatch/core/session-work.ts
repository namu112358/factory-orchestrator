import * as v from "valibot";

import { SessionIdSchema } from "./session-id.ts";
import { isWorkKind, type WorkKind } from "./work-kinds.ts";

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
  pr: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(1))),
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
