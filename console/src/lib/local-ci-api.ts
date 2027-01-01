import { queryOptions } from "@tanstack/react-query";
import * as v from "valibot";

import { accountPath, admin, request } from "./api.ts";

const localCiMode = v.picklist(["off", "observe"]);
export type LocalCiMode = v.InferOutput<typeof localCiMode>;

const localCiSchema = v.object({
  repositories: v.array(
    v.object({
      repository: v.string(),
      admin,
      /** 今の動き。選んでいない・知らない値も off で届く */
      mode: localCiMode,
      changed_by: v.nullable(v.string()),
      changed_at: v.nullable(v.number()),
    }),
  ),
});
export type LocalCi = v.InferOutput<typeof localCiSchema>;
export type RepositoryLocalCi = LocalCi["repositories"][number];

export const localCiQuery = (account: string) =>
  queryOptions({
    queryKey: ["account", account, "local-ci"],
    queryFn: async () => v.parse(localCiSchema, await request(accountPath(account, "local-ci"))),
  });

/** shown: 選んだときに画面に出ていたモード */
export type LocalCiRequest = { repository: string; mode: LocalCiMode; shown: LocalCiMode };

export const saveLocalCi = (account: string, body: LocalCiRequest): Promise<unknown> =>
  request(accountPath(account, "local-ci"), { method: "PUT", body });
