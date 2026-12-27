import * as v from "valibot";

import { record } from "../../flow/core/schema.ts";
import { MERGIFY } from "../../repository/core/merge-queue.ts";
import { parseNaming } from "../../repository/core/naming.ts";
import { parseSettings } from "../../repository/core/registry.ts";

/** 画面から入・切する Trunk 向けの機能と、本体の Worker が読む台帳の設定の名前 */
export const TRUNK_SETTINGS = {
  "merge-protection": "TRUNK_MERGE_PROTECTION",
} as const;

type TrunkFeature = keyof typeof TRUNK_SETTINGS;

const changeSchema = record({
  repository: v.string(),
  feature: v.picklist(Object.keys(TRUNK_SETTINGS) as TrunkFeature[]),
  on: v.boolean(),
  /** 画面に出ていた今の姿。違っていたら、何を変えるのかを人が見誤っているので、書かない */
  shown: v.boolean(),
});

export type TrunkChange = v.InferOutput<typeof changeSchema>;

export function parseTrunkChange(body: unknown): TrunkChange | null {
  const read = v.safeParse(changeSchema, body);
  return read.success ? read.output : null;
}

/** 台帳の値。null は、まだ選んでいない（本体の Worker は切として動く） */
export function savedTrunk(
  settings: string,
  feature: TrunkFeature,
): { on: boolean | null; malformed: boolean } {
  const read = parseSettings(settings);
  const value = read.settings[TRUNK_SETTINGS[feature]];
  return { on: value === undefined ? null : value === "true", malformed: read.malformed };
}

export const trunkFeatures = (settings: string): Record<TrunkFeature, boolean> => ({
  "merge-protection": savedTrunk(settings, "merge-protection").on === true,
});

/** マージの列が Mergify か。base は本体の Worker の環境の値で、台帳の設定が勝つ */
export const usesMergify = (settings: string, base: Readonly<Record<string, string>>): boolean =>
  parseNaming({ ...base, ...parseSettings(settings).settings }).naming.mergeQueue?.check ===
  MERGIFY.check;
