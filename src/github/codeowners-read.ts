import type { Observed, PullRow } from "./core/observe.ts";
import { ReadError } from "./read-error.ts";
import type { RepositoryClient as Reader } from "./repository-client.ts";

/**
 * 向き先のブランチの CODEOWNERS（paths の順に、最初に見つかったもの。どれも無ければ空）。読む権限が無ければ null。
 * 一時的な失敗は投げ、見直しごとやり直す（読めないまま決めると、続けてよい残りでも人を待つため）
 */
async function readCodeowners(
  [path, ...rest]: readonly string[],
  ref: string,
  reader: Reader,
): Promise<string | null> {
  if (path === undefined) return "";
  const params = { ...reader.repo, path, ref, mediaType: { format: "raw" } };
  try {
    const route = "GET /repos/{owner}/{repo}/contents/{path}";
    const { data }: { data: unknown } = await reader.client.request(route, params);
    return typeof data === "string" ? data : null;
  } catch (error) {
    if (!(error instanceof ReadError) || !error.denied) throw error;
    return error.outcome === "not-found" ? readCodeowners(rest, ref, reader) : null;
  }
}

/** paths があり、開いた PR が無いときだけ読み、今の姿に足す */
export async function noteCodeowners(
  observed: Observed,
  want: { row: PullRow | null; paths: readonly string[] | undefined; ref: string },
  reader: Reader,
): Promise<void> {
  if (want.paths === undefined || want.row?.state === "open") return;
  observed.codeowners = await readCodeowners(want.paths, want.ref, reader);
}
