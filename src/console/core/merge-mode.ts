import * as v from "valibot";

import type { MergeMode } from "../../flow/core/change-class.ts";
import { record } from "../../flow/core/schema.ts";
import { parseSettings } from "../../repository/core/registry.ts";

const mode = v.picklist(["hitl", "hotl"]);
const changeSchema = record({
  repository: v.string(),
  merge_mode: mode,
  /** 画面に出ていた今の型。違っていたら、何から何へ変えるのかを人が見誤っているので、書かない */
  shown: v.nullable(mode),
});

export type MergeModeChange = v.InferOutput<typeof changeSchema>;

export function parseMergeModeChange(body: unknown): MergeModeChange | null {
  const read = v.safeParse(changeSchema, body);
  return read.success ? read.output : null;
}

/** 台帳で選んだ型。null は、まだ選んでいないか、知らない値（本体の Worker は慎重型として動く） */
export function savedMergeMode(settings: string): { mode: MergeMode | null; malformed: boolean } {
  const read = parseSettings(settings);
  const found = v.safeParse(mode, read.settings["MERGE_MODE"]);
  return { mode: found.success ? found.output : null, malformed: read.malformed };
}

const costsSchema = record({ repository: v.string(), on: v.boolean() });

export type CostsCappedChange = v.InferOutput<typeof costsSchema>;

export function parseCostsCappedChange(body: unknown): CostsCappedChange | null {
  const read = v.safeParse(costsSchema, body);
  return read.success ? read.output : null;
}

/** 台帳の、支払い先の上限の印。本体の Worker（approvalModeOf）と同じく、"true" だけを入と読む。saved は、台帳に設定があるか */
export function savedCostsCapped(settings: string): {
  on: boolean;
  saved: boolean;
  malformed: boolean;
} {
  const read = parseSettings(settings);
  const value = read.settings["COSTS_CAPPED"];
  return { on: value === "true", saved: value !== undefined, malformed: read.malformed };
}
