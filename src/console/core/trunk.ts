import * as v from "valibot";

import { record } from "../../flow/core/schema.ts";
import { mergeQueueOf, MERGIFY } from "../../repository/core/merge-queue.ts";
import { parseSettings } from "../../repository/core/registry.ts";

type Setting = { name: string; value: (on: boolean) => string };

/**
 * 画面から入・切するものと、本体の Worker が読む台帳の設定。
 * queue は、マージの列に Trunk を使うか（Trunk は PR に列のチェックを付けないので、入れるとチェックを読まない `none` にする）
 */
export const TRUNK_SETTINGS = {
  queue: { name: "MERGE_QUEUE_CHECK", value: (on) => (on ? "none" : MERGIFY.check) },
  "merge-protection": { name: "TRUNK_MERGE_PROTECTION", value: String },
  "auto-merge": { name: "TRUNK_AUTO_MERGE", value: String },
} as const satisfies Record<string, Setting>;

type TrunkFeature = keyof typeof TRUNK_SETTINGS;

const changeSchema = record({
  repository: v.string(),
  feature: v.picklist(Object.keys(TRUNK_SETTINGS) as TrunkFeature[]),
  on: v.boolean(),
});

export type TrunkChange = v.InferOutput<typeof changeSchema>;

export function parseTrunkChange(body: unknown): TrunkChange | null {
  const read = v.safeParse(changeSchema, body);
  return read.success ? read.output : null;
}

type Features = Record<TrunkFeature, boolean>;

/**
 * 今の入・切。base は本体の Worker の環境の値で、台帳の設定が勝つ。Trunk 向けの 2 つの機能は、環境の値を継がない
 * （src/repository/core/registry.ts の NOT_INHERITED）
 */
export function trunkOf(
  text: string,
  base: Readonly<Record<string, string>>,
): {
  features: Features;
  otherQueue: string | null;
  saved: (feature: TrunkFeature) => boolean;
  malformed: boolean;
} {
  const { settings, malformed } = parseSettings(text);
  const queue = mergeQueueOf(settings["MERGE_QUEUE_CHECK"] ?? base["MERGE_QUEUE_CHECK"], []);
  return {
    features: {
      queue: queue === null,
      "merge-protection": settings["TRUNK_MERGE_PROTECTION"] === "true",
      "auto-merge": settings["TRUNK_AUTO_MERGE"] === "true",
    },
    /** Mergify でも Trunk でもない列。入・切の 2 つでは表せず、一度変えると名前が消えるので、画面からは変えさせない */
    otherQueue: queue === null || queue.check === MERGIFY.check ? null : queue.check,
    saved: (feature) => settings[TRUNK_SETTINGS[feature].name] !== undefined,
    malformed,
  };
}

/** 本体の Worker の usesTrunkAutoMerge と同じ条件 */
const mayAutoMerge = (features: Features): boolean =>
  features.queue && features["merge-protection"];

/** 入れても動かないので、入れさせない */
export const cannotTurnOn = (features: Features, { feature, on }: TrunkChange): boolean =>
  feature === "auto-merge" && on && !mayAutoMerge(features);

/**
 * ほかの切り替えに合わせて、Trunk Auto Merge も切にするか。動かない間も入のまま残すと、条件が戻ったときに、
 * 確かめ無しに自動のマージが始まる
 */
export const stopsAutoMerge = (features: Features, { feature, on }: TrunkChange): boolean =>
  feature !== "auto-merge" &&
  features["auto-merge"] &&
  !(mayAutoMerge(features) && mayAutoMerge({ ...features, [feature]: on }));
