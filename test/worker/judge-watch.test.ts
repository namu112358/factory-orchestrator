/** 判定のチェックの見張り（src/reconcile/judge-watch.ts）。D1 のチェックの記録から、Slack に出るところまで流す。値はすべて作り物 */
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { JUDGE_CHECK_NAMES } from "../../src/flow/core/rules.ts";
import { checkResultStatement } from "../../src/github/core/pulls.ts";
import { watchJudges } from "../../src/reconcile/judge-watch.ts";
import { handleSlackBatch, SLACK_QUEUE_NAME, type SlackEnv } from "../../src/slack/slack.ts";

const HOUR = 3_600_000;
const NOW = Date.UTC(2031, 0, 10, 3);
const REPO: string = env.GITHUB_REPOSITORY;
const CHANNEL = "C0123ABCD";
const CHECK = JUDGE_CHECK_NAMES[0] ?? "";

const clean = () =>
  env.DB.batch([
    env.DB.prepare("DELETE FROM check_results"),
    env.DB.prepare("DELETE FROM slack_notices"),
  ]);
beforeEach(clean);
afterEach(clean);

let nextId = 1;
type Over = { name?: string; repository?: string; appSlug?: string };
async function judged(pr: number, hoursAgo: number, conclusion: string, over: Over = {}) {
  const at = NOW - hoursAgo * HOUR;
  const { sql, params } = checkResultStatement(over.repository ?? REPO, {
    id: nextId++,
    pr,
    sha: "a".repeat(40),
    name: over.name ?? CHECK,
    appSlug: over.appSlug ?? "github-actions",
    conclusion,
    startedAt: at,
    completedAt: at,
  } as Parameters<typeof checkResultStatement>[1]);
  await env.DB.prepare(sql)
    .bind(...params)
    .run();
}

/** 見張りを 1 回流し、キューに入った知らせを受け手に渡して、Slack に送った文を返す */
async function watch(over: Record<string, unknown> = {}): Promise<string[]> {
  const sent: unknown[] = [];
  const live = {
    ...env,
    DIRECTOR_MODE: "live",
    SLACK_BOT_TOKEN: "xoxb-test",
    SLACK_DIGEST_CHANNEL: CHANNEL,
    SLACK_QUEUE: { send: (body: unknown) => Promise.resolve(void sent.push(body)) },
    ...over,
  } as unknown as Env & SlackEnv;
  await watchJudges(live, NOW);
  const batch = createMessageBatch(
    SLACK_QUEUE_NAME,
    sent.map((body) => ({ id: crypto.randomUUID(), timestamp: new Date(), attempts: 1, body })),
  );
  const texts: string[] = [];
  await handleSlackBatch(batch, live, {
    fetch: (_, init) => {
      texts.push((JSON.parse(String(init?.body)) as { text: string }).text);
      return Promise.resolve(Response.json({ ok: true, channel: CHANNEL, ts: "1.0" }));
    },
  });
  expect((await getQueueResult(batch, createExecutionContext())).explicitAcks).toHaveLength(
    sent.length,
  );
  return texts;
}

describe("判定のチェックの見張り", () => {
  it("止まったら 1 通、直ったら 1 通だけ出し、理由を付けて残す", async () => {
    await judged(11, 3, "failure");
    await judged(12, 2, "timed_out");
    expect(await watch()).toEqual([expect.stringContaining("止まっています")]);
    expect(await watch(), "次の回では出さない").toEqual([]);
    await judged(12, 1, "success");
    expect(await watch()).toEqual([expect.stringContaining("また動きました")]);
    expect(await watch()).toEqual([]);
    const { results } = await env.DB.prepare(
      "SELECT kind, reason, count, result FROM slack_notices ORDER BY rowid",
    ).all();
    expect(results).toEqual([
      { kind: "digest", reason: "judge", count: 2, result: "sent" },
      { kind: "digest", reason: "judge", count: 1, result: "sent" },
    ]);
  });

  it("飛ばした実行・ほかのチェック・ほかの App・ほかのリポジトリの失敗は数えない", async () => {
    await judged(11, 3, "failure");
    await judged(12, 2, "skipped");
    await judged(13, 2, "cancelled");
    await judged(14, 2, "failure", { name: "check" });
    await judged(15, 2, "failure", { appSlug: "another-app" });
    await judged(16, 2, "failure", { repository: "another/repo" });
    expect(await watch()).toEqual([]);
  });

  it("影の間は送らず、送らなかった理由を残す", async () => {
    await judged(11, 3, "failure");
    await judged(12, 2, "failure");
    expect(await watch({ DIRECTOR_MODE: "shadow" })).toEqual([]);
    const row = await env.DB.prepare("SELECT result, detail FROM slack_notices").first();
    expect(row).toEqual({ result: "skipped", detail: "not-live" });
  });
});
