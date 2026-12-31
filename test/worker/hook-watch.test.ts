/** フックの見張り（src/reconcile/hook-watch.ts）。D1 の回とテレメトリの記録から、Slack に出るところまで流す。値はすべて作り物 */
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { watchHooks } from "../../src/reconcile/hook-watch.ts";
import { handleSlackBatch, SLACK_QUEUE_NAME, type SlackEnv } from "../../src/slack/slack.ts";

const HOUR = 3_600_000;
const NOW = Date.UTC(2031, 0, 10, 3);
const REPO: string = env.GITHUB_REPOSITORY;
const CHANNEL = "C0123ABCD";
const PORT = "login:dev-a";
const TABLES = ["routine_claims", "routine_fire_attempts", "otel_events", "slack_notices"];

const clean = () => env.DB.batch(TABLES.map((table) => env.DB.prepare(`DELETE FROM ${table}`)));
beforeEach(clean);
afterEach(clean);

const HOOKS = {
  project: { hook_event: "PreToolUse", hook_source: "projectSettings" },
  plugin: { hook_event: "PreToolUse", hook_source: "pluginHook" },
  projectStop: { hook_event: "Stop", hook_source: "projectSettings" },
  /** 値を残す前の記録 */
  old: {},
  oldStop: { hook_event: "Stop" },
};
type Hook = keyof typeof HOOKS;
type Over = {
  port?: string;
  firedPorts?: string[];
  repository?: string;
  recordedIn?: string;
  claimed?: number;
};

let nextId = 1;
/** 取れた回を 1 つ足す。hooks は、そのセッションで登録されたフック */
async function ran(issue: number, hoursAgo: number, hooks: Hook[], over: Over = {}) {
  const at = NOW - hoursAgo * HOUR;
  const { repository = REPO, claimed = 1, recordedIn = repository } = over;
  const session = `session-${issue}`;
  const id = () => `t${nextId++}`;
  await env.DB.batch([
    ...(over.firedPorts ?? [over.port ?? PORT]).map((port) =>
      env.DB.prepare(
        `INSERT INTO routine_fire_attempts (repository, id, issue, run, job, result, called_at, port)
         VALUES (?, ?, ?, 1, 'implement', 'fired', ?, ?)`,
      ).bind(repository, id(), issue, at - 60_000, port),
    ),
    env.DB.prepare(
      `INSERT INTO routine_claims (repository, id, issue, run, job, claimed, session_id, received_at)
       VALUES (?, ?, ?, 1, 'implement', ?, ?, ?)`,
    ).bind(repository, id(), issue, claimed, session, at),
    ...hooks.map((hook) =>
      env.DB.prepare(
        `INSERT INTO otel_events
           (repository, id, name, at, session_id, attributes, attribute_keys, resource, resource_keys, received_at)
         VALUES (?, ?, 'claude_code.hook_registered', ?, ?, ?, '[]', '{}', '[]', ?)`,
      ).bind(recordedIn, id(), at - 30_000, session, JSON.stringify(HOOKS[hook]), at),
    ),
  ]);
}

const SETTINGS = JSON.stringify({
  hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "node a.mjs" }] }] },
});

type Watch = { now?: number; settings?: string | number; over?: Record<string, unknown> };
/** 見張りを 1 回流し、Slack に送った文と、GitHub に聞いた URL を返す。settings が数字なら、その状態で断る */
async function watch({ now = NOW, settings = SETTINGS, over = {} }: Watch = {}) {
  const sent: unknown[] = [];
  const asked: string[] = [];
  const live = {
    ...env,
    DIRECTOR_MODE: "live",
    GITHUB_READ_TOKEN: "test-token-not-real",
    BASE_BRANCH: "develop",
    SLACK_BOT_TOKEN: "xoxb-test",
    SLACK_DIGEST_CHANNEL: CHANNEL,
    SLACK_QUEUE: { send: (body: unknown) => Promise.resolve(void sent.push(body)) },
    ...over,
  } as unknown as Env & SlackEnv;
  await watchHooks(live, now, ((input: RequestInfo | URL) => {
    asked.push(input instanceof Request ? input.url : String(input));
    return Promise.resolve(
      typeof settings === "number"
        ? Response.json({}, { status: settings })
        : new Response(settings, {
            headers: { "content-type": "application/vnd.github.raw+json; charset=utf-8" },
          }),
    );
  }) as typeof fetch);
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
  return { texts, asked };
}
const texts = async (given?: Watch) => (await watch(given)).texts;

describe("フックの見張り", () => {
  it("動いていなければ口の名前と直し方を 1 通、また動いたら 1 通だけ出し、理由を付けて残す", async () => {
    await ran(1, 9, ["project", "plugin"]);
    await ran(2, 5, ["plugin", "projectStop"]);
    const first = await watch();
    expect(first.texts).toEqual([expect.stringContaining(`\`${PORT}\``)]);
    expect(first.texts[0]).toContain("Routine に付けるリポジトリを");
    expect(first.asked).toEqual([
      expect.stringMatching(/\/contents\/\.claude(?:\/|%2F)settings\.json\?ref=develop$/u),
    ]);
    await ran(3, 4, ["plugin"]);
    expect(await texts(), "動いていない回が続いても出さない").toEqual([]);
    await ran(4, 3, ["project"], { port: "login:dev-b" });
    expect(await texts(), "別の口の回では直ったと読まない").toEqual([]);
    await ran(5, 2, ["project"]);
    expect(await texts()).toEqual([expect.stringContaining("また動きました")]);
    expect(await texts()).toEqual([]);
    const { results } = await env.DB.prepare(
      "SELECT kind, reason, count, result FROM slack_notices ORDER BY rowid",
    ).all();
    expect(results).toEqual([
      { kind: "digest", reason: "hooks", count: 1, result: "sent" },
      { kind: "digest", reason: "hooks", count: 2, result: "sent" },
    ]);
  });

  it("読む期間の端から最初の回が外れても、2 通めを出さない", async () => {
    await ran(1, 40, ["project"], { port: "login:dev-b" });
    await ran(2, 30, ["plugin"]);
    await ran(3, 2, ["plugin"]);
    expect(await texts()).toHaveLength(1);
    await ran(4, 2, ["project"], { port: "login:dev-b" });
    expect(await texts({ now: NOW + (30 * 24 - 29) * HOUR })).toEqual([]);
  });

  it("テレメトリの無い回・値の無い古い記録だけの回では、知らせも、直った知らせも出さない", async () => {
    await ran(1, 9, ["project"], { port: "login:dev-b" });
    await ran(2, 8, []);
    await ran(3, 7, ["old", "oldStop"]);
    expect(await texts()).toEqual([]);
    await ran(4, 6, ["plugin"]);
    expect(await texts()).toHaveLength(1);
    await ran(5, 5, []);
    await ran(6, 4, ["old", "oldStop"]);
    expect(await texts()).toEqual([]);
  });

  it("リポジトリの設定のフックの記録が 1 件も無い間は、知らせず、GitHub も読まない", async () => {
    await ran(1, 5, ["plugin"]);
    expect(await watch()).toEqual({ texts: [], asked: [] });
    await ran(2, 4, ["project"], { repository: "another/repo" });
    expect(await texts(), "ほかのリポジトリの記録でもよい").toHaveLength(1);
  });

  it("登録の記録が別のリポジトリに入っていても、回のリポジトリで読む", async () => {
    await ran(1, 9, ["project"], { recordedIn: "another/repo" });
    await ran(2, 5, ["plugin"], { recordedIn: "another/repo" });
    expect(await texts()).toHaveLength(1);
  });

  it.each([
    ["設定が無い", 404],
    ["読めない", 500],
    ["PreToolUse のフックが無い", JSON.stringify({ hooks: { Stop: [{ hooks: [{}] }] } })],
  ])("%s リポジトリでは知らせない", async (_, settings) => {
    await ran(1, 9, ["project"]);
    await ran(2, 5, ["plugin"]);
    expect(await texts({ settings })).toEqual([]);
    expect(await texts(), "置かれるか、読めたら知らせる").toHaveLength(1);
  });

  it("口の決まらない回・取れなかった回・取ってから 1 時間たたない回・ほかのリポジトリの回は見ない", async () => {
    await ran(1, 9, ["project"]);
    await ran(2, 5, ["plugin"], { firedPorts: ["login:dev-a", "login:dev-b"] });
    await ran(3, 5, ["plugin"], { firedPorts: [] });
    await ran(4, 5, ["plugin"], { claimed: 0 });
    await ran(5, 0.5, ["plugin"]);
    await ran(6, 5, ["plugin"], { repository: "another/repo" });
    expect(await watch()).toEqual({ texts: [], asked: [] });
  });

  it("影の間は送らず、送らなかった理由を残す", async () => {
    await ran(1, 9, ["project"]);
    await ran(2, 5, ["plugin"]);
    expect(await texts({ over: { DIRECTOR_MODE: "shadow" } })).toEqual([]);
    const row = await env.DB.prepare("SELECT result, detail FROM slack_notices").first();
    expect(row).toEqual({ result: "skipped", detail: "not-live" });
  });
});
