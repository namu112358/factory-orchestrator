import * as v from "valibot";

import { record } from "../../flow/core/schema.ts";

/** 管理画面から来る、Claude API のキーの登録の中身。前後の空白は、貼り付けのときに付いたものとして除く */
const schema = record({
  key: v.pipe(v.string(), v.trim(), v.maxLength(500), v.regex(/^sk-ant-[A-Za-z0-9_-]{16,}$/u)),
});

export function parseClaudeKey(body: unknown): string | null {
  const read = v.safeParse(schema, body);
  return read.success ? read.output.key : null;
}
