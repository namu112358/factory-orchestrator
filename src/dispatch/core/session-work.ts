import * as v from "valibot";

import { SessionIdSchema } from "./session-id.ts";
import { isWorkKind } from "./work-kinds.ts";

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
