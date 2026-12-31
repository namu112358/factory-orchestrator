import {
  OWNER_PORT_ORDERS,
  type OwnerPortOrder,
  ownerPortOrderOf,
} from "./core/owner-port-orders.ts";
import { carryChoices, type ChoiceEnv, choicesIn } from "./owner-choices.ts";

const ORDERS = {
  name: OWNER_PORT_ORDERS,
  what: "起動用 API の使い方",
  read: async (db: D1Database, repository: string): Promise<OwnerPortOrder[]> => {
    const found = await db
      .prepare(
        "SELECT login, port_order FROM owner_port_orders WHERE repository = ? ORDER BY login",
      )
      .bind(repository)
      .all();
    return found.results.flatMap(ownerPortOrderOf);
  },
};

export const ownerPortOrdersIn = (env: object): readonly OwnerPortOrder[] => choicesIn(env, ORDERS);

/** 人が自分で選んだ、起動用 API の使い方を重ねる */
export const carryOwnerPortOrders = <E extends ChoiceEnv>(
  env: E,
  previous: object | null,
): Promise<E> => carryChoices(env, previous, ORDERS);
