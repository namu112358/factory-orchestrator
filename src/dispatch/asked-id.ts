import * as v from "valibot";

import { record } from "../flow/core/schema.ts";
import { rejectJson } from "../ingest/rejection.ts";

const requestSchema = record({ id: v.pipe(v.string(), v.uuid()) });

/** 管理画面の Worker が D1 に置いた頼みの、当てられない ID だけの本文を読む。形が合わなければ、断る答え */
export async function askedId(request: Request): Promise<string | Response> {
  const read = v.safeParse(requestSchema, await request.json().catch(() => null));
  return read.success ? read.output.id : rejectJson("本文の形が合いません", 400, "bad-shape");
}
