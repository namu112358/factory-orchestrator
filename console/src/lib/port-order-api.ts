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

const ownPortUse = v.picklist(["first", "rotate"]);
type OwnPortUse = v.InferOutput<typeof ownPortUse>;

const ownPortOrdersSchema = v.object({
  repositories: v.array(
    v.object({
      repository: v.string(),
      /** 既定と違うものを選んだ人だけ。ほかの人の分は、ほかの人の起動用 API が見える人にだけ届く */
      choices: v.array(v.object({ login: v.string(), order: ownPortUse })),
    }),
  ),
});
export type OwnPortOrders = v.InferOutput<typeof ownPortOrdersSchema>;
export type PortOrderChoices = OwnPortOrders["repositories"][number]["choices"];

export const ownPortOrdersQuery = (account: string) =>
  queryOptions({
    queryKey: ["account", account, "own-port-order"],
    queryFn: async () =>
      v.parse(ownPortOrdersSchema, await request(accountPath(account, "own-port-order"))),
  });

/** order が null なら、既定に戻す。shown: 選んだときに画面に出ていた、自分の使い方と既定 */
export type OwnPortOrderRequest = {
  repository: string;
  order: OwnPortUse | null;
  shown: { own: OwnPortUse | null; shared: PortUse | null };
};

export const saveOwnPortOrder = (account: string, body: OwnPortOrderRequest): Promise<unknown> =>
  request(accountPath(account, "own-port-order"), { method: "PUT", body });

/** shown: 選んだときに画面に出ていた、今の使い方 */
export type PortOrderRequest = {
  repository: string;
  order: OwnPortUse;
  shown: PortUse | null;
};

export const savePortOrder = (account: string, body: PortOrderRequest): Promise<unknown> =>
  request(accountPath(account, "port-order"), { method: "PUT", body });
