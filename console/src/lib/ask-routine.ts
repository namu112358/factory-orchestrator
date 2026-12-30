import { queryOptions } from "@tanstack/react-query";
import * as v from "valibot";

import { accountPath, request } from "./api.ts";

/** 判定用の Routine の登録（src/console/ask-routine-api.ts） */
const askRoutineSchema = v.object({
  admin: v.boolean(),
  ready: v.boolean(),
  routine: v.nullable(
    v.object({
      token_tail: v.string(),
      updated_at: v.number(),
      updated_by: v.string(),
      current: v.boolean(),
      /** 登録してから最後に頼んだ判定 */
      last: v.nullable(
        v.object({
          state: v.picklist(["waiting", "answered", "failed", "silent"]),
          http_status: v.nullable(v.number()),
          fired_at: v.number(),
        }),
      ),
    }),
  ),
});
export type AskRoutine = v.InferOutput<typeof askRoutineSchema>;

export const askRoutineQuery = (account: string) =>
  queryOptions({
    queryKey: ["account", account, "ask-routine"],
    queryFn: async () =>
      v.parse(askRoutineSchema, await request(accountPath(account, "ask-routine"))),
  });

export const saveAskRoutine = (
  account: string,
  body: { url: string; token: string },
): Promise<unknown> => request(accountPath(account, "ask-routine"), { method: "PUT", body });

export const removeAskRoutine = (account: string): Promise<unknown> =>
  request(accountPath(account, "ask-routine"), { method: "DELETE", body: {} });
