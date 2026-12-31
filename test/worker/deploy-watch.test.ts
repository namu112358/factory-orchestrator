/**
 * 配った後の見張り（src/reconcile/deploy-watch.ts）。D1 の記録を配る前と後に置き、知らせのキューに渡す中身と、Slack に出る文を見る。
 * リポジトリ・版・トークンはすべて作り物
 */
import {
  createExecutionContext,
  createMessageBatch,
  createScheduledController,
  getQueueResult,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GITHUB_SYNC_QUEUE_NAME } from "../../src/dispatch/dispatch.ts";
import { handleGithubSyncBatch } from "../../src/dispatch/github-sync.ts";
import { CONSULT_GUIDE, ENTRY_GUIDE, JOB_GUIDES } from "../../src/flow/guides.ts";
import type { DeployIssueRequest } from "../../src/github/core/deploy-issue-request.ts";
import worker from "../../src/index.ts";
import { watchDeploy } from "../../src/reconcile/deploy-watch.ts";
import { SOURCE_REPOSITORY } from "../../src/repository/core/source-repository.ts";
import type { DeployNotice } from "../../src/slack/core/deploy-notice.ts";
import { handleSlackBatch, SLACK_QUEUE_NAME, type SlackEnv } from "../../src/slack/slack.ts";
import { Factory, type Mode } from "./support/factory.ts";

const HOUR = 3_600_000;
const DEPLOYED = Date.UTC(2031, 0, 10, 2, 30);
const REPO: string = env.GITHUB_REPOSITORY;
const CHANNEL = "C0123ABCD";
const TABLES = [
  "deploy_watches",
  "deploys",
  "reconcile_runs",
  "routine_fire_attempts",
  "github_writes",
  "pull_people_writes",
  "director_inbox",
  "slack_notices",
  "repositories",
];

const clean = () => env.DB.batch(TABLES.map((name) => env.DB.prepare(`DELETE FROM ${name}`)));
beforeEach(clean);
afterEach(async () => {
  vi.restoreAllMocks();
  await clean();
});

function setup(version = "v2", over: Record<string, unknown> = {}) {
  const sent: DeployNotice[] = [];
  const send = vi.fn((body: DeployNotice) => {
    sent.push(body);
    return Promise.resolve();
  });
  const made = {
    ...env,
    DIRECTOR_MODE: "live",
    SLACK_BOT_TOKEN: "xoxb-test",
    SLACK_DIGEST_CHANNEL: CHANNEL,
    GIT_SHA: "b".repeat(40),
    CF_VERSION_METADATA: { id: version, tag: "", timestamp: new Date(DEPLOYED).toISOString() },
    SLACK_QUEUE: { send },
    ...over,
  } as unknown as Env;
  return { sent, send, env: made };
}

const reconciled = (hour: number, status: string, repository = REPO) => {
  const at = Math.floor(DEPLOYED / HOUR) * HOUR + hour * HOUR;
  return env.DB.prepare(
    `INSERT INTO reconcile_runs (id, window_at, started_at, finished_at, status, api_calls, fixes,
       records, forwarded, forward_failed, forward_skipped, repository)
     VALUES (?, ?, ?, ?, ?, 0, 0, 0, 0, 0, 0, ?)`,
  ).bind(crypto.randomUUID(), at, at, at, status, repository);
};
const fired = (issue: number, at: number, result: string | null) =>
  env.DB.prepare(
    `INSERT INTO routine_fire_attempts (id, issue, run, job, result, called_at, repository)
     VALUES (?, ?, 1, 'implement', ?, ?, ?)`,
  ).bind(crypto.randomUUID(), issue, result, at, REPO);
const labeled = (issue: number, at: number, result: string) =>
  env.DB.prepare(
    `INSERT INTO github_writes (id, issue, kind, result, attempts, at, repository)
     VALUES (?, ?, 'label', ?, 1, ?, ?)`,
  ).bind(crypto.randomUUID(), issue, result, at, REPO);
const boxed = (at: number) =>
  env.DB.prepare(
    `INSERT INTO director_inbox (delivery_id, issue, event, received_at, repository)
     VALUES (?, 1, 'null', ?, ?)`,
  ).bind(crypto.randomUUID(), at, REPO);

const hours = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);
/** 配る前の 1 日の突き合わせは、どれも通っていた */
const healthy = () => hours(-24, 0).map((h) => reconciled(h, "ok"));
const at = (hour: number) => DEPLOYED + hour * HOUR;

describe("配った後の見張り", () => {
  it("別の Worker が受け持つリポジトリの失敗は、数えない", async () => {
    const registered = [REPO, "their/app"].map((repository) =>
      env.DB.prepare(
        "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES (?, 'live', '{}', 0)",
      ).bind(repository),
    );
    const failures = hours(1, 4).map((h) => reconciled(h, "failed", "their/app"));
    await env.DB.batch([...registered, ...healthy(), ...failures]);
    const t = setup();
    await watchDeploy(t.env, at(4), (repository) => Promise.resolve(repository === "their/app"));
    expect(t.sent).toEqual([]);
    await watchDeploy(t.env, at(4));
    expect(t.sent, "受け持つなら知らせる").toHaveLength(1);
  });

  it("突き合わせが 3 時間続けて落ちたら 1 度だけ知らせ、次の版では新しく見張る", async () => {
    await env.DB.batch([...healthy(), ...hours(1, 5).map((h) => reconciled(h, "failed"))]);
    const v2 = setup();
    await watchDeploy(v2.env, at(1));
    await watchDeploy(v2.env, at(2));
    expect(v2.sent, "2 回の失敗では知らせない").toEqual([]);
    await watchDeploy(v2.env, at(3));
    await watchDeploy(v2.env, at(4));
    expect(v2.sent).toEqual([
      {
        kind: "deploy",
        id: `deploy:v2:${DEPLOYED}`,
        sha: "b".repeat(40),
        deployedAt: DEPLOYED,
        baselineDays: 7,
        worsened: [
          { check: "reconcile", before: { total: 25, bad: 0 }, after: { total: 3, bad: 3 } },
        ],
      },
    ]);
    const v1 = setup("v1");
    await watchDeploy(v1.env, at(4.5));
    expect(v1.sent, "戻した直後は、前の版の失敗を数えない").toEqual([]);
    expect(await env.DB.prepare("SELECT * FROM deploy_watches").all()).toMatchObject({
      results: [{ version: "v1", deployed_at: at(4), notified_at: null }],
    });
  });

  it("版が変わるたびに、commit と手順書の指紋を付けて記録を 1 行ずつ足す", async () => {
    await watchDeploy(setup("v1").env, at(1));
    await watchDeploy(setup("v1").env, at(2));
    await watchDeploy(setup("v2", { GIT_SHA: "" }).env, at(3));
    await watchDeploy(setup("v1").env, at(4));
    const { results } = await env.DB.prepare("SELECT * FROM deploys ORDER BY deployed_at").all();
    const guides = results[0]?.["guides"];
    expect(guides).toMatch(/^[0-9a-f]{16}$/u);
    const sha = "b".repeat(40);
    const mine = env.WORKER_PUBLIC_URL;
    expect(results).toEqual([
      { worker: mine, deployed_at: DEPLOYED, version: "v1", sha, guides },
      { worker: mine, deployed_at: at(2), version: "v2", sha: null, guides },
      { worker: mine, deployed_at: at(3), version: "v1", sha, guides },
    ]);
  });

  it("手順書の指紋は、仕事・相談・起動の前の手順のどれが変わっても替わる", async () => {
    await watchDeploy(setup().env, at(1));
    const text = JSON.stringify([JOB_GUIDES, CONSULT_GUIDE, ENTRY_GUIDE]);
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    expect(await env.DB.prepare("SELECT guides FROM deploys").first("guides")).toBe(
      new Uint8Array(hash).toHex().slice(0, 16),
    );
  });

  it("起動・ラベル・渡せなかった出来事を、それぞれ配る前と比べる。429 と結果待ちは数えない", async () => {
    await env.DB.batch([
      ...healthy(),
      ...hours(1, 6).flatMap((n) => [fired(n, at(-n), "fired"), labeled(n, at(-n), "written")]),
      ...hours(1, 3).flatMap((n) => [
        fired(n, at(n), "fatal"),
        labeled(n, at(n), "gave-up"),
        boxed(at(n)),
        fired(10 + n, at(n), "rate-limited"),
        fired(20 + n, at(n), null),
        labeled(10 + n, at(n), "stale"),
        // 2 度めで通った起動は、失敗に数えない
        fired(30 + n, at(n), "error"),
        fired(30 + n, at(n) + 60_000, "fired"),
      ]),
    ]);
    const t = setup();
    await watchDeploy(t.env, at(4));
    expect(t.sent[0]?.worsened).toEqual([
      { check: "fire", before: { total: 6, bad: 0 }, after: { total: 6, bad: 3 } },
      { check: "inbox", before: { total: 0, bad: 0 }, after: { total: 3, bad: 3 } },
      { check: "label", before: { total: 6, bad: 0 }, after: { total: 3, bad: 3 } },
    ]);
  });

  it("前から失敗していた・見ていないリポジトリだけが失敗したなら知らせない", async () => {
    await env.DB.batch([
      ...hours(-24, 4).map((h) => reconciled(h, "skipped")),
      ...hours(1, 4).map((h) => reconciled(h, "failed", "another/repo")),
    ]);
    const t = setup();
    await watchDeploy(t.env, at(4));
    expect(t.sent).toEqual([]);
  });

  it("D1 を共有する別の Worker がトークン無しで飛ばした行が並んでも、通った行があれば成功と数える", async () => {
    await env.DB.batch(
      hours(-24, 4).flatMap((h) => [reconciled(h, "ok"), reconciled(h, "skipped")]),
    );
    const t = setup();
    await watchDeploy(t.env, at(4));
    expect(t.sent).toEqual([]);
  });

  it("配って 24 時間が過ぎた後の失敗は、知らせない", async () => {
    await env.DB.batch([...healthy(), ...hours(20, 28).map((h) => reconciled(h, "failed"))]);
    const t = setup();
    await watchDeploy(t.env, at(25));
    expect(t.sent).toEqual([]);
  });

  it("キューに渡せなければ印を付けず、次の回に渡し直す", async () => {
    await env.DB.batch([...healthy(), ...hours(1, 4).map((h) => reconciled(h, "failed"))]);
    const t = setup();
    t.send.mockRejectedValueOnce(new Error("キューに渡せない（試験）"));
    await expect(watchDeploy(t.env, at(3))).rejects.toThrow("キューに渡せない");
    await watchDeploy(t.env, at(4));
    expect(t.sent).toHaveLength(1);
  });

  it("環境変数のリポジトリが影でも、live の台帳のリポジトリの設定で送る", async () => {
    await env.DB.prepare(
      "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES ('z/live', 'live', '{}', 0)",
    ).run();
    await env.DB.batch([...healthy(), ...hours(1, 3).map((h) => reconciled(h, "failed"))]);
    const t = setup("v2", { DIRECTOR_MODE: "shadow" });
    await watchDeploy(t.env, at(3));
    expect(t.sent, "受け手が live の設定で受けるよう、リポジトリの印が付く").toMatchObject([
      { kind: "deploy", repository: "z/live" },
    ]);
  });
});

describe("配布元のリポジトリに Issue を作る", () => {
  /** 配布元のリポジトリを見ている Worker。綴りの大文字と小文字は、GitHub と同じに区別しない */
  function source(version = "v2", over: Record<string, unknown> = {}) {
    const asked: DeployIssueRequest[] = [];
    const sendBatch = vi.fn((messages: { body: DeployIssueRequest }[]) => {
      asked.push(...messages.map((m) => m.body));
      return Promise.resolve();
    });
    const GITHUB_REPOSITORY = SOURCE_REPOSITORY.toUpperCase();
    return {
      asked,
      sendBatch,
      ...setup(version, { GITHUB_REPOSITORY, GITHUB_SYNC_QUEUE: { sendBatch }, ...over }),
    };
  }
  const failing = (from = 1, to = 5) =>
    env.DB.batch([
      ...hours(-24, 0).map((h) => reconciled(h, "ok", SOURCE_REPOSITORY.toUpperCase())),
      ...hours(from, to).map((h) => reconciled(h, "failed", SOURCE_REPOSITORY.toUpperCase())),
    ]);

  let seq = 0;
  async function receive(f: Factory, asked: readonly DeployIssueRequest[]) {
    for (const body of asked) {
      const batch = createMessageBatch(GITHUB_SYNC_QUEUE_NAME, [
        { id: `watch-${++seq}`, timestamp: new Date(), body, attempts: 1 },
      ]);
      await handleGithubSyncBatch(batch, f.workerEnv(), {
        fetch: f.github.fetch,
        director: f.stub,
      });
      expect((await getQueueResult(batch, createExecutionContext())).explicitAcks).toHaveLength(1);
    }
  }

  it("Slack のトークンが無くても 1 つ作り、同じ版でも、開いている間の次の版でも重ねない", async () => {
    await failing(1, 12);
    await watchDeploy(source("v1", { GIT_SHA: "a".repeat(40) }).env, at(-1));
    const over = { SLACK_BOT_TOKEN: undefined, SLACK_DIGEST_CHANNEL: undefined };
    const v2 = source("v2", over);
    await watchDeploy(v2.env, at(4));
    await watchDeploy(v2.env, at(5));
    expect(v2.asked, "同じ版では 1 度だけ頼む").toHaveLength(1);
    expect(v2.asked[0]?.body).toContain(`/compare/${"a".repeat(40)}..${"b".repeat(40)}`);

    const v3 = source("v3", over);
    await watchDeploy(v3.env, at(6));
    await watchDeploy(v3.env, at(10));
    expect(v3.asked, "次の版でも悪くなった").toHaveLength(1);

    const f = await Factory.create("live");
    await receive(f, [...v2.asked, ...v3.asked]);
    expect(f.github.created).toMatchObject([{ title: v2.asked[0]?.title }]);
  });

  it.each<Mode>(["shadow", "paused"])("%s では作らない", async (mode) => {
    await failing();
    const t = source("v2", { DIRECTOR_MODE: mode });
    await watchDeploy(t.env, at(4));
    const f = await Factory.create(mode);
    await receive(f, t.asked);
    expect(f.github.writes).toEqual([]);
  });

  it("配布元を見ていなければ、Issue は頼まずに記録へ出し、Slack の知らせは出す", async () => {
    const warns = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await env.DB.batch([...healthy(), ...hours(1, 4).map((h) => reconciled(h, "failed"))]);
    const t = source("v2", { GITHUB_REPOSITORY: REPO });
    await watchDeploy(t.env, at(4));
    expect(t.asked).toEqual([]);
    expect(t.sent).toHaveLength(1);
    expect(warns).toHaveBeenCalledWith(expect.stringContaining("配布元"), t.sent[0]?.id);
  });

  it("Issue の頼みを積めなくても Slack には渡して終え、次の回に両方を渡し直す", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await failing();
    const t = source();
    t.sendBatch.mockRejectedValueOnce(new Error("積めない（試験）"));
    await watchDeploy(t.env, at(3));
    expect([t.sent.length, t.asked.length]).toEqual([1, 0]);
    expect(errors).toHaveBeenCalledOnce();
    await watchDeploy(t.env, at(4));
    await watchDeploy(t.env, at(5));
    expect([t.sent.length, t.asked.length], "渡せた後は渡さない").toEqual([2, 1]);
    expect(t.sent[1]?.id, "Slack の受け手が 2 通めを捨てられる").toBe(t.sent[0]?.id);
  });

  it("Slack に渡せなくても、Issue は頼む", async () => {
    await failing();
    const t = source();
    t.send.mockRejectedValueOnce(new Error("キューに渡せない（試験）"));
    await expect(watchDeploy(t.env, at(4))).rejects.toThrow("キューに渡せない");
    expect(t.asked).toHaveLength(1);
  });

  it("失敗したリポジトリの名前・Worker の URL・秘密の値は、頼みに入らない", async () => {
    await env.DB.prepare(
      "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES ('secret-owner/secret-app', 'live', '{}', 0)",
    ).run();
    await failing(1, 0);
    await env.DB.batch(hours(1, 4).map((h) => reconciled(h, "failed", "secret-owner/secret-app")));
    const t = source();
    await watchDeploy(t.env, at(4));
    expect(t.asked).toHaveLength(1);
    const text = JSON.stringify(t.asked);
    for (const hidden of ["secret-", new URL(env.WORKER_PUBLIC_URL).host, "xoxb-", CHANNEL]) {
      expect(text).not.toContain(hidden);
    }
  });
});

describe("Slack に出す", () => {
  const notice: DeployNotice = {
    kind: "deploy",
    id: "deploy:v2:1",
    sha: null,
    deployedAt: DEPLOYED,
    baselineDays: 7,
    worsened: [{ check: "reconcile", before: { total: 25, bad: 0 }, after: { total: 3, bad: 3 } }],
  };
  const deliver = async (slackEnv: Env) => {
    const posts: { channel: string; text: string }[] = [];
    const batch = createMessageBatch(SLACK_QUEUE_NAME, [
      { id: crypto.randomUUID(), timestamp: new Date(), attempts: 1, body: notice },
    ]);
    await handleSlackBatch(batch, slackEnv as unknown as SlackEnv, {
      fetch: (_, init) => {
        posts.push(JSON.parse(String(init?.body)) as { channel: string; text: string });
        return Promise.resolve(Response.json({ ok: true, channel: CHANNEL, ts: "1.0" }));
      },
    });
    const result = await getQueueResult(batch, createExecutionContext());
    expect(result.explicitAcks).toHaveLength(1);
    return posts;
  };
  const rows = async () =>
    (await env.DB.prepare("SELECT kind, reason, count, result, detail FROM slack_notices").all())
      .results;

  it("まとめのチャンネルに 1 通だけ送り、理由を付けて残す", async () => {
    const t = setup();
    const posts = await deliver(t.env);
    expect(posts).toMatchObject([{ channel: CHANNEL }]);
    expect(posts[0]?.text).toContain("3 件のうち 3 件が失敗（配る前の 7 日は 25 件のうち 0 件）");
    expect(await deliver(t.env), "同じ知らせが 2 度届いても送らない").toEqual([]);
    expect(await rows()).toEqual([
      { kind: "digest", reason: "deploy", count: 1, result: "sent", detail: null },
    ]);
  });

  it("影なら送らず、送らなかったことを残す", async () => {
    expect(await deliver(setup("v2", { DIRECTOR_MODE: "shadow" }).env)).toEqual([]);
    expect(await rows()).toEqual([
      { kind: "digest", reason: "deploy", count: 1, result: "skipped", detail: "not-live" },
    ]);
  });
});

describe("毎時の仕事の中で", () => {
  const controller = () =>
    createScheduledController({ scheduledTime: new Date(), cron: "0 * * * *" });

  it("今の版を残す", async () => {
    await worker.scheduled(controller(), env);
    expect(await env.DB.prepare("SELECT worker, version FROM deploy_watches").first()).toEqual({
      worker: env.WORKER_PUBLIC_URL,
      version: env.CF_VERSION_METADATA.id,
    });
  });

  it("表がまだ無くても、突き合わせの記録は残して終える", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const DB = new Proxy(env.DB, {
      get: (target, key) =>
        key === "prepare"
          ? (query: string) =>
              target.prepare(query.replaceAll("deploy_watches", "deploy_watches_missing"))
          : Reflect.get(target, key).bind(target),
    });
    await worker.scheduled(controller(), { ...env, DB } as unknown as Env);
    expect(errors).toHaveBeenCalledWith("配った後の見張りができませんでした", expect.any(Error));
    expect(await env.DB.prepare("SELECT status FROM reconcile_runs").first()).toEqual({
      status: "skipped",
    });
  });
});
