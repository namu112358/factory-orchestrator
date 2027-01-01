import type { LabelSpec } from "../../flow/core/labels.ts";
import { limitOf } from "../../flow/core/limits.ts";

/** GitHub はラベルの名前の大文字と小文字を区別しない。今あるラベルは変えない（色・説明を人が変えていても上書きしない） */
export function missingLabels(
  specs: readonly LabelSpec[],
  existing: readonly string[],
): LabelSpec[] {
  const have = new Set(existing.map((name) => name.toLowerCase()));
  return specs.filter((spec) => !have.has(spec.name.toLowerCase()));
}

/** やり直しの回数の上限。超えたらあきらめる（人が docs/runbooks/add-repository.md のスクリプトで作る） */
export const MAX_SETUP_ATTEMPTS = limitOf("label-setup-attempts");
