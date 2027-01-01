import * as v from "valibot";

import { record } from "../../flow/core/schema.ts";
import { localCiModeOf } from "../../repository/core/local-ci.ts";
import { parseSettings } from "../../repository/core/registry.ts";

/** on は、CI を減らす仕組みができるまで選ばせない（docs/design/console.md） */
const mode = v.picklist(["off", "observe"]);
type Mode = v.InferOutput<typeof mode>;

const changeSchema = record({
  repository: v.string(),
  mode,
  /** 画面に出ていたモード。違っていたら、何から何へ変えるのかを人が見誤っているので、書かない */
  shown: mode,
});

export type LocalCiChange = v.InferOutput<typeof changeSchema>;

export function parseLocalCiChange(body: unknown): LocalCiChange | null {
  const read = v.safeParse(changeSchema, body);
  return read.success ? read.output : null;
}

type SavedMode = {
  /** 今の動き（本体の Worker の `GET /local-ci` と同じ読み方） */
  mode: Mode;
  /** 台帳で選んであるモード。null は、設定が無いか、知らない値 */
  chosen: Mode | null;
  malformed: boolean;
};

export function savedLocalCi(settings: string): SavedMode {
  const { settings: saved, malformed } = parseSettings(settings);
  const value = saved["LOCAL_CI_MODE"];
  return { mode: localCiModeOf(value), chosen: v.is(mode, value) ? value : null, malformed };
}
