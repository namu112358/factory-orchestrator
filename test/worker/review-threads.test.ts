import { runInDurableObject } from "cloudflare:test";
/**
 * 判定の要るレビューのスレッドを見つけて D1 に残す。受け口から写しのキュー・受け手・偽の GitHub まで通して確かめる。値はすべて作り物。
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import counts from "../../queries/review-threads.sql?raw";
import type { Director } from "../../src/director/director.ts";
import { REVIEW_THREADS_DELAY_SECONDS } from "../../src/github/core/review-threads-request.ts";
import { Factory, type Mode } from "./support/factory.ts";
import { FAKE_REPOSITORY } from "./support/fake-github.ts";
import { MIN } from "./support/inputs.ts";
import { clearRecords } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const PR = 41;
const HEAD = "a1".repeat(20);
const NEXT = "b2".repeat(20);

type Queued = { kind: string; pr: number; batch: string };
type Comment = { id: number; login: string; type?: string; at: number };
type Thread = { id: string; comments: Comment[]; resolved?: boolean };

const run = (name: string, slug: string, conclusion = "success") => ({
  id: 1,
  name,
  status: "completed",
  conclusion,
  app: { slug },
});
const PASSED = [
  run("check", "github-actions"),
  run("pr-title", "github-actions"),
  run("pullfrog-approval", "pullfrog"),
];

/** スレッドとチェックと権限だけの偽の GitHub。ほかの口は、もとの偽の GitHub に渡す */
class ThreadGithub {
  head = HEAD;
  threads: Thread[] = [];
  pull: object = {};
  checks: object[] = PASSED;
  writers = new Set(["dev-a"]);
  /** 1 ページのスレッドの数 */
  pageSize = 50;
  failures = 0;
  permissionStatus = 200;
  graphqlCalls = 0;
  onPage = (): void => undefined;

  async answer(path: string, request: Request): Promise<Response | null> {
    if (path === "/graphql") return this.graphql(await request.json());
    if (path === `/commits/${this.head}/check-runs`)
      return Response.json({ check_runs: this.checks });
    const asked = /^\/collaborators\/([^/]+)\/permission$/u.exec(path);
    if (!asked) return null;
    if (this.permissionStatus !== 200) return new Response(null, { status: this.permissionStatus });
    return Response.json({ permission: this.writers.has(asked[1]) ? "write" : "read" });
  }

  private graphql({ variables }: { variables: { after: string | null } }): Response {
    this.graphqlCalls++;
    if (this.failures > 0) {
      this.failures--;
      return new Response(null, { status: 502 });
    }
    const from = Number(variables.after ?? 0);
    const to = from + this.pageSize;
    const pullRequest = {
      state: "OPEN",
      isDraft: false,
      isCrossRepository: false,
      title: "題",
      body: "本文",
      baseRefOid: "c3".repeat(20),
      headRefName: "topic",
      headRefOid: this.head,
      author: { type: "User", login: "dev-a" },
      ...this.pull,
      reviewThreads: {
        pageInfo: { hasNextPage: to < this.threads.length, endCursor: String(to) },
        nodes: this.threads.slice(from, to).map((t) => ({
          id: t.id,
          isResolved: t.resolved ?? false,
          isOutdated: false,
          path: "src/a.ts",
          line: 3,
          diffSide: "RIGHT",
          comments: {
            pageInfo: { hasNextPage: false },
            nodes: t.comments.map((c) => ({
              fullDatabaseId: String(c.id),
              createdAt: new Date(c.at).toISOString(),
              lastEditedAt: null,
              url: "https://github.test/r",
              body: "残さない文",
              author: { type: c.type ?? "User", login: c.login },
            })),
          },
        })),
      },
    };
    this.onPage();
    return Response.json({ data: { repository: { pullRequest } } });
  }
}

async function setUp(mode: Mode = "live", judge: string | undefined = "true") {
  const f = await Factory.create(mode);
  if (judge !== undefined) f.extraVars = { REVIEW_THREAD_JUDGE: judge };
  const github = new ThreadGithub();
  const rest = f.github.fetch;
  f.github.fetch = async (input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname.replace(/^\/repos\/[^/]+\/[^/]+/u, "");
    return (await github.answer(path, request.clone())) ?? rest(request);
  };
  await f.attach();
  return { f, github };
}

const finding = (id: number, login = "pullfrog", type = "Bot"): Comment => ({
  id,
  login,
  type,
  at: Date.now() - 60 * MIN,
});
const reply = (id: number, login = "dev-a", type = "User"): Comment => ({
  id,
  login,
  type,
  at: Date.now(),
});

const pull = () => ({
  number: PR,
  state: "open",
  head: { ref: "topic", sha: HEAD, repo: { full_name: FAKE_REPOSITORY } },
  base: { ref: "main", repo: { full_name: FAKE_REPOSITORY } },
});

async function send(f: Factory, event: string, payload: object): Promise<void> {
  const response = await f.webhook({ event, payload: { ...payload, sender: { login: "dev-a" } } });
  expect(response.status).toBe(200);
}
const replied = (f: Factory) =>
  send(f, "pull_request_review", {
    action: "submitted",
    pull_request: pull(),
    review: { id: 5, state: "commented", body: null, user: { login: "dev-a", type: "User" } },
  });
const pushed = (f: Factory) =>
  send(f, "pull_request", { action: "synchronize", pull_request: pull() });
const passed = (f: Factory) =>
  send(f, "check_run", {
    action: "completed",
    check_run: { ...run("check", "github-actions"), head_sha: HEAD, pull_requests: [pull()] },
  });

async function settle(f: Factory, seconds = REVIEW_THREADS_DELAY_SECONDS): Promise<void> {
  await f.advance(seconds * 1000);
  await f.pump();
}

const rows = async () =>
  (
    await env.DB.prepare(
      "SELECT thread, sha, last_reply, round FROM review_thread_targets ORDER BY found_at, thread",
    ).all()
  ).results;

describe("判定の要るスレッドを残す", () => {
  it("返信から少し待ち、そのときの頭の commit で残す。文は残さない", async () => {
    const { f, github } = await setUp();
    github.threads = [{ id: "t1", comments: [finding(1), reply(2)] }];
    await replied(f);
    await settle(f, REVIEW_THREADS_DELAY_SECONDS - 60);
    expect(await rows()).toEqual([]);

    github.head = NEXT;
    await settle(f, 60);
    const all = await env.DB.prepare("SELECT * FROM review_thread_targets").all();
    expect(all.results).toEqual([
      {
        repository: FAKE_REPOSITORY,
        thread: "t1",
        sha: NEXT,
        last_reply: 2,
        pr: PR,
        round: 1,
        state: "asked",
        batch: expect.any(String),
        verdict: null,
        failure: null,
        judged_by: null,
        post: null,
        post_id: null,
        posted: null,
        post_until: null,
        found_at: f.now,
        updated_at: f.now,
      },
    ]);
  });

  it("返信の無いスレッドは、後から検査が通ったときに残し、2 度入れない", async () => {
    const { f, github } = await setUp();
    github.threads = [{ id: "t1", comments: [finding(1, "dev-b", "User")] }];
    github.checks = [run("check", "github-actions", "failure")];
    await pushed(f);
    await settle(f);
    expect(await rows()).toEqual([]);

    github.checks = PASSED;
    for (let i = 0; i < 2; i++) {
      await passed(f);
      await settle(f);
    }
    expect(await rows()).toEqual([{ thread: "t1", sha: HEAD, last_reply: 0, round: 1 }]);
  });

  it("設定に無いチェックが落ちていても流れていても、対象にする", async () => {
    for (const conclusion of ["failure", null]) {
      await clearRecords();
      const { f, github } = await setUp();
      github.threads = [{ id: "t1", comments: [finding(1, "dev-b", "User")] }];
      const scan = { ...run("scan", "extra-app"), conclusion };
      github.checks = [...PASSED, conclusion === null ? { ...scan, status: "in_progress" } : scan];
      await pushed(f);
      await settle(f);
      expect(await rows(), String(conclusion)).toHaveLength(1);
    }
  });

  it("push か新しい返信があれば、次の回として残す。App の返信だけでは残さない", async () => {
    const { f, github } = await setUp();
    const comments = [finding(1), reply(2)];
    github.threads = [{ id: "t1", comments }];
    await replied(f);
    await settle(f);
    comments.push(reply(3, "n-factory-orchestrator", "Bot"));
    await replied(f);
    await settle(f);
    expect(await rows()).toHaveLength(1);

    comments.push(reply(4));
    await replied(f);
    await settle(f);
    github.head = NEXT;
    await pushed(f);
    await settle(f);
    expect(await rows()).toEqual([
      { thread: "t1", sha: HEAD, last_reply: 2, round: 1 },
      { thread: "t1", sha: HEAD, last_reply: 4, round: 2 },
      { thread: "t1", sha: NEXT, last_reply: 4, round: 3 },
    ]);
  });

  it("書き込みの権限の無い人の返信では残さない", async () => {
    const { f, github } = await setUp();
    github.checks = [];
    github.threads = [{ id: "t1", comments: [finding(1), reply(2, "stranger")] }];
    await replied(f);
    await settle(f);
    expect(await rows()).toEqual([]);
  });

  it("このリポジトリに付くはずの門のチェックが無い間は、通ったと読まない", async () => {
    const { f, github } = await setUp();
    github.threads = [{ id: "t1", comments: [finding(1)] }];
    const known = await runInDurableObject(f.stub, (director: Director, state) => {
      const sql = "INSERT INTO plan_gates (name, seen_at) VALUES ('issue-link', ?)";
      state.storage.sql.exec(sql, f.now);
      return director.knownGates();
    });
    expect(known).toEqual(["issue-link"]);
    await passed(f);
    await settle(f);
    expect(await rows()).toEqual([]);

    github.checks = [...PASSED, run("issue-link", "github-actions")];
    await passed(f);
    await settle(f);
    expect(await rows()).toHaveLength(1);
  });

  it("次のページのスレッドも読む。読む間に頭が替わったら、新しい頭で読み直す", async () => {
    const { f, github } = await setUp();
    github.pageSize = 1;
    github.threads = ["t1", "t2"].map((id, i) => ({ id, comments: [finding(i + 1)] }));
    github.onPage = () => {
      github.head = NEXT;
    };
    await pushed(f);
    await settle(f);
    expect(await rows()).toEqual([]);
    await settle(f);
    expect(await rows()).toEqual([
      { thread: "t1", sha: NEXT, last_reply: 0, round: 1 },
      { thread: "t2", sha: NEXT, last_reply: 0, round: 1 },
    ]);
  });

  it("GitHub が一時的に答えない・権限を聞けないときは、受け直す", async () => {
    const { f, github } = await setUp();
    github.threads = [{ id: "t1", comments: [finding(1), reply(2)] }];
    github.failures = 1;
    github.permissionStatus = 502;
    await replied(f);
    await settle(f);
    await settle(f);
    expect(await rows()).toEqual([]);
    github.permissionStatus = 200;
    await settle(f, 3600);
    expect(await rows()).toHaveLength(1);
  });

  it("列の試しの PR と fork の PR では残さない", async () => {
    const { f, github } = await setUp();
    github.threads = [{ id: "t1", comments: [finding(1)] }];
    for (const over of [
      { isCrossRepository: true },
      { headRefName: "mergify/merge-queue/x", author: { type: "Bot", login: "mergify" } },
    ]) {
      github.pull = over;
      await pushed(f);
      await settle(f);
    }
    expect(github.graphqlCalls).toBe(2);
    expect(await rows()).toEqual([]);
  });
});

describe("判定を頼む", () => {
  const asked = (f: Factory) => f.labelRequests as Queued[];
  const states = async () =>
    (
      await env.DB.prepare(
        "SELECT thread, sha, state, batch FROM review_thread_targets ORDER BY thread, found_at",
      ).all()
    ).results;

  it("1 つの PR の対象をまとめて 1 つ頼み、頼んだ対象は 2 度頼まない", async () => {
    const { f, github } = await setUp();
    github.threads = [
      { id: "t1", comments: [finding(1), reply(2)] },
      { id: "t2", comments: [finding(3)] },
    ];
    for (let i = 0; i < 2; i++) {
      await passed(f);
      await settle(f);
    }
    expect(asked(f)).toEqual([{ kind: "thread-judge", pr: PR, batch: expect.any(String) }]);
    const batch = asked(f)[0]?.batch;
    expect(await states()).toMatchObject([
      { thread: "t1", state: "asked", batch },
      { thread: "t2", state: "asked", batch },
    ]);
  });

  it("積めなかった対象は、次のきっかけで頼み直す。頭が替わっていれば、前の組は判定しない", async () => {
    const { f, github } = await setUp();
    github.threads = [{ id: "t1", comments: [finding(1)] }];
    const { labelRequests } = f;
    const push = labelRequests.push.bind(labelRequests);
    labelRequests.push = () => {
      throw new Error("積めない（試験）");
    };
    await passed(f);
    await settle(f);
    expect(await states()).toMatchObject([{ state: "found" }]);

    labelRequests.push = push;
    await passed(f);
    await settle(f);
    expect(asked(f)).toHaveLength(1);
    await env.DB.exec("UPDATE review_thread_targets SET state = 'found', batch = NULL");
    github.head = NEXT;
    await pushed(f);
    await settle(f);
    expect(await states()).toMatchObject([
      { sha: HEAD, state: "moved" },
      { sha: NEXT, state: "asked" },
    ]);
  });

  it("判定の前に閉じ、開き直されたスレッドは、同じ頭の commit でも頼み直す。判定したものは頼まない", async () => {
    const { f, github } = await setUp();
    github.threads = [{ id: "t1", comments: [finding(1)] }];
    await passed(f);
    await settle(f);
    for (const [state, count] of [
      ["moved", 2],
      ["judged", 2],
      ["undecided", 2],
    ] as const) {
      await env.DB.prepare("UPDATE review_thread_targets SET state = ?").bind(state).run();
      await passed(f);
      await settle(f);
      expect(asked(f)).toHaveLength(count);
    }
  });

  it("頼んだまま 6 時間終わらない対象は、次のきっかけで頼み直す", async () => {
    const { f, github } = await setUp();
    github.threads = [{ id: "t1", comments: [finding(1)] }];
    await passed(f);
    await settle(f);
    await settle(f, 6 * 3600);
    await passed(f);
    await settle(f);
    expect(asked(f)).toHaveLength(2);
    expect(await states()).toMatchObject([{ state: "asked", batch: asked(f)[1]?.batch }]);

    // 書く頼みが失われたものも、判定からやり直す
    await env.DB.exec("UPDATE review_thread_targets SET state = 'judged', post = 'waiting'");
    await settle(f, 6 * 3600);
    await passed(f);
    await settle(f);
    expect(asked(f)).toHaveLength(3);

    // 失われた後に頭が替わったら、前の組を「答えを待っている」のまま残さない
    await settle(f, 6 * 3600);
    github.head = NEXT;
    await pushed(f);
    await settle(f);
    expect(await states()).toMatchObject([
      { sha: HEAD, state: "moved" },
      { sha: NEXT, state: "asked" },
    ]);
  });
});

describe("入れ切り", () => {
  const found = async (mode: Mode, judge?: string) => {
    const { f, github } = await setUp(mode, judge);
    if (judge === undefined) f.extraVars = {};
    github.threads = [{ id: "t1", comments: [finding(1)] }];
    await pushed(f);
    await settle(f);
    return { calls: github.graphqlCalls, rows: (await rows()).length };
  };

  it("影でも記録する", async () => {
    expect(await found("shadow", "true")).toEqual({ calls: 1, rows: 1 });
  });

  it("止め札・切（既定）では、GitHub も読まない", async () => {
    expect(await found("paused", "true")).toEqual({ calls: 0, rows: 0 });
    expect(await found("live", "false")).toEqual({ calls: 0, rows: 0 });
    expect(await found("live")).toEqual({ calls: 0, rows: 0 });
  });

  it("積んだ後に切ったら、残さない", async () => {
    const { f, github } = await setUp();
    github.threads = [{ id: "t1", comments: [finding(1)] }];
    await pushed(f);
    f.extraVars = {};
    await settle(f);
    expect(github.graphqlCalls).toBe(0);
  });
});

it("review-threads.sql: 日ごとに、対象の数と、聞く回数の目安を数える", async () => {
  const { f, github } = await setUp();
  github.threads = [
    { id: "t1", comments: [finding(1), reply(2)] },
    { id: "t2", comments: [finding(3)] },
  ];
  await replied(f);
  await settle(f);
  github.head = NEXT;
  await pushed(f);
  await settle(f);
  const { results } = await env.DB.prepare(counts).all();
  expect(results).toEqual([
    {
      repository: FAKE_REPOSITORY,
      day: "2031-01-06",
      targets: 4,
      threads: 2,
      pulls: 1,
      asks: 2,
      unreplied: 2,
      repeated: 2,
    },
  ]);
});
