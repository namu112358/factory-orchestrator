/**
 * 管理画面から頼まれた、つながりの試し（docs/design/console.md の「連携」）。何を試すかは、管理画面の Worker が D1 に
 * 置いた頼みから読み、要求からは受けない。結果も D1 に置き、答えには入れない
 */
import * as v from "valibot";

import { record } from "../flow/core/schema.ts";
import type { Service } from "./port-crypto.ts";

/** 頼んでから、本体の Worker が受けるまでの期限 */
const START_MS = 60_000;

const requestSchema = record({ id: v.pipe(v.string(), v.uuid()) });

export type AskedTest = { repository: string | null; login: string | null };

export type TestEdge<E> = {
  notFound: () => Response;
  /** 登録した設定を読み直す。読めなければ、断る答え */
  reread: () => Promise<E | Response>;
};

type Test<E> = TestEdge<E> & {
  service: Service;
  now: number;
  /** 結果の言葉を返す */
  run: (asked: AskedTest, env: E) => Promise<string>;
};

/**
 * 頼みは 1 度だけ受ける。知らない・もう受けた・古い・ほかのリポジトリの頼みは、見つからないと答える。登録したばかりの
 * 設定で試すために読み直すのは、頼みを受けた後だけ（鍵の無い口なので、知らない要求のたびには読まない）
 */
export async function answerTest<E>(
  request: Request,
  env: { DB: D1Database; GITHUB_REPOSITORY?: string },
  { service, now, notFound, reread, run }: Test<E>,
): Promise<Response> {
  const read = v.safeParse(requestSchema, await request.json().catch(() => null));
  if (!read.success) return notFound();
  const { id } = read.output;
  const asked = await env.DB.prepare(
    `UPDATE connection_tests SET result = 'running'
     WHERE id = ? AND service = ? AND result = 'queued' AND created_at > ?
       AND (repository IS NULL OR repository = ?)
     RETURNING repository, login`,
  )
    .bind(id, service, now - START_MS, (env.GITHUB_REPOSITORY ?? "").trim().toLowerCase())
    .first<AskedTest>();
  if (asked === null) return notFound();
  const current = await reread();
  if (current instanceof Response) return current;
  const result = await run(asked, current);
  await env.DB.prepare("UPDATE connection_tests SET result = ? WHERE id = ?")
    .bind(result, id)
    .run();
  return Response.json({ finished: true });
}
