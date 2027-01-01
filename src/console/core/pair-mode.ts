import * as v from "valibot";

import { record } from "../../flow/core/schema.ts";

const mode = v.picklist(["on", "off"]);
export type PairMode = v.InferOutput<typeof mode>;

const changeSchema = record({
  mode,
  /** 画面に出ていた値 */
  shown: mode,
});

type PairModeChange = v.InferOutput<typeof changeSchema>;

export function parsePairModeChange(body: unknown): PairModeChange | null {
  const read = v.safeParse(changeSchema, body);
  return read.success ? read.output : null;
}

/** 頼まれた値を、書く・もうその値なので書かない・画面が古いので断る */
export function pairModeStep(now: PairMode, asked: PairModeChange): "write" | "same" | "stale" {
  if (asked.mode === now) return "same";
  // 切は使う量が減る向きなので、急いで止める人を、画面の読み直しで待たせない
  if (asked.mode === "off") return "write";
  return asked.shown === now ? "write" : "stale";
}
