/** 承認を待たずに分ける案の答え待ちを、Slack の DM で知らせるか。Slack の ID・ログイン名・トークンは作り物 */
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, expect, it } from "vitest";

import type { DmNotice } from "../../src/slack/core/slack.ts";
import {
  handleSlackBatch,
  SLACK_POST_URL,
  SLACK_QUEUE_NAME,
  type SlackEnv,
} from "../../src/slack/slack.ts";
import { T0 } from "./support/factory.ts";
import { clearRecords, rows } from "./support/records.ts";

const slackEnv = {
  ...env,
  DIRECTOR_MODE: "live",
  SLACK_BOT_TOKEN: "xoxb-test-not-a-real-token",
  SLACK_USERS: JSON.stringify({ alice: "U0AAAAAAA" }),
} as unknown as SlackEnv;

const ISSUE = 165;

beforeEach(clearRecords);

async function proposed(commentId: number, approvedBy: string | null): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO issue_splits (repository, issue, plan_id, run, plan, comment_id, proposed_at, approved_by)
     VALUES (?, ?, ?, 1, '{}', ?, 0, ?)`,
  )
    .bind(slackEnv.GITHUB_REPOSITORY, ISSUE, `plan-${commentId}`, commentId, approvedBy)
    .run();
}

/** 知らせを 1 つ受け手に渡し、Slack に出した数を返す */
async function posted(commentId: number, remind = false): Promise<number> {
  const id = remind ? `n-${commentId}:remind` : `n-${commentId}`;
  const base = { kind: "dm", id, issue: ISSUE, reason: "answer", pr: null, commentId } as const;
  const body: DmNotice = remind ? { ...base, remind } : base;
  const message = { id: `m-${id}`, timestamp: new Date(), body, attempts: 1 };
  const batch = createMessageBatch(SLACK_QUEUE_NAME, [message]);
  let posts = 0;
  const fetch = (input: RequestInfo | URL): Promise<Response> => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === SLACK_POST_URL) {
      posts++;
      return Promise.resolve(Response.json({ ok: true, channel: "D0AAAAAAA", ts: "1.000100" }));
    }
    const issue = { number: ISSUE, title: "題", state: "open", user: { login: "alice" } };
    return Promise.resolve(
      url.endsWith(`/issues/${ISSUE}`)
        ? Response.json({ ...issue, assignees: [{ login: "alice" }] })
        : new Response("{}", { status: 404 }),
    );
  };
  const director = { isHumanEntry: () => Promise.resolve(true) };
  await handleSlackBatch(batch, slackEnv, { fetch, now: () => T0, director });
  await getQueueResult(batch, createExecutionContext());
  return posts;
}

it("承認を待たずに分ける案では送らず、分かれないまま残ったときの再通知だけ送る", async () => {
  await proposed(9005, "(auto)");
  expect(await posted(9005)).toBe(0);
  expect(await rows("SELECT detail FROM slack_notices WHERE issue = ?", ISSUE)).toEqual([
    { detail: "auto-split" },
  ]);
  expect(await posted(9005, true)).toBe(1);
});

it("人が認める案なら、今までどおり送る", async () => {
  await proposed(9006, null);
  expect(await posted(9006)).toBe(1);
});
