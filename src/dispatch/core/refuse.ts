import * as v from "valibot";

import { positiveInt, record } from "../../flow/core/schema.ts";
import { scopedRoute } from "../../repository/core/registry.ts";

const RefusalSchema = v.pipe(
  record({
    issue: positiveInt,
    run: positiveInt,
    claim_url: v.pipe(v.string(), v.maxLength(500), v.url()),
    claim_token_sha256: v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/u)),
  }),
  v.transform(({ issue, run, claim_url: claimUrl, claim_token_sha256: tokenHash }) => ({
    issue,
    run,
    claimUrl,
    tokenHash,
  })),
);

/** 起動したセッションの、宛先違いの知らせ。tokenHash は起動の札の SHA-256（生の札は、宛先が合わないときは送らせない） */
export type RefuseInput = v.InferOutput<typeof RefusalSchema>;
export type Refusal = Pick<RefuseInput, "issue" | "run" | "tokenHash">;

/** unauthorized: 札が今の起動のものでない・stale: もう取られたか、終わった */
export type RefuseResult = "refused" | "unauthorized" | "stale";

export function parseRefuseInput(input: unknown): RefuseInput | null {
  const parsed = v.safeParse(RefusalSchema, input);
  return parsed.success ? parsed.output : null;
}

/** 起動の文の claim_url が、この Worker のものなら、どのリポジトリの回か（repository が null なら環境変数のリポジトリ） */
export function claimTarget(
  claimUrl: string,
  workerUrl: string | undefined,
): { repository: string | null } | null {
  if (!workerUrl) return null;
  const { repository, path } = scopedRoute(new URL(claimUrl).pathname);
  // 起動の文を作るときと同じ組み立てで比べる（dispatch/fire.ts）
  const expected = new URL(repository === null ? path : `/r/${repository}${path}`, workerUrl).href;
  return path === "/claim" && new URL(claimUrl).href === expected ? { repository } : null;
}
