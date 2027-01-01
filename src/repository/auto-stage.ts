import { type AutoStage, autoStageOf } from "../flow/core/auto-stage.ts";
import { findWatched } from "./core/registry.ts";
import { watchedRepositoriesOf } from "./registry.ts";
import { chosenReviewScope, repositoryOf } from "./repository.ts";

/**
 * このリポジトリの今の段階。渡された env の値は、仕事を受けたときのものなので使わず、呼ぶたびに台帳の行を読む（戻した直後に、前の
 * 段階で進めないため）。行が無い・読めないときは standard
 */
export async function readAutoStage(
  env: Parameters<typeof watchedRepositoriesOf>[0],
): Promise<AutoStage> {
  const { repositories } = await watchedRepositoriesOf(env);
  const row = findWatched(repositories, repositoryOf(env));
  if (row?.source !== "registry") return "standard";
  return autoStageOf(chosenReviewScope(row.settings), row.settings["AUTO_START_PER_DAY"]);
}
