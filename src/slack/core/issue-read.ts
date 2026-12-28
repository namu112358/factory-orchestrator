import { backoffSeconds, DEFAULT_RETRY_AFTER_SECONDS } from "../../dispatch/core/dispatch.ts";

/** GitHub の Issue を読めなかったとき、受け直すまでの秒数。受け直しても無駄なら null。response は、届かなければ undefined */
export function issueReadRetrySeconds(
  response: { status: number; headers: Record<string, unknown> } | undefined,
  attempts: number,
): number | null {
  if (response === undefined) return backoffSeconds(attempts);
  const limited =
    response.status === 429 ||
    (response.status === 403 && response.headers["x-ratelimit-remaining"] === "0");
  if (!limited && response.status < 500) return null;
  return Math.max(DEFAULT_RETRY_AFTER_SECONDS, backoffSeconds(attempts));
}
