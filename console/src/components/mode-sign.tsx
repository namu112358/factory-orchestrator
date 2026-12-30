import { cn } from "cn";

import type { Mode } from "../lib/api.ts";
import { MODE_LOOK } from "../lib/mode.ts";
import { MODE_WORDS } from "../lib/words.ts";

/** 一覧の行に添える、動かし方の印と言葉 */
export function ModeSign({ mode }: Readonly<{ mode: Mode }>) {
  return (
    <>
      <span aria-hidden="true" className={cn("size-2 rounded-full", MODE_LOOK[mode].dot)} />
      {MODE_WORDS[mode]}
    </>
  );
}
