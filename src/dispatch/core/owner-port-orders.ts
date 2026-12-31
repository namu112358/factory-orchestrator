import * as v from "valibot";

import type { FirePortOrder } from "./fire-budget.ts";
import { parsePort } from "./ports.ts";

/** 人が自分で選んだ使い方を、リポジトリ用の環境変数に重ねる名前（オーケストレーターが D1 から読んで置く。src/dispatch/owner-port-orders.ts） */
export const OWNER_PORT_ORDERS = "ownerPortOrders";

/** most-room を選べないのは、リポジトリの使い方を画面で選ぶときと同じ（docs/design/console.md の「起動用 API の使い方を選ぶ」） */
export const OWN_PORT_ORDERS = ["first", "rotate"] as const satisfies FirePortOrder[];

export type OwnerPortOrder = { login: string; order: (typeof OWN_PORT_ORDERS)[number] };

const rowSchema = v.object({ login: v.string(), port_order: v.picklist(OWN_PORT_ORDERS) });

/** 形の合わない行は使わない（その人は、リポジトリの使い方で動く） */
export function ownerPortOrderOf(row: unknown): OwnerPortOrder[] {
  const read = v.safeParse(rowSchema, row);
  return read.success ? [{ login: read.output.login, order: read.output.port_order }] : [];
}

/**
 * 1 回の起動で試す口の並びに使う、使い方。回の持ち主でなく口の持ち主で引くので、自分の口が無く既定の口（持ち主なし）で動く人の
 * 選択は効かない（ほかの人のアカウントの使われ方を変えない）
 */
export function portOrderFor(
  candidates: readonly string[],
  own: readonly OwnerPortOrder[],
  repository: FirePortOrder,
): FirePortOrder {
  const owner = parsePort(candidates[0] ?? "")?.owner ?? null;
  return own.find(({ login }) => login === owner)?.order ?? repository;
}
