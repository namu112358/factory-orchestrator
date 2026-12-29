import { ENTRY_GUIDE } from "../flow/guides.ts";

/**
 * GET /entry/1: 起動した Routine が、`/claim` の前に取る手順（docs/routine/entry.md）。公開のリポジトリにある文と同じなので、鍵は要らない。
 * 止め札（paused）の間も返す（回を取らせないのは `/claim` の仕事）。
 * 1 は、貼った指示文（docs/routine/prompt.md）との約束の版。約束を変えるときは `/entry/2` を足し、前の版も返し続ける
 */
export function handleEntry(): Response {
  return new Response(ENTRY_GUIDE, {
    headers: { "content-type": "text/markdown; charset=utf-8", "cache-control": "no-store" },
  });
}
