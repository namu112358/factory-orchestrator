import * as v from "valibot";

import { record } from "../../flow/core/schema.ts";
import { handoverModeOf } from "../../repository/core/handover-mode.ts";
import { parseSettings } from "../../repository/core/registry.ts";

const mode = v.picklist(["on", "off"]);
type Mode = v.InferOutput<typeof mode>;

const changeSchema = record({
  repository: v.string(),
  mode,
  /** 画面に出ていたモード。違っていたら、何から何へ変えるのかを人が見誤っているので、書かない */
  shown: mode,
});

export function parseHandoverChange(body: unknown): v.InferOutput<typeof changeSchema> | null {
  const read = v.safeParse(changeSchema, body);
  return read.success ? read.output : null;
}

/** mode は今の動き（本体の Worker の `GET /installed` と同じ読み方）、chosen は台帳で選んであるモード（無いか、知らない値なら null） */
export function savedHandover(settings: string): {
  mode: Mode;
  chosen: Mode | null;
  malformed: boolean;
} {
  const { settings: saved, malformed } = parseSettings(settings);
  const value = saved["HANDOVER_MODE"];
  return { mode: handoverModeOf(value), chosen: v.is(mode, value) ? value : null, malformed };
}
