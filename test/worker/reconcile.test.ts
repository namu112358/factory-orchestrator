/**
 * 毎時の突き合わせ（src/reconcile/reconcile.ts）と、受け箱の渡し直し（src/ingest/forward.ts）。
 * 突き合わせは開いている Issue の一覧だけを読み、合図か自動で付けるラベルがある Issue と台帳の Issue を、オーケストレーターの見直しに積む。
 * 見直しの中身（今の姿を読んで決める）は test/worker/plan-engine.test.ts で確かめる。
 */
import { createScheduledController } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MAX_FORWARD_ATTEMPTS } from "../../src/d1/core/retry.ts";
import { promiseOf } from "../../src/flow/core/promise.ts";
import { GITHUB_API_VERSION } from "../../src/github/api.ts";
import { MAIN_CI_LABEL, mainCiMarker, markedSha } from "../../src/github/core/main-ci-request.ts";
import { parentCloseComment } from "../../src/github/core/parent-issue.ts";
import worker from "../../src/index.ts";
import { forwardPending } from "../../src/ingest/forward.ts";
import { MAX_BLOCKER_READS } from "../../src/reconcile/blockers.ts";
import { NET_LIMIT } from "../../src/reconcile/core/reconcile.ts";
import {
  MAX_ISSUE_PAGES,
  type ReconcileResult,
  recordReconcile,
  runReconcile,
  sweepIssues,
} from "../../src/reconcile/reconcile.ts";
import { Factory } from "./support/factory.ts";
import { FAKE_REPOSITORY } from "./support/fake-github.ts";
import { HOUR, issueLabel } from "./support/inputs.ts";
import { GO, label, start } from "./support/plan-flow.ts";
import { clearRecords, count, rows } from "./support/records.ts";

const NO_FORWARD = { forwarded: 0, failed: 0, skipped: 0, more: false };

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

type Row = { number: number; labels?: { name: string }[]; title?: string; pull_request?: object };
/** 開いている Issue の一覧の 1 行（題は作り物） */
const issueRow = (n: number, labels: string[] = []): Row => ({
  number: n,
  labels: labels.map((name) => ({ name })),
  title: `題 ${n}`,
});

/** 土台のブランチの頭の commit のチェックを読むパス（毎時の突き合わせが、一覧の後に 1 回読む） */
const MAIN_CHECKS = `/repos/${FAKE_REPOSITORY}/commits/main/check-runs?per_page=100`;

/**
 * 一覧のページごとの答えを返す偽の GitHub。外へは出ない。呼ばれた URL（パスと問い）を残す。土台のチェックは空で答える
 */
function pagedGithub(page: (n: number) => Response | Promise<Response>) {
  const calls: string[] = [];
  const fetcher = ((input: RequestInfo | URL) =>
    promiseOf(() => {
      const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
      calls.push(`${url.pathname}${url.search}`);
      if (url.pathname.endsWith("/check-runs")) return Response.json({ check_runs: [] });
      return page(Number(url.searchParams.get("page") ?? 1));
    })) as typeof fetch;
  return { fetcher, calls };
}

/** 台帳に、ラベルが外れても見直しに積む Issue を 1 つ作る（実装中の回がある） */
async function ledgerIssue(f: Factory, issue: number): Promise<void> {
  await start(f, issue);
  // 人が画面でラベルを全部外した（Webhook は届かなかった）。一覧からは積まれない
  f.github.labels.set(issue, new Set());
}

/** オーケストレーターの見直しの答えに出てくる Issue の番号 */
const planned = async (f: Factory) => (await f.stub.planSnapshot()).map((v) => v.issue);

describe("見直しに積む Issue（sweepIssues）", () => {
  it("合図のラベル（next:refine・next:implement）か自動で付けるラベル（state:working・state:needs-*）がある Issue と、PLAN_AUTO_REFINE が true なら自動のリファインメントで拾う Issue だけ", () => {
    expect(
      sweepIssues([
        { issue: 1, labels: ["next:refine"] },
        { issue: 2, labels: ["next:implement"] },
        { issue: 3, labels: ["next:human"] },
        { issue: 4, labels: ["status:ready", "implement:auto"] },
        { issue: 5, labels: ["state:needs-answer"] },
        { issue: 6, labels: ["state:needs-help"] },
        { issue: 7, labels: ["state:working"] },
        { issue: 8, labels: ["type:feat"] },
        { issue: 9, labels: [] },
        { issue: 10, labels: ["priority:p1"] },
        { issue: 11, labels: ["priority:p1", "risk:severe"] },
      ]),
    ).toEqual([1, 2, 5, 6, 7]);
    const auto = [
      { issue: 10, labels: ["priority:p1"] },
      { issue: 11, labels: ["priority:p1", "risk:severe"] },
      { issue: 12, labels: [] },
      { issue: 13, labels: ["type:epic"] },
      { issue: 14, labels: ["next:human"] },
    ];
    expect(sweepIssues(auto, true)).toEqual([10, 11, 12]);
  });
});

describe("毎時の突き合わせ", () => {
  it("一覧を 1 回読み、合図のラベルがある Issue と台帳の Issue を見直しに積む。積んだ Issue は見直しで起動する", async () => {
    const f = await Factory.create("live");
    await ledgerIssue(f, 2010);
    // 2011 は合図のラベルを付けた Webhook が落ちた。2012 は合図のラベルが無い
    f.github.labels.set(2011, new Set(GO));
    f.github.labels.set(2012, new Set(["type:feat"]));
    const firedBefore = f.fire.fired;

    const result = await runReconcile(f.workerEnv(), f.github.fetch);
    expect(result).toMatchObject({
      status: "ok",
      detail: null,
      apiCalls: 2,
      issues: 3,
      swept: 2,
    });
    expect(
      result.issueMeta?.map((m) => m.issue).toSorted(),
      "同じ一覧から、人待ちのまとめに使う題などを読む",
    ).toEqual([2010, 2011, 2012]);

    await f.settle();
    expect(await planned(f), "合図の無い Issue は見直さない").toEqual([2010, 2011]);
    expect(f.fire.fired - firedBefore, "2011 だけを起動する").toBe(1);
    expect(await f.planOf(2011)).toMatchObject({ run: 1 });
  });

  it("一覧の題・担当者・作った人を issueMeta に返し、PR の行は Issue として数えない", async () => {
    const f = await Factory.create("live");
    const github = pagedGithub(() =>
      Response.json([
        { ...issueRow(2021, GO), body: "本文" },
        { ...issueRow(2022), pull_request: {} },
      ]),
    );
    const result = await runReconcile(f.workerEnv(), github.fetcher);
    expect(result).toMatchObject({ status: "ok", issues: 1, swept: 1 });
    expect(result.issueMeta).toEqual([{ issue: 2021, title: "題 2021", people: [], open: true }]);
    expect(github.calls).toEqual([
      `/repos/${FAKE_REPOSITORY}/issues?state=open&per_page=100&page=1`,
      MAIN_CHECKS,
    ]);
  });

  it("一覧が 100 件ちょうどなら次のページを読み、MAX_ISSUE_PAGES ページで止める", async () => {
    const f = await Factory.create("live");
    const full = (page: number) =>
      Response.json(Array.from({ length: 100 }, (_, i) => issueRow(page * 1000 + i)));

    const two = pagedGithub((page) => (page === 1 ? full(1) : Response.json([issueRow(9999)])));
    expect(await runReconcile(f.workerEnv(), two.fetcher)).toMatchObject({
      status: "ok",
      apiCalls: 3,
      issues: 101,
      swept: 0,
    });

    const endless = pagedGithub(full);
    const result = await runReconcile(f.workerEnv(), endless.fetcher);
    expect(result).toMatchObject({
      status: "ok",
      apiCalls: MAX_ISSUE_PAGES + 1,
      issues: 100 * MAX_ISSUE_PAGES,
    });
    const pages = endless.calls.map((c) => new URL(c, "https://x").searchParams.get("page"));
    expect(pages).toEqual([...Array.from({ length: MAX_ISSUE_PAGES }, (_, i) => `${i + 1}`), null]);
  });

  it("GitHub の API が失敗した・上限に当たったら、その回を諦め、台帳の Issue だけを見直しに積む", async () => {
    const f = await Factory.create("live");
    await ledgerIssue(f, 2030);
    const cases: { status: ReconcileResult["status"]; respond: () => Response; detail: string }[] =
      [
        { status: "failed", respond: () => new Response("x", { status: 502 }), detail: "502" },
        {
          status: "rate-limited",
          respond: () =>
            new Response("x", { status: 403, headers: { "x-ratelimit-remaining": "0" } }),
          detail: "403",
        },
        { status: "failed", respond: () => new Response("x", { status: 403 }), detail: "403" },
        {
          status: "rate-limited",
          respond: () => new Response("x", { status: 429 }),
          detail: "429",
        },
        {
          status: "failed",
          respond: () => {
            throw new Error("つながらない（試験）");
          },
          detail: "届きません",
        },
      ];
    for (const c of cases) {
      const github = pagedGithub(c.respond);
      const result = await runReconcile(f.workerEnv(), github.fetcher);
      expect(result, c.detail).toMatchObject({
        status: c.status,
        apiCalls: 1,
        issues: null,
        swept: 1,
      });
      expect(result.detail).toContain(c.detail);
      expect(result.issueMeta, "読めなかった回は題を返さない").toBeUndefined();
    }
    await f.settle();
    expect(await planned(f)).toEqual([2030]);
  });

  it("2 ページめで失敗したら、1 ページめで読んだ Issue も積まない（台帳の Issue だけ）", async () => {
    const f = await Factory.create("live");
    await ledgerIssue(f, 2040);
    const github = pagedGithub((page) =>
      page === 1
        ? Response.json(Array.from({ length: 100 }, (_, i) => issueRow(4000 + i, GO)))
        : new Response("x", { status: 502 }),
    );
    const result = await runReconcile(f.workerEnv(), github.fetcher);
    expect(result).toMatchObject({ status: "failed", apiCalls: 2, issues: null, swept: 1 });
    await f.settle();
    expect(await planned(f)).toEqual([2040]);
  });

  it("200 でも答えが一覧（配列）でなければ、その回を諦め、台帳の Issue だけを積む", async () => {
    const f = await Factory.create("live");
    await ledgerIssue(f, 2050);
    const github = pagedGithub(() => Response.json({ message: "何か" }));
    const result = await runReconcile(f.workerEnv(), github.fetcher);
    expect(result).toMatchObject({ status: "failed", apiCalls: 1, issues: null, swept: 1 });
    expect(result.detail).toContain("一覧ではありません");
  });

  it("秘密の値かリポジトリの名前が無いときは、GitHub もオーケストレーターも読まずに飛ばす", async () => {
    const f = await Factory.create("live");
    const github = pagedGithub(() => Response.json([issueRow(2061, GO)]));
    const base = f.workerEnv();
    const cases = [
      { env: { ...base, GITHUB_READ_TOKEN: "" }, detail: "GITHUB_READ_TOKEN" },
      { env: { ...base, GITHUB_REPOSITORY: "" }, detail: "GITHUB_REPOSITORY" },
      { env: { ...base, GITHUB_REPOSITORY: "not-a-repository" }, detail: "GITHUB_REPOSITORY" },
    ];
    for (const c of cases) {
      const result = await runReconcile(c.env, github.fetcher);
      expect(result).toEqual({
        status: "skipped",
        detail: expect.stringContaining(c.detail),
        apiCalls: 0,
        issues: null,
      });
    }
    expect(github.calls, "GitHub を読まない").toEqual([]);
    expect(await f.alarmAt(), "見直しを積まない").toBeNull();
  });

  it("秘密の値が無いときは、Cron の入り口からも飛ばし、reconcile_runs に記録を残す", async () => {
    const controller = createScheduledController({ scheduledTime: new Date(), cron: "0 * * * *" });
    await worker.scheduled(controller, env);

    const recorded = await rows<{ status: string; detail: string; api_calls: number }>(
      "SELECT status, detail, api_calls FROM reconcile_runs",
    );
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ status: "skipped", api_calls: 0 });
    expect(recorded[0].detail).toContain("GITHUB_READ_TOKEN");
  });
});

/** D1 の github_events に、Issue の出来事を 1 つ直に書く（受け口を通さない。値は作り物） */
async function eventRow(
  issue: number,
  at: number,
  options: { repository?: string; ignored?: string | null } = {},
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO github_events (delivery_id, event, action, issue, received_at, repository, ignored)
     VALUES (?, 'issues', 'labeled', ?, ?, ?, ?)`,
  )
    .bind(
      crypto.randomUUID(),
      issue,
      at,
      options.repository ?? FAKE_REPOSITORY,
      options.ignored ?? null,
    )
    .run();
}

/** D1 の plan_shadow に、見直しの記録を 1 つ直に書く */
async function reviewRow(
  issue: number,
  at: number,
  options: { repository?: string; engine?: string | null } = {},
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO plan_shadow (id, issue, at, cause, outcome, api_calls, engine, repository)
     VALUES (?, ?, ?, 'labeled', 'ok', 1, ?, ?)`,
  )
    .bind(
      crypto.randomUUID(),
      issue,
      at,
      options.engine === undefined ? "plan" : options.engine,
      options.repository ?? FAKE_REPOSITORY,
    )
    .run();
}

/** 突き合わせの env。オーケストレーターの planSweep に渡った Issue を控える（見直しはしない） */
function sweepSpy(f: Factory) {
  const swept: number[][] = [];
  const director = {
    planSweep: (issues: readonly number[]) =>
      promiseOf(() => {
        swept.push([...issues]);
        return issues.length;
      }),
  };
  const workerEnv = {
    ...f.workerEnv(),
    DIRECTOR: { getByName: () => director } as unknown as Env["DIRECTOR"],
  };
  return { workerEnv, swept };
}

describe("管理画面の控えに渡す、親子と前提", () => {
  const API = `https://api.github.com/repos/${FAKE_REPOSITORY}`;
  const waitingRow = (n: number, blocked_by: number) => ({
    ...issueRow(n),
    issue_dependencies_summary: { blocked_by },
  });
  /** 一覧は listed、前提の一覧は Issue ごとに answer で答え、前提を読んだ Issue の番号を残す */
  const githubWith = (listed: object[], answer: (issue: number) => Response) => {
    const asked: number[] = [];
    const fetcher = ((input: RequestInfo | URL) =>
      promiseOf(() => {
        const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
        if (url.pathname.endsWith("/check-runs")) return Response.json({ check_runs: [] });
        const found = /\/issues\/(\d+)\/dependencies\/blocked_by$/u.exec(url.pathname);
        if (found === null) {
          const page = Number(url.searchParams.get("page"));
          return Response.json(listed.slice((page - 1) * 100, page * 100));
        }
        asked.push(Number(found[1]));
        return answer(Number(found[1]));
      })) as typeof fetch;
    return { fetcher, asked };
  };
  const run = async (github: ReturnType<typeof githubWith>) => {
    const f = await Factory.create("live");
    const result = await runReconcile(f.workerEnv(), github.fetcher);
    const blockers = new Map(result.issueLinks?.map((l) => [l.issue, l.blockers?.issues]));
    return { result, blockers };
  };
  const open = (number: number) => ({ number, state: "open", repository_url: API });

  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("前提のある Issue だけを 1 回ずつ読み、同じリポジトリの開いている前提だけを入れる。親子のためには読まない", async () => {
    const family = {
      parent_issue_url: `${API}/issues/9`,
      sub_issues_summary: { total: 2, completed: 1 },
    };
    const github = githubWith(
      [{ ...issueRow(1), ...family }, waitingRow(2, 2), waitingRow(3, 0)],
      () =>
        Response.json([
          open(7),
          { ...open(8), state: "closed" },
          { ...open(6), repository_url: "https://api.github.com/repos/owner/other" },
        ]),
    );
    const { result } = await run(github);
    expect(github.asked).toEqual([2]);
    expect(result).toMatchObject({ status: "ok", apiCalls: 3 });
    expect(result.issueLinks).toEqual([
      { issue: 1, parent: 9, children: { total: 2, completed: 1 }, blockers: null },
      { issue: 2, parent: null, children: null, blockers: { count: 2, issues: [7] } },
      { issue: 3, parent: null, children: null, blockers: { count: 0, issues: [] } },
    ]);
  });

  it("読む数は上限までで、番号の新しい順に読み、超えた分は分からないままにする", async () => {
    const listed = Array.from({ length: MAX_BLOCKER_READS + 2 }, (_, i) => waitingRow(i + 1, 1));
    const github = githubWith(listed, () => Response.json([open(999)]));
    const { blockers } = await run(github);
    expect(github.asked).toEqual(
      listed
        .map((r) => r.number)
        .toReversed()
        .slice(0, MAX_BLOCKER_READS),
    );
    expect([blockers.get(3), blockers.get(2), blockers.get(1)]).toEqual([[999], null, null]);
  });

  it("読めない Issue があっても残りを読み、突き合わせは続ける", async () => {
    const github = githubWith(
      [1, 2, 3].map((n) => waitingRow(n, 1)),
      (issue) => {
        if (issue === 3) return new Response("x", { status: 502 });
        return Response.json(issue === 2 ? { message: "一覧でない" } : [open(7)]);
      },
    );
    const { result, blockers } = await run(github);
    expect(result.status).toBe("ok");
    expect(blockers).toEqual(
      new Map([
        [1, [7]],
        [2, null],
        [3, null],
      ]),
    );
  });

  it("読みの残りが尽きたら、残りは読まない", async () => {
    const github = githubWith(
      [1, 2, 3].map((n) => waitingRow(n, 1)),
      (issue) => (issue === 3 ? Response.json([open(7)]) : new Response("x", { status: 429 })),
    );
    const { result, blockers } = await run(github);
    expect(github.asked).toEqual([3, 2]);
    expect(result.status).toBe("ok");
    expect(blockers).toEqual(
      new Map([
        [1, null],
        [2, null],
        [3, [7]],
      ]),
    );
  });
});

describe("毎時の突き合わせの網（Issue #202）", () => {
  it("直近 1 時間に出来事があり、その後の見直しの記録が無い Issue は、ラベルで拾われなくても planSweep に渡る", async () => {
    const f = await Factory.create("live");
    const now = Date.now();
    // 拾う: 自動で付けるラベルが無い（人が進めている）Issue の、見直されていない出来事
    await eventRow(4001, now - 10 * 60_000);
    // 拾う: 見直しの記録はあるが、その後にまた出来事がある
    await reviewRow(4002, now - 30 * 60_000);
    await eventRow(4002, now - 20 * 60_000);
    // 拾わない: 出来事の後に見直しの記録がある
    await eventRow(4003, now - 20 * 60_000);
    await reviewRow(4003, now - 19 * 60_000);
    // 拾わない: 1 時間より古い出来事
    await eventRow(4004, now - HOUR - 1);
    // 拾わない: ほかのリポジトリの出来事・ほかのリポジトリの記録は数えない
    await eventRow(4005, now - 10 * 60_000, { repository: "other/repo" });
    await eventRow(4006, now - 10 * 60_000);
    await reviewRow(4006, now - 5 * 60_000, { repository: "other/repo" });
    // 拾う: 後の記録が plan のものでない
    await eventRow(4007, now - 10 * 60_000);
    await reviewRow(4007, now - 5 * 60_000, { engine: null });
    // 拾わない: 受け口で捨てた出来事・Issue の無い出来事
    await eventRow(4008, now - 10 * 60_000, { ignored: "fork" });
    await eventRow(0, now - 10 * 60_000);
    const { workerEnv, swept } = sweepSpy(f);
    const github = pagedGithub(() =>
      Response.json([issueRow(4001, []), issueRow(4010, GO), issueRow(4003, [])]),
    );
    const result = await runReconcile(workerEnv, github.fetcher);
    expect(result).toMatchObject({ status: "ok", detail: null, swept: 5 });
    // ラベルで拾った Issue が先、網の Issue は古い出来事の順に後ろへ
    expect(swept).toEqual([[4010, 4002, 4001, 4006, 4007]]);
  });

  it("網から足す数は上限で切り、超えた分は記録して次の回へ回す", async () => {
    const f = await Factory.create("live");
    const now = Date.now();
    for (let i = 0; i < NET_LIMIT + 5; i++) await eventRow(5000 + i, now - 50 * 60_000 + i);
    const { workerEnv, swept } = sweepSpy(f);
    const result = await runReconcile(
      workerEnv,
      pagedGithub(() => Response.json([issueRow(4999, GO)])).fetcher,
    );
    expect(swept[0]?.length, "ラベルの 1 件と網の上限まで").toBe(1 + NET_LIMIT);
    expect(swept[0]?.slice(0, 3), "古い出来事から").toEqual([4999, 5000, 5001]);
    expect(swept[0]).toContain(5000 + NET_LIMIT - 1);
    expect(swept[0]).not.toContain(5000 + NET_LIMIT);
    expect(result.status).toBe("ok");
    expect(result.detail).toContain("5 件");
  });

  it("GitHub の一覧を読めなかったときも、網の Issue は渡す", async () => {
    const f = await Factory.create("live");
    await eventRow(4101, Date.now() - 60_000);
    const { workerEnv, swept } = sweepSpy(f);
    const result = await runReconcile(
      workerEnv,
      pagedGithub(() => new Response("x", { status: 502 })).fetcher,
    );
    expect(result).toMatchObject({ status: "failed", swept: 1 });
    expect(swept).toEqual([[4101]]);
  });

  it("受け口に届いたのに見直されなかった Issue を、毎時の突き合わせで見直す（端から端まで）", async () => {
    const f = await Factory.create("live");
    // 人が自動に戻した（next:implement を付けた）出来事は届いて D1 に残ったが、オーケストレーターに届かなかった
    f.directorDown = true;
    await label(f, 4201, GO);
    f.directorDown = false;
    // 受け箱の渡し直しが無い形にする（網だけで拾うことを確かめる）
    await env.DB.prepare("DELETE FROM director_inbox").run();
    // 一覧からは拾われない（ラベルを読めない一覧の答え）
    const github = pagedGithub(() => Response.json([]));
    await runReconcile(f.workerEnv(), github.fetcher);
    await f.settle();
    expect(await f.planOf(4201)).toMatchObject({ turn: "ai", run: 1 });
    expect(f.fire.fired).toBe(1);
  });
});

describe("土台のブランチの CI の落ちを Issue にする（Issue #617）", () => {
  const SHA = "c".repeat(40);
  const ciRun = (conclusion: string) => ({
    name: "check",
    status: "completed",
    conclusion,
    head_sha: SHA,
    started_at: new Date(Date.now()).toISOString(),
    details_url: "https://ci.test/runs/1",
  });
  /** 自動の書き込み（Issue を作る・閉じる） */
  const issueWrites = (f: Factory) =>
    f.github.writes.filter((w) => /\/issues(?:\/\d+)?$/u.test(w.path));

  it("落ちた main の突き合わせを 2 回流しても Issue は 1 つだけ。通った次の突き合わせで、その Issue だけを閉じる", async () => {
    const f = await Factory.create("live");
    f.github.checks.set("main", [ciRun("failure")]);
    await f.cron();
    await f.pump();
    await f.cron();
    await f.pump();

    expect(f.github.created).toHaveLength(1);
    const [made] = f.github.created;
    expect(made?.labels).toEqual([MAIN_CI_LABEL]);
    expect(made?.title).toBe("fix: main の CI が落ちている（ccccccc）");
    expect(markedSha(made?.body ?? null)).toBe(SHA);
    expect(made?.body).toContain("https://ci.test/runs/1");

    // 人が本文に印を写した Issue（ラベルは無い）は、自動で作った Issue として数えない
    f.github.labels.set(8001, new Set());
    f.github.bodies.set(8001, mainCiMarker(SHA));
    f.github.checks.set("main", [ciRun("success")]);
    await f.cron();
    await f.pump();
    expect(f.github.closed.has(made?.number ?? 0)).toBe(true);
    expect(f.github.closed.has(8001)).toBe(false);

    await f.cron();
    await f.pump();
    expect(issueWrites(f), "閉じた後は、作りも閉じもしない").toHaveLength(2);
  });

  it("リファインメントが本文を書き直して印が末尾に移っても、落ちている間は作り直さず、通ったら閉じる", async () => {
    const f = await Factory.create("live");
    f.github.checks.set("main", [ciRun("failure")]);
    await f.cron();
    await f.pump();
    const [made] = f.github.created;
    const number = made?.number ?? 0;
    f.github.bodies.set(
      number,
      [
        "## 目的",
        "",
        "CI を通す。",
        "",
        "<details>",
        "<summary>元の本文</summary>",
        "",
        made?.body,
        "",
        "</details>",
      ].join("\n"),
    );

    await f.cron();
    await f.pump();
    expect(f.github.created).toHaveLength(1);

    f.github.checks.set("main", [ciRun("success")]);
    await f.cron();
    await f.pump();
    expect(f.github.closed.has(number)).toBe(true);
  });

  it("書く前に 2 回の突き合わせが作る頼みを積んでも、受け手が開いている Issue を読み直すので 1 つだけ作る", async () => {
    const f = await Factory.create("live");
    f.github.checks.set("main", [ciRun("failure")]);
    await f.cron();
    await f.cron();
    expect(f.statusQueue).toHaveLength(2);
    await f.pump();
    expect(f.github.created).toHaveLength(1);
  });

  it("影のときは、GitHub に Issue を作らない・閉じない（頼みは受け取って捨てる）", async () => {
    const f = await Factory.create("shadow");
    f.github.checks.set("main", [ciRun("failure")]);
    await f.cron();
    expect(f.statusQueue, "頼みは積む").toHaveLength(1);
    await f.pump();
    expect(f.github.created).toEqual([]);

    f.github.labels.set(8002, new Set([MAIN_CI_LABEL]));
    f.github.bodies.set(8002, mainCiMarker(SHA));
    f.github.checks.set("main", [ciRun("success")]);
    await f.cron();
    await f.pump();
    expect(f.github.closed.has(8002)).toBe(false);
    expect(issueWrites(f)).toEqual([]);
    expect(f.statusQueue).toEqual([]);
  });

  it("土台のチェックを読めなくても、突き合わせは続け、何も積まない", async () => {
    const f = await Factory.create("live");
    const github = pagedGithub(() => Response.json([issueRow(2081, GO)]));
    const fetcher = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      return url.includes("/check-runs")
        ? Promise.resolve(new Response(null, { status: 502 }))
        : github.fetcher(input, init);
    }) as typeof fetch;
    const result = await runReconcile(f.workerEnv(), fetcher);
    expect(result).toMatchObject({ status: "ok", apiCalls: 2, issues: 1, swept: 1 });
    expect(f.statusQueue).toEqual([]);
  });
});

describe("閉じた親に開いた子があれば、親を開け直す確かめを積む（Issue #778）", () => {
  it("親を持つ開いた子から親ごとに 1 つ積み、自動で閉じた親を開け直す", async () => {
    const f = await Factory.create("live");
    f.github.defaultAssignee = null;
    const parent = 8100;
    f.github.labels.set(parent, new Set());
    f.github.close(parent);
    f.github.closeInfo.set(parent, { reason: "completed", at: Date.now() });
    f.github.addComment(parent, parentCloseComment(8101), Date.now() - 1000);
    f.github.parents.set(8101, parent);
    f.github.close(8101);
    for (const child of [8102, 8103]) {
      f.github.parents.set(child, parent);
      f.github.labels.set(child, new Set());
    }
    // 開いている親の子も積む（受け手が親を引いて、開いていれば書かない）
    f.github.labels.set(8110, new Set());
    f.github.parents.set(8111, 8110);
    f.github.labels.set(8111, new Set());

    await f.cron();
    expect(f.statusQueue.map((m) => m.body)).toEqual([
      { kind: "parent-issue-reopen", child: 8111 },
      { kind: "parent-issue-reopen", child: 8103 },
      ...[8111, 8110, 8103, 8102].map((issue) => ({ kind: "working-assignee", issue })),
    ]);
    await f.pump();
    expect(f.github.closed.has(parent)).toBe(false);
    expect(f.github.comments.get(parent)).toHaveLength(2);
    expect(f.github.writes.filter((w) => w.path.includes("/issues/8110"))).toEqual([
      { method: "POST", path: "/repos/owner/repo/issues/8110/assignees" },
    ]);
  });

  it("積めなくても、突き合わせは落とさない", async () => {
    const f = await Factory.create("live");
    f.github.labels.set(8120, new Set());
    f.github.parents.set(8121, 8120);
    f.github.labels.set(8121, new Set());
    f.queueDown = true;
    const result = await f.cron();
    expect(result.status).toBe("ok");
    expect(f.statusQueue).toEqual([]);
  });
});

describe("突き合わせの記録（recordReconcile）", () => {
  it("reconcile_runs に 1 行だけ書く（prs は NULL・fixes と records は 0）。reconcile_fixes には書かない", async () => {
    const scheduled = Date.UTC(2031, 0, 6, 10, 0, 30);
    const started = scheduled + 1_000;
    vi.setSystemTime(started + 5_000);
    const result: ReconcileResult = {
      status: "ok",
      detail: null,
      apiCalls: 2,
      issues: 150,
      swept: 4,
      issueMeta: [],
    };
    const forward = { forwarded: 3, failed: 1, skipped: 2, more: false };

    const runId = await recordReconcile(env, scheduled, started, result, forward);
    expect(await rows("SELECT * FROM reconcile_runs")).toEqual([
      expect.objectContaining({
        id: runId,
        window_at: Date.UTC(2031, 0, 6, 10),
        started_at: started,
        finished_at: started + 5_000,
        status: "ok",
        detail: null,
        api_calls: 2,
        issues: 150,
        prs: null,
        fixes: 0,
        records: 0,
        forwarded: 3,
        forward_failed: 1,
        forward_skipped: 2,
      }),
    ]);
    expect(await count("SELECT COUNT(*) AS n FROM reconcile_fixes")).toBe(0);
  });

  it("諦めた回も、状態と理由と呼んだ回数を書く（issues は NULL）", async () => {
    const f = await Factory.create("live");
    const github = pagedGithub(() => new Response("x", { status: 429 }));
    const result = await runReconcile(f.workerEnv(), github.fetcher);
    const runId = await recordReconcile(env, f.now, f.now, result, NO_FORWARD);
    expect(
      await rows(
        "SELECT status, detail, api_calls, issues, prs FROM reconcile_runs WHERE id = ?",
        runId,
      ),
    ).toEqual([
      {
        status: "rate-limited",
        detail: "GitHub の API が 429 を返しました",
        api_calls: 1,
        issues: null,
        prs: null,
      },
    ]);
  });

  it("毎時の Cron（渡し直し → 突き合わせ → 記録）で、読んだ Issue の数と渡し直した数を残す", async () => {
    const f = await Factory.create("live");
    f.github.labels.set(2071, new Set(GO));
    f.github.labels.set(2072, new Set());
    f.directorDown = true;
    expect((await f.webhook(issueLabel(2071, "next:implement", f.now))).status).toBe(500);
    f.directorDown = false;
    // 見本の出来事には担当者の欄が無い。同じ秒だと、出来事のほうを新しいとするので、突き合わせで読んだ担当者を使わない
    await f.advance(1_000);

    const result = await f.cron();
    expect(result).toMatchObject({ status: "ok", issues: 2, swept: 1 });
    expect(
      await rows("SELECT status, api_calls, issues, forwarded, forward_failed FROM reconcile_runs"),
    ).toEqual([{ status: "ok", api_calls: 2, issues: 2, forwarded: 1, forward_failed: 0 }]);
    await f.settle();
    expect(f.fire.fired, "渡し直しと突き合わせが同じ Issue でも、起動は 1 回").toBe(1);
  });
});

describe("毎時の突き合わせの既定の fetch", () => {
  it("既定の fetch を、this に依らない形で呼ぶ（Workers の fetch は、別の this で呼ぶと Illegal invocation になる）", async () => {
    const f = await Factory.create("live");
    // workerd のグローバルの fetch は、別の this（オブジェクトのプロパティとして呼ぶなど）で呼ぶと、外へ出る前に
    // 「TypeError: Illegal invocation」を投げる。本物の GitHub に出ないよう、同じ確かめをする偽の fetch に置き換える
    const calls: string[] = [];
    const versions: (string | null)[] = [];
    function strictFetch(
      this: unknown,
      input: RequestInfo | URL,
      init?: RequestInit,
    ): Promise<Response> {
      if (this !== undefined && this !== globalThis) {
        return Promise.reject(
          new TypeError("Illegal invocation: function called with incorrect `this` reference."),
        );
      }
      calls.push(String(input));
      versions.push(new Headers(init?.headers).get("x-github-api-version"));
      return Promise.resolve(Response.json([]));
    }
    vi.stubGlobal("fetch", strictFetch);

    const result = await runReconcile(f.workerEnv());
    expect(result).toMatchObject({ status: "ok", detail: null, apiCalls: 2, issues: 0 });
    expect(calls.map((c) => new URL(c).pathname)).toEqual([
      `/repos/${FAKE_REPOSITORY}/issues`,
      `/repos/${FAKE_REPOSITORY}/commits/main/check-runs`,
    ]);
    expect(versions, "API の版をどの呼び出しにも付ける").toEqual([
      GITHUB_API_VERSION,
      GITHUB_API_VERSION,
    ]);
  });
});

const inboxOf = (deliveryId: string) =>
  env.DB.prepare(
    "SELECT forwarded_at, attempts, last_error, skipped_at FROM director_inbox WHERE delivery_id = ?",
  )
    .bind(deliveryId)
    .first<{
      forwarded_at: number | null;
      attempts: number;
      last_error: string | null;
      skipped_at: number | null;
    }>();

/** 受け箱に、まだ渡していない行を入れる。broken の行は渡せない（event が JSON として読めない） */
async function putPending(
  pending: { id: string; issue: number; receivedAt: number; broken?: true }[],
  at: number,
): Promise<void> {
  await env.DB.batch(
    pending.map((r) =>
      env.DB.prepare(
        "INSERT INTO director_inbox (repository, delivery_id, issue, event, received_at) VALUES (?, ?, ?, ?, ?)",
      ).bind(
        FAKE_REPOSITORY,
        r.id,
        r.issue,
        r.broken ? "{" : JSON.stringify({ type: "ready", at }),
        r.receivedAt,
      ),
    ),
  );
}

describe("古い出来事と渡し直し", () => {
  it("ready の合図をオーケストレーターへ渡せず、人が next:implement を外した後で渡し直しても、今の姿で決めるので起動しない", async () => {
    const f = await Factory.create("live");
    f.github.labels.set(2101, new Set(GO));
    f.directorDown = true;
    const ready = await f.webhook(issueLabel(2101, "next:implement", f.now));
    expect(ready.status, "オーケストレーターへ渡せず 500").toBe(500);
    f.directorDown = false;

    // 人が next:implement を外した（その Webhook は先にオーケストレーターへ届く）
    await label(f, 2101, []);
    await f.settle();

    expect(await forwardPending(f.workerEnv())).toEqual({ ...NO_FORWARD, forwarded: 1 });
    expect((await inboxOf(ready.delivery))?.forwarded_at, "渡し直した").not.toBeNull();
    await f.settle();
    expect(f.fire.fired, "古い合図で起動しない").toBe(0);
    expect((await f.planOf(2101))?.run ?? null, "回が無い").toBeNull();
    expect(
      await rows("SELECT * FROM director_actions WHERE issue = 2101 AND type = 'fire'"),
    ).toEqual([]);
  });

  it("遅れて渡された合図でも、することの記録の時刻（at・processed_at）は見直した時刻", async () => {
    const f = await Factory.create("live");
    f.github.labels.set(2401, new Set(GO));
    f.directorDown = true;
    const received = f.now;
    expect((await f.webhook(issueLabel(2401, "next:implement", received))).status).toBe(500);
    f.directorDown = false;

    await f.advance(HOUR);
    const forwardedAt = f.now;
    expect(await forwardPending(f.workerEnv())).toMatchObject({ forwarded: 1 });
    await f.settle();
    const [fire] = await rows<{ at: number; processed_at: number }>(
      "SELECT at, processed_at FROM director_actions WHERE issue = 2401 AND type = 'fire'",
    );
    expect(fire.at, "受けた時刻ではない").toBeGreaterThan(received + HOUR - 1);
    expect(fire.at).toBeGreaterThanOrEqual(forwardedAt);
    expect(fire.processed_at).toBe(fire.at);
    expect(f.fire.fired).toBe(1);
  });

  it("いつも失敗する 1 件があっても後の出来事が渡り、失敗が続いたものは飛ばして記録に残す", async () => {
    const f = await Factory.create("live");
    const workerEnv = f.workerEnv();
    const t = f.now;
    const broken = `broken-${t}`;
    const good = [`good-${t}-1`, `good-${t}-2`];
    for (const issue of [2202, 2203]) f.github.labels.set(issue, new Set(GO));
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO director_inbox (repository, delivery_id, issue, event, received_at) VALUES (?, ?, 2201, '{', ?)",
      ).bind(FAKE_REPOSITORY, broken, 1),
      ...good.map((id, i) =>
        env.DB.prepare(
          "INSERT INTO director_inbox (repository, delivery_id, issue, event, received_at) VALUES (?, ?, ?, ?, ?)",
        ).bind(FAKE_REPOSITORY, id, 2202 + i, JSON.stringify({ type: "ready", at: t }), 2 + i),
      ),
    ]);

    // 1 ページ 1 行でも、失敗した行の先のページへ進む
    const first = await forwardPending(workerEnv, { pageSize: 1 });
    expect(first).toMatchObject({ forwarded: 2, failed: 1, skipped: 0 });
    for (const id of good) expect((await inboxOf(id))?.forwarded_at, id).not.toBeNull();
    expect(await inboxOf(broken)).toMatchObject({
      forwarded_at: null,
      attempts: 1,
      skipped_at: null,
    });
    await f.settle();
    expect(await planned(f), "渡した合図で見直した").toEqual([2202, 2203]);
    expect(f.fire.fired, "渡した 2 つを起動した").toBe(2);

    for (let i = 2; i < MAX_FORWARD_ATTEMPTS; i++) await forwardPending(workerEnv);
    const last = await forwardPending(workerEnv);
    expect(last).toMatchObject({ failed: 0, skipped: 1 });
    const row = await inboxOf(broken);
    expect(row).toMatchObject({ forwarded_at: null, attempts: MAX_FORWARD_ATTEMPTS });
    expect(row?.skipped_at, "飛ばした印").not.toBeNull();
    expect(row?.last_error, "失敗の理由").toBeTruthy();
    expect(await forwardPending(workerEnv), "飛ばしたものはもう試さない").toEqual(NO_FORWARD);
  });

  it("1 回に試す行の数の上限で止め、残りがあることを返す", async () => {
    const f = await Factory.create("live");
    const workerEnv = f.workerEnv();
    const t = f.now;
    const ids = [1, 2, 3].map((i) => `limit-${t}-${i}`);
    await env.DB.batch(
      ids.map((id, i) =>
        env.DB.prepare(
          "INSERT INTO director_inbox (repository, delivery_id, issue, event, received_at) VALUES (?, ?, ?, ?, ?)",
        ).bind(FAKE_REPOSITORY, id, 2301 + i, JSON.stringify({ type: "ready", at: t }), 10 + i),
      ),
    );
    expect(await forwardPending(workerEnv, { pageSize: 1, maxRows: 2 })).toEqual({
      forwarded: 2,
      failed: 0,
      skipped: 0,
      more: true,
    });
    expect((await inboxOf(ids[2]))?.forwarded_at, "残りは次の回").toBeNull();
    expect(await forwardPending(workerEnv)).toMatchObject({ forwarded: 1, more: false });
  });

  it("受けた時刻が同じ行がページの境目をまたいでも、飛ばさず、2 度試さない", async () => {
    const f = await Factory.create("live");
    const ids = [1, 2, 3].map((i) => `same-${f.now}-${i}`);
    // 渡せた行は次の問い合わせに出ないので、2 度読む誤りは、渡せない行でしか見えない
    await putPending(
      [
        { id: ids[0], issue: 2501, receivedAt: 20, broken: true },
        { id: ids[1], issue: 2502, receivedAt: 20 },
        { id: ids[2], issue: 2503, receivedAt: 20 },
      ],
      f.now,
    );
    expect(await forwardPending(f.workerEnv(), { pageSize: 1 })).toEqual({
      forwarded: 2,
      failed: 1,
      skipped: 0,
      more: false,
    });
    expect(await inboxOf(ids[0])).toMatchObject({ forwarded_at: null, attempts: 1 });
    for (const id of ids.slice(1)) expect((await inboxOf(id))?.forwarded_at, id).not.toBeNull();
  });

  it("渡せなかった行も、1 回に試す行の数に入る", async () => {
    const f = await Factory.create("live");
    const ids = [1, 2, 3].map((i) => `tried-${f.now}-${i}`);
    await putPending(
      [
        { id: ids[0], issue: 2601, receivedAt: 30, broken: true },
        { id: ids[1], issue: 2602, receivedAt: 31 },
        { id: ids[2], issue: 2603, receivedAt: 32 },
      ],
      f.now,
    );
    expect(await forwardPending(f.workerEnv(), { maxRows: 2 })).toEqual({
      forwarded: 1,
      failed: 1,
      skipped: 0,
      more: true,
    });
    expect((await inboxOf(ids[1]))?.forwarded_at, "2 行めは渡した").not.toBeNull();
    expect((await inboxOf(ids[2]))?.forwarded_at, "3 行めは次の回").toBeNull();
  });

  it("行の数がちょうど上限のときは、残りが無くても、残りがあると返す", async () => {
    const f = await Factory.create("live");
    const ids = [1, 2].map((i) => `exact-${f.now}-${i}`);
    await putPending(
      ids.map((id, i) => ({ id, issue: 2701 + i, receivedAt: 40 + i })),
      f.now,
    );
    expect(await forwardPending(f.workerEnv(), { maxRows: 2 })).toEqual({
      forwarded: 2,
      failed: 0,
      skipped: 0,
      more: true,
    });
    expect(await forwardPending(f.workerEnv())).toEqual(NO_FORWARD);
  });
});
