/** POST /slack-test: 管理画面から頼まれた、テスト送信（docs/design/console.md の「連携」） */
import { isPaused } from "../director/contract.ts";
import { answerTest, type AskedTest, type TestEdge } from "../dispatch/connection-test.ts";
import {
  parseSlackUsers,
  slackUsersBroken,
  type SlackTestResult,
} from "../flow/core/slack-target.ts";
import { digestChannel } from "./core/slack.ts";
import { defaultDeps } from "./slack-edge.ts";
import { postMessage, type SlackDeps, type SlackEnv } from "./slack.ts";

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

/** 影の間も送る（人が頼んだ 1 通だけで、つながるかを本番にする前に確かめるため）。本物の DM が止まる設定では送らない */
function problemOf(env: SlackEnv, login: string | null): SlackTestResult | null {
  // 自分への DM の env は環境変数のリポジトリのもので、その動かし方は、ほかのリポジトリの DM を止めない
  if (login === null) return isPaused(env.DIRECTOR_MODE) ? "paused" : null;
  return slackUsersBroken(env.SLACK_USERS) ? "bad-slack-users" : null;
}

async function send(
  env: SlackEnv,
  { login }: AskedTest,
  d: SlackDeps,
): Promise<SlackTestResult | (string & {})> {
  const problem = problemOf(env, login);
  if (problem !== null) return problem;
  if (!env.SLACK_BOT_TOKEN) return "no-token";
  const { to, text } = targetOf(env, login);
  if (to === null) return "no-target";
  const { verdict, error } = await postMessage(env.SLACK_BOT_TOKEN, to, { text }, 1, d);
  return verdict.kind === "sent" ? "sent" : (error ?? "unreachable");
}

export function handleSlackTest(
  request: Request,
  env: SlackEnv,
  edge: TestEdge<SlackEnv>,
): Promise<Response> {
  const d = defaultDeps();
  return answerTest(request, env, {
    service: "slack",
    now: d.now(),
    ...edge,
    run: (asked, current) => send(current, asked, d),
  });
}
