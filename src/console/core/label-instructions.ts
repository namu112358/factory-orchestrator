import * as v from "valibot";

import { record } from "../../flow/core/schema.ts";

/** 毎回の問いに足すので、費用が膨らまない長さに収める */
export const MAX_INSTRUCTIONS = 8000;

const schema = record({
  repository: v.string(),
  /** 読んだ版（まだ無ければ 0）。ほかの人が先に直していたら、上書きしない */
  base: v.pipe(v.number(), v.integer(), v.minValue(0)),
  instructions: v.pipe(v.string(), v.trim(), v.maxLength(MAX_INSTRUCTIONS)),
});

export type InstructionsChange = v.InferOutput<typeof schema>;

export function parseInstructionsChange(body: unknown): InstructionsChange | null {
  const read = v.safeParse(schema, body);
  return read.success ? read.output : null;
}
