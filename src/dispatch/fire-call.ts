import type { RoutinePort } from "./core/port-shapes.ts";
import type { Deps } from "./deps.ts";
import { CALL_TIMEOUT_MS } from "./github-call.ts";

/** `/fire` に付ける API の版 */
const ANTHROPIC_VERSION = "2023-06-01";

export function postFire(
  env: Env,
  d: Deps,
  { url, token }: RoutinePort,
  text: string,
): Promise<Response> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    "anthropic-version": ANTHROPIC_VERSION,
    "content-type": "application/json",
  };
  if (env.ROUTINE_FIRE_BETA) headers["anthropic-beta"] = env.ROUTINE_FIRE_BETA;
  return d.fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ text }),
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  });
}
