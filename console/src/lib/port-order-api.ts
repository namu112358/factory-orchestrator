import { queryOptions } from "@tanstack/react-query";
import * as v from "valibot";

import { accountPath, admin, request } from "./api.ts";

const portUse = v.picklist(["first", "rotate", "most-room"]);
/** most-room は、画面からは選べない（環境の値か、台帳に直に書いた値） */
export type PortUse = v.InferOutput<typeof portUse>;

const portOrdersSchema = v.object({
  repositories: v.array(
    v.object({
      repository: v.string(),
      admin,
      /** null は、台帳に無く、本体の Worker の値もまだ伝わっていない */
      order: v.nullable(portUse),
    }),
  ),
});
export type PortOrders = v.InferOutput<typeof portOrdersSchema>;
export type RepositoryPortOrder = PortOrders["repositories"][number];

export const portOrdersQuery = (account: string) =>
  queryOptions({
    queryKey: ["account", account, "port-order"],
    queryFn: async () =>
      v.parse(portOrdersSchema, await request(accountPath(account, "port-order"))),
  });

/** shown: 選んだときに画面に出ていた、今の使い方 */
export type PortOrderRequest = {
  repository: string;
  order: Exclude<PortUse, "most-room">;
  shown: PortUse | null;
};

export const savePortOrder = (account: string, body: PortOrderRequest): Promise<unknown> =>
  request(accountPath(account, "port-order"), { method: "PUT", body });
