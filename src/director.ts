import type { IssueTurnEvent } from "./core/github.ts";

/**
 * 受けた出来事を、指揮（Durable Object の Director）へ渡す口。受け口からは、ここだけを呼ぶ。
 * 指揮の中身ができるまで（Epic #2 の影の指揮）は、何もしない。
 */
export async function forwardToDirector(_env: Env, _input: IssueTurnEvent): Promise<void> {}
