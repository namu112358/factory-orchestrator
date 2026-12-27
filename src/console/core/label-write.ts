import * as v from "valibot";

import { LABEL_MODELS } from "../../dispatch/core/issue-label.ts";
import { record } from "../../flow/core/schema.ts";
import { parseSettings } from "../../repository/core/registry.ts";

const changeSchema = record({ repository: v.string(), write: v.boolean() });

export type LabelWriteChange = v.InferOutput<typeof changeSchema>;

export function parseLabelWriteChange(body: unknown): LabelWriteChange | null {
  const read = v.safeParse(changeSchema, body);
  return read.success ? read.output : null;
}

const modelSchema = record({ repository: v.string(), model: v.picklist(LABEL_MODELS) });

export type LabelModelChange = v.InferOutput<typeof modelSchema>;

export function parseLabelModelChange(body: unknown): LabelModelChange | null {
  const read = v.safeParse(modelSchema, body);
  return read.success ? read.output : null;
}

/** 台帳の設定で決めた、ラベル付けのモデル。null は台帳に設定が無い（labelWriteOf と同じ） */
export const labelModelOf = (settings: string): string | null =>
  parseSettings(settings).settings["ISSUE_LABEL_MODEL"] ?? null;

/**
 * 台帳の設定で、見立てのラベルを GitHub に付けるか。null は台帳に設定が無い（本体の Worker の環境の値で決まり、
 * 管理画面からは読めない）。malformed: 設定が JSON のオブジェクトでなく、書き足せない
 */
export function labelWriteOf(settings: string): { write: boolean | null; malformed: boolean } {
  const read = parseSettings(settings);
  const value = read.settings["ISSUE_LABEL_WRITE"];
  return { write: value === undefined ? null : value === "true", malformed: read.malformed };
}
