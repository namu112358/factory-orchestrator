import * as v from "valibot";

import { positiveInt, record } from "../../flow/core/schema.ts";

/** 管理画面から来る、Claude API のキーの登録の中身。前後の空白は、貼り付けのときに付いたものとして除く */
const schema = record({
  key: v.pipe(v.string(), v.trim(), v.maxLength(500), v.regex(/^sk-ant-[A-Za-z0-9_-]{16,}$/u)),
});

export function parseClaudeKey(body: unknown): string | null {
  const read = v.safeParse(schema, body);
  return read.success ? read.output.key : null;
}

const idSchema = record({ id: positiveInt });
const orderSchema = record({ first: positiveInt });

export function parseClaudeKeyId(body: unknown): number | null {
  const read = v.safeParse(idSchema, body);
  return read.success ? read.output.id : null;
}

/** 1 番めにするキー */
export function parseClaudeKeyOrder(body: unknown): number | null {
  const read = v.safeParse(orderSchema, body);
  return read.success ? read.output.first : null;
}
