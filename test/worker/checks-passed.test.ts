/** 人の Approve のほかに、付いたチェックが全部通ったかのチェック。毎時の突き合わせと受け口から偽の GitHub まで通す。値はすべて作り物 */
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Director } from "../../src/director/director.ts";
import { PlanEngine } from "../../src/director/plan.ts";
import { forgetReadTokens } from "../../src/github/read-token.ts";
import { runReconcile } from "../../src/reconcile/reconcile.ts";
import { testAppPem } from "./support/app-key.ts";
import { Factory, type Mode } from "./support/factory.ts";
import { clearRecords } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const HEAD = "a1".repeat(20);
const APP = { id: 12345, slug: "n-factory-orchestrator" };
const REPO = { full_name: "owner/repo" };

const EXTRA_APP = { id: 9, slug: "extra-app" };

/** conclusion が null なら流れている途中 */
const run = (name: string, conclusion: string | null, app = EXTRA_APP) => ({
  name,
  status: conclusion === null ? "in_progress" : "completed",
  conclusion,
  app,
  output: { summary: "" },
});

const NAMED = [run("check", "success"), run("pr-title", "success")];

const pull = (login = "someone", ref = "topic", from = REPO, sha = HEAD) => ({
  number: 41,
  user: { login },
  head: { ref, sha, repo: from },
  base: { ref: "main", repo: REPO },
});

type Written = { name: string; status: string; conclusion?: string; output: { summary: string } };

async function setUp(mode: Mode = "live") {
  const f = await Factory.create(mode);
  f.extraVars = { GITHUB_APP_ID: String(APP.id), GITHUB_APP_PRIVATE_KEY: await testAppPem() };
  const github = {
    pulls: [pull()],
    runs: NAMED,
    statuses: [] as object[],
    /** この口は、置いた status で失敗する */
    broken: new Map<string, number>(),
    /** App のトークンを作る口の status。null なら作れる */
    tokenStatus: null as number | null,
    written: [] as Written[],
    onWrite: (): void => undefined,
  };
  const reads = new Map<string, () => unknown>([
    ["/pulls", () => github.pulls],
    [
      `/commits/${HEAD}/check-runs`,
      () => ({
        check_runs: [
          ...github.runs,
          ...github.written.slice(-1).map((w) => ({ conclusion: null, ...w, app: APP })),
        ],
      }),
    ],
    [`/commits/${HEAD}/statuses`, () => github.statuses],
  ]);
  const rest = f.github.fetch;
  f.github.fetch = async (input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname.replace(/^\/repos\/[^/]+\/[^/]+/u, "");
    const refused = path.endsWith("/access_tokens") ? github.tokenStatus : null;
    const status = refused ?? github.broken.get(path);
    if (status !== undefined) return new Response(null, { status });
    if (path === "/check-runs") {
      const written = await request.clone().json<Written>();
      // 承認の要否のチェックも、同じ出来事と突き合わせで書かれる
      if (written.name !== "checks-passed") return Response.json({}, { status: 201 });
      github.written.push(written);
      github.onWrite();
      return Response.json({}, { status: 201 });
    }
    const read = reads.get(path);
    return read === undefined ? rest(request) : Response.json(read());
  };
  const hourly = async () => {
    await runReconcile(f.workerEnv(), f.github.fetch);
    // 1 回めで commit ごとに頼み直し、2 回めで判定する
    await f.pump();
    await f.pump();
  };
  const answers = () => github.written.map((w) => w.conclusion ?? w.status);
  return { f, github, hourly, answers };
}

describe("付いたチェックが全部通ったかのチェック", () => {
  it("設定に無いチェックを待ち、落ちれば failure、通れば success にし、名前を中身に出す。同じ答えは書かない", async () => {
    const { github, hourly, answers } = await setUp();
    for (const conclusion of [null, "failure", "success", "success", null]) {
      github.runs = [...NAMED, run("scan", conclusion)];
      await hourly();
    }
    expect(answers()).toEqual(["in_progress", "failure", "success", "in_progress"]);
    expect(github.written[0]).toMatchObject({ name: "checks-passed", head_sha: HEAD });
    for (const n of [0, 1]) expect(github.written[n]?.output.summary).toContain("`scan`");
  });

  it("commit status も数え、読む権限が無ければ、チェックだけで決めてそう書く", async () => {
    const { github, hourly, answers } = await setUp();
    github.statuses = [{ context: "qlty check", state: "failure", creator: { login: "a" } }];
    await hourly();
    expect(github.written[0]?.output.summary).toContain("`qlty check`");
    github.broken.set(`/commits/${HEAD}/statuses`, 403);
    await hourly();
    expect(answers()).toEqual(["failure", "success"]);
    expect(github.written[1]?.output.summary).toContain("commit status を読む権限が無い");
  });

  it("持ち主の Approve・Mergify・自分自身を待たない", async () => {
    const { github, hourly, answers } = await setUp();
    const mergify = { id: 8, slug: "mergify" };
    github.runs = [
      ...NAMED,
      run("merge-approval", "neutral", APP),
      run("Trunk Merge Protection", null, APP),
      run("Mergify Merge Queue", null, mergify),
      run("Mergify Merge Protections", "failure", mergify),
    ];
    // 自分の in_progress が付いているところから始める
    github.runs.push(run("scan", null));
    await hourly();
    github.runs.pop();
    await hourly();
    expect(answers()).toEqual(["in_progress", "success"]);
  });

  it("ほかの App の同じ名前のチェックは数える", async () => {
    const { github, hourly, answers } = await setUp();
    github.runs = [...NAMED, run("checks-passed", "failure")];
    await hourly();
    expect(answers()).toEqual(["failure"]);
  });

  it("PR の作者が bot でない設定でも、自分の答えを待たない", async () => {
    const { f, github, hourly, answers } = await setUp();
    f.extraVars["ROUTINE_PR_AUTHOR"] = "someone";
    github.runs = [...NAMED, run("scan", null)];
    await hourly();
    github.runs = NAMED;
    await hourly();
    expect(answers()).toEqual(["in_progress", "success"]);
  });

  it.each([
    [422, 0],
    [502, 1],
  ])("App のトークンを作れない答えが %i なら、受け直しは %i 件", async (status, left) => {
    forgetReadTokens();
    const { f, github, answers } = await setUp();
    github.tokenStatus = status;
    const body = { kind: "checks-passed" as const, sha: HEAD };
    await f.workerEnv().GITHUB_SYNC_QUEUE.sendBatch([{ body }]);
    await f.pump();
    forgetReadTokens();
    expect(answers()).toEqual([]);
    expect(f.statusQueue).toHaveLength(left);
  });

  it("書く間にチェックが落ちれば、書き直す", async () => {
    const { github, hourly, answers } = await setUp();
    github.onWrite = () => {
      github.runs = [...NAMED, run("scan", "failure")];
    };
    await hourly();
    expect(answers()).toEqual(["success", "failure"]);
  });

  it.each([`/commits/${HEAD}/check-runs`, `/commits/${HEAD}/statuses`, "/pulls"])(
    "%s を読めなければ、前の success を残さない",
    async (path) => {
      const { f, github, hourly, answers } = await setUp();
      await hourly();
      const body = { kind: "checks-passed" as const, sha: HEAD };
      github.broken.set(path, 502);
      await f.workerEnv().GITHUB_SYNC_QUEUE.sendBatch([{ body }]);
      await f.pump();
      expect(answers()).toEqual(["success", "in_progress"]);
      github.broken.clear();
      await f.advance(15 * 60_000);
      await f.pump();
      expect(answers().at(-1)).toBe("success");
    },
  );

  it("マージの決まりの判定と、同じ時刻に頼まない", async () => {
    const { f, github } = await setUp();
    f.extraVars["TRUNK_MERGE_PROTECTION"] = "true";
    github.pulls = ["a1", "b2", "c3"].map((s) => pull("someone", "topic", REPO, s.repeat(20)));
    await runReconcile(f.workerEnv(), f.github.fetch);
    await f.pump();
    // すぐ受けた 1 つ（偽の GitHub に PR の中身が無く、受け直しになる）のほかの、2 種類 × 3 commit
    const times = f.statusQueue.filter((m) => m.attempts === 1).map((m) => m.notBefore);
    expect([times.length, new Set(times).size]).toEqual([5, 5]);
  });

  it("版の PR・列の一時的な PR・影・App の無いリポジトリには書かない。似せた名前の PR には書く", async () => {
    const { github, hourly, answers } = await setUp();
    for (const [login, ref] of [
      ["github-actions[bot]", "release-please--branches--main"],
      ["mergify[bot]", "mergify/merge-queue/abc"],
    ] as const) {
      github.pulls = [pull(login, ref)];
      await hourly();
    }
    expect(answers()).toEqual([]);
    github.pulls = [pull("someone", "release-please--branches--main")];
    await hourly();
    expect(answers()).toEqual(["success"]);
    const shadow = await setUp("shadow");
    await shadow.hourly();
    const bare = await setUp();
    bare.f.extraVars = {};
    await bare.hourly();
    expect([...shadow.answers(), ...bare.answers()]).toEqual([]);
    expect(bare.f.statusQueue).toEqual([]);
  });
});

const SECOND = 1000;

async function setUpEvents(mode: Mode = "live") {
  const all = await setUp(mode);
  const { f, github } = all;
  const checkRun = (action: string, conclusion: string | null, name = "scan", app = EXTRA_APP) =>
    f.webhook({
      event: "check_run",
      payload: {
        action,
        check_run: { ...run(name, conclusion, app), id: 7, head_sha: HEAD, pull_requests: [] },
      },
    });
  const asked = () => f.statusQueue.filter((m) => "kind" in m.body && isAsked(m.body));
  const isAsked = (body: object) => (body as { kind: string }).kind === "checks-passed";
  const wait = async (seconds: number) => {
    await f.advance(seconds * SECOND);
    await f.pump();
  };
  return { ...all, github, checkRun, asked, wait };
}

describe("出来事ですぐ判定し直す", () => {
  it("success の後に流し直しが落ちて終わると、1 分で failure になる。流れている間は、前の success が残る", async () => {
    const { github, hourly, answers, checkRun, asked, wait } = await setUpEvents();
    await hourly();
    github.runs = [...NAMED, run("scan", null)];
    await checkRun("created", null);
    expect(asked()).toEqual([]);
    await wait(60);
    expect(answers()).toEqual(["success"]);
    github.runs = [...NAMED, run("scan", "failure")];
    await checkRun("completed", "failure");
    await wait(60);
    expect(answers()).toEqual(["success", "failure"]);
  });

  it("1 分の間の出来事は 1 件にまとめ、最後の姿で判定する。閉じた後の出来事は、また頼む", async () => {
    const { github, answers, checkRun, asked, wait } = await setUpEvents();
    await checkRun("completed", "failure");
    await wait(30);
    await checkRun("completed", "failure", "other");
    await checkRun("completed", "failure");
    expect(asked()).toHaveLength(1);
    github.runs = [...NAMED, run("scan", "failure")];
    await wait(30);
    expect(answers()).toEqual(["failure"]);
    await checkRun("completed", "failure");
    expect(asked()).toHaveLength(1);
  });

  it("組の終わり・commit status・新しい頭の commit でも頼む", async () => {
    const app = { slug: "github-actions" };
    for (const w of [
      {
        event: "check_suite",
        payload: { action: "completed", check_suite: { head_sha: HEAD, app, pull_requests: [] } },
      },
      {
        event: "status",
        payload: { sha: HEAD, state: "success", context: "qlty", sender: { login: "a" } },
      },
      { event: "pull_request", payload: { action: "synchronize", pull_request: pull() } },
    ]) {
      const { f, answers, asked, wait } = await setUpEvents();
      await f.webhook(w);
      expect(asked(), w.event).toHaveLength(1);
      await wait(60);
      expect(answers(), w.event).toEqual(["success"]);
    }
  });

  it("自分の書き込みで届く出来事では、頼まない", async () => {
    const { f, checkRun, asked } = await setUpEvents();
    const { slug } = APP;
    await checkRun("created", null, "checks-passed", APP);
    await checkRun("completed", "failure", "checks-passed", APP);
    const check_suite = { head_sha: HEAD, app: { slug }, pull_requests: [] };
    await f.webhook({ event: "check_suite", payload: { action: "completed", check_suite } });
    expect(asked()).toEqual([]);
  });

  it("オーケストレーターに聞けなければ、まとめずに頼む。積めなくても、受け口は 200 を返す", async () => {
    const { f, checkRun, asked } = await setUpEvents();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    f.directorDown = true;
    await checkRun("completed", "failure");
    await checkRun("completed", "failure");
    expect(asked()).toHaveLength(2);
    f.queueDown = true;
    expect((await checkRun("completed", "failure")).status).toBe(200);
    expect(asked()).toHaveLength(2);
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  it("積めなかった出来事の後は、次の出来事ですぐまた頼む", async () => {
    const { f, checkRun, asked } = await setUpEvents();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    f.queueDown = true;
    await checkRun("completed", "failure");
    f.queueDown = false;
    await checkRun("completed", "failure");
    expect(asked()).toHaveLength(1);
    expect(error).toHaveBeenCalledOnce();
    error.mockRestore();
    await runInDurableObject(f.stub, (d: Director) => d.closeCheckWindow(HEAD));
    await checkRun("completed", "failure");
    expect(asked()).toHaveLength(2);
  });

  it("オーケストレーターが作り直されたら、まとめている間を忘れて、もう 1 回頼む", async () => {
    const { f } = await setUp();
    const open = () => runInDurableObject(f.stub, (d: Director) => d.openCheckWindow(HEAD));
    expect([await open(), await open()]).toEqual([true, false]);
    await f.restart();
    expect(await open()).toBe(true);
  });

  it("影と、App の無いリポジトリでは頼まない", async () => {
    const shadow = await setUpEvents("shadow");
    await shadow.checkRun("completed", "failure");
    const bare = await setUpEvents();
    bare.f.extraVars = {};
    await bare.checkRun("completed", "failure");
    expect([...shadow.asked(), ...bare.asked()]).toEqual([]);
  });
});

describe("最後の出来事で積めなかったとき", () => {
  /** success の後、キューが使えない間に、落ちた check_run が 1 件だけ届く */
  async function missLast() {
    const all = await setUpEvents();
    const { f, github, hourly, checkRun } = all;
    await hourly();
    github.runs = [...NAMED, run("scan", "failure")];
    f.queueDown = true;
    expect((await checkRun("completed", "failure")).status).toBe(200);
    return all;
  }
  const kept = (f: Factory) =>
    runInDurableObject(f.stub, (_d, state) => state.storage.kv.get("checks-passed.unasked"));

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([false, true])(
    "キューが戻れば、ほかの出来事も毎時の突き合わせも無しに failure になる（作り直し: %s）",
    async (restarted) => {
      const { f, answers, wait } = await missLast();
      await wait(90);
      expect(answers()).toEqual(["success"]);
      if (restarted) await f.restart();
      f.queueDown = false;
      await wait(60);
      expect(answers()).toEqual(["success", "failure"]);
      expect([await kept(f), await f.alarmAt()]).toEqual([undefined, null]);
    },
  );

  it("T+59 秒にも同じ commit で積めなければ、その 60 秒後まで判定しない", async () => {
    const { f, answers, asked, checkRun, wait } = await missLast();
    await wait(59);
    expect((await checkRun("completed", "failure")).status).toBe(200);
    f.queueDown = false;
    await wait(1);
    expect([asked().length, await kept(f)]).toEqual([1, undefined]);
    await wait(57);
    expect(answers()).toEqual(["success"]);
    await wait(3);
    expect(answers()).toEqual(["success", "failure"]);
  });

  it("送っている途中で同じ commit が積めなければ、送れた後も残し、次のアラームで積む", async () => {
    const { f, github, answers, wait } = await missLast();
    f.queueDown = false;
    const push = f.statusQueue.push.bind(f.statusQueue);
    let missed: Promise<void> | undefined;
    const director = await runInDurableObject(f.stub, (d) => d);
    vi.spyOn(f.statusQueue, "push").mockImplementationOnce((...messages) => {
      missed = director.closeCheckWindow(HEAD);
      return push(...messages);
    });
    await wait(60);
    await missed;
    expect(answers()).toEqual(["success", "failure"]);
    expect(await kept(f)).toMatchObject([{ sha: HEAD }]);
    github.runs = NAMED;
    await wait(60);
    expect(answers()).toEqual(["success", "failure", "success"]);
    expect([await kept(f), await f.alarmAt()]).toEqual([undefined, null]);
  });

  it("キューが使えないままなら、1 時間でやめ、覚えもアラームも残さない", async () => {
    const { f, asked, wait } = await missLast();
    await wait(59 * 60);
    expect(await kept(f)).toHaveLength(1);
    await wait(60);
    expect([await kept(f), await f.alarmAt()]).toEqual([undefined, null]);
    f.queueDown = false;
    await wait(10 * 60);
    expect(asked()).toEqual([]);
  });

  it.each(["shadow", "paused"] as const)("%s の間は積み直さず、live に戻れば積む", async (mode) => {
    const { f, answers, wait } = await missLast();
    f.queueDown = false;
    f.mode = mode;
    await wait(120);
    expect(answers()).toEqual(["success"]);
    f.mode = "live";
    await wait(60);
    expect(answers()).toEqual(["success", "failure"]);
  });

  it("見直しが失敗しても積み直し、積み直しの失敗は見直しを止めない", async () => {
    const { f, answers, wait } = await missLast();
    const runDue = vi.spyOn(PlanEngine.prototype, "runDue");
    await wait(60);
    expect(runDue).toHaveBeenCalled();
    runDue.mockRejectedValueOnce(new Error("見直しの失敗（試験）"));
    f.queueDown = false;
    await wait(60);
    expect(answers()).toEqual(["success", "failure"]);
  });
});

describe("受け口で捨てる出来事", () => {
  it("main と列の試しの commit・チェックの始まり・pending では、オーケストレーターに聞かず、頼みも積まない", async () => {
    const { f, asked } = await setUpEvents();
    const open = vi.spyOn(Director.prototype, "openCheckWindow");
    const repository = { default_branch: "main" };
    const scan = (head_branch: string, conclusion: string | null) => ({
      ...run("scan", conclusion),
      id: 7,
      head_sha: HEAD,
      check_suite: { head_branch },
      pull_requests: [],
    });
    const status = (state: string, name: string) => ({
      event: "status",
      payload: {
        sha: HEAD,
        state,
        context: "qlty",
        sender: { login: "a" },
        branches: [{ name, commit: { sha: HEAD } }],
        repository,
      },
    });
    const suite = (head_branch: string) => ({ ...scan(head_branch, "success"), head_branch });
    const offPulls = ["main", "mergify/merge-queue/0a1b2c"].flatMap((ref) => [
      {
        event: "check_run",
        payload: { action: "completed", check_run: scan(ref, "failure"), repository },
      },
      {
        event: "check_suite",
        payload: { action: "completed", check_suite: suite(ref), repository },
      },
      {
        event: "pull_request",
        payload: { action: "synchronize", pull_request: pull("a", ref), repository },
      },
      status("failure", ref),
    ]);
    for (const w of [
      ...offPulls,
      { event: "check_run", payload: { action: "created", check_run: scan("topic", null) } },
      status("pending", "topic"),
    ])
      expect((await f.webhook(w)).status, w.event).toBe(200);
    expect(asked()).toEqual([]);
    expect(open).not.toHaveBeenCalled();
    await f.webhook(status("failure", "topic"));
    expect(open).toHaveBeenCalledOnce();
    expect(asked()).toHaveLength(1);
    open.mockRestore();
  });
});
