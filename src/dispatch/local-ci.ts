import { isPaused } from "../director/contract.ts";
import { localCiModeOf } from "../repository/core/local-ci.ts";

/**
 * GET /local-ci: そのリポジトリの Local CI のモード。push の前のフック（`.claude/hooks/local-ci/`）が聞く。
 * 鍵を見ないわけは `GET /installed` と同じ。LOCAL_CI_MODE は wrangler.jsonc に書かない任意の設定なので、生成した Env の型には無い
 */
export function handleLocalCi(env: Pick<Env, "DIRECTOR_MODE">): Response {
  const { LOCAL_CI_MODE } = env as { LOCAL_CI_MODE?: string };
  return Response.json({
    mode: isPaused(env.DIRECTOR_MODE) ? "off" : localCiModeOf(LOCAL_CI_MODE),
  });
}
