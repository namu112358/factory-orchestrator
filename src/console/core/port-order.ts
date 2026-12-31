import * as v from "valibot";

import {
  FIRE_PORT_ORDER_NAMES,
  type FirePortOrder,
  parseFirePortOrder,
} from "../../dispatch/core/fire-budget.ts";
import { OWN_PORT_ORDERS } from "../../dispatch/core/owner-port-orders.ts";
import { record } from "../../flow/core/schema.ts";
import { parseSettings } from "../../repository/core/registry.ts";

/** 起動用 API の使い方を、管理画面からリポジトリごとに選ぶ（docs/design/console.md の「起動用 API の使い方を選ぶ」） */
export const PORT_ORDER_NAME = "FIRE_PORT_ORDER";

const changeSchema = record({
  repository: v.string(),
  /** most-room は、起動がまばらだと 1 番めに偏り、交互と見分けにくいので、画面からは選ばせない */
  order: v.picklist(OWN_PORT_ORDERS),
  /** 画面に出ていた今の使い方。違っていたら、何から何へ変えるのかを人が見誤っているので、書かない */
  shown: v.nullable(v.picklist(FIRE_PORT_ORDER_NAMES)),
});

export type PortOrderChange = v.InferOutput<typeof changeSchema>;

export function parsePortOrderChange(body: unknown): PortOrderChange | null {
  const read = v.safeParse(changeSchema, body);
  return read.success ? read.output : null;
}

const ownChangeSchema = record({
  repository: v.string(),
  /** null は、リポジトリの使い方に合わせる */
  order: v.nullable(v.picklist(OWN_PORT_ORDERS)),
  /** 画面に出ていた、自分の使い方と既定。どちらかが古いと、何から何へ変えるのかを見誤る */
  shown: record({
    own: v.nullable(v.picklist(OWN_PORT_ORDERS)),
    shared: v.nullable(v.picklist(FIRE_PORT_ORDER_NAMES)),
  }),
});

export type OwnPortOrderChange = v.InferOutput<typeof ownChangeSchema>;

export function parseOwnPortOrderChange(body: unknown): OwnPortOrderChange | null {
  const read = v.safeParse(ownChangeSchema, body);
  return read.success ? read.output : null;
}

/**
 * 今の使い方。台帳の設定が勝ち、無ければ base（本体の Worker の環境の値で決まるもの。まだ伝わっていなければ null）。
 * 台帳の知らない値は、本体の Worker と同じ読み方で first になる。saved は、台帳に書いてあるままの値（無ければ null）
 */
export function portOrderOf(
  settings: string,
  base: FirePortOrder | null,
): { order: FirePortOrder | null; saved: string | null; malformed: boolean } {
  const read = parseSettings(settings);
  const saved = read.settings[PORT_ORDER_NAME] ?? null;
  const order = saved === null ? base : parseFirePortOrder(saved).order;
  return { order, saved, malformed: read.malformed };
}
