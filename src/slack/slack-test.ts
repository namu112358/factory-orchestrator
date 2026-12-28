/**
 * POST /slack-test: 管理画面から頼まれた、テスト送信（docs/design/console.md の「連携」）。
 * だれに送るかは、管理画面の Worker が D1 に置いた頼みから読み、要求からは受けない。結果も D1 に置き、答えには入れない
 */
import * as v from "valibot";

import { isPaused } from "../director/contract.ts";
import { record } from "../flow/core/schema.ts";
import { SLACK_TEST_START_MS, type SlackTestResult } from "../flow/core/slack-target.ts";
import { digestChannel, parseSlackUsers } from "./core/slack.ts";
import { defaultDeps, postMessage, type SlackDeps, type SlackEnv } from "./slack.ts";

const requestSchema = record({ id: v.pipe(v.string(), v.uuid()) });

type Asked = { repository: string | null; login: string | null };

/** 頼みは 1 度だけ受ける。知らない・もう受けた・古い・ほかのリポジトリの頼みは null */
function take(env: SlackEnv, id: string, now: number): Promise<Asked | null> {
  return env.DB.prepare(
    `UPDATE slack_tests SET result = 'running'
     WHERE id = ? AND result = 'queued' AND created_at > ? AND (repository IS NULL OR repository = ?)
     RETURNING repository, login`,
  )
    .bind(id, now - SLACK_TEST_START_MS, (env.GITHUB_REPOSITORY ?? "").trim().toLowerCase())
    .first<Asked>();
}

function targetOf(env: SlackEnv, login: string | null): { to: string | null; text: string } {
  return login === null
    ? {
        to: digestChannel(env.SLACK_DIGEST_CHANNEL),
        text: `管理画面からのテスト送信です。${env.GITHUB_REPOSITORY} のまとめは、このチャンネルに出ます。`,
      }
    : {
        to: parseSlackUsers(env.SLACK_USERS).get(login) ?? null,
        text: "管理画面からのテスト送信です。あなたの番になった Issue は、ここで知らせます。",
      };
}

/** 影の間も送る（人が頼んだ 1 通だけで、つながるかを本番にする前に確かめるため） */
async function send(
  env: SlackEnv,
  { login }: Asked,
  d: SlackDeps,
): Promise<SlackTestResult | (string & {})> {
  if (isPaused(env.DIRECTOR_MODE)) return "paused";
  if (!env.SLACK_BOT_TOKEN) return "no-token";
  const { to, text } = targetOf(env, login);
  if (to === null) return "no-target";
  const { verdict, error } = await postMessage(env.SLACK_BOT_TOKEN, to, { text }, 1, d);
  return verdict.kind === "sent" ? "sent" : (error ?? "unreachable");
}

export async function handleSlackTest(
  request: Request,
  env: SlackEnv,
  notFound: () => Response,
): Promise<Response> {
  const d = defaultDeps();
  const read = v.safeParse(requestSchema, await request.json().catch(() => null));
  const asked = read.success ? await take(env, read.output.id, d.now()) : null;
  if (!read.success || asked === null) return notFound();
  const result = await send(env, asked, d);
  await env.DB.prepare("UPDATE slack_tests SET result = ? WHERE id = ?")
    .bind(result, read.output.id)
    .run();
  return Response.json({ finished: true });
}
