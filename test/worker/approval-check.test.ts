/**
 * PR が持ち主の Approve を待つかのチェックを、App の名前で書く。受け口から写しのキュー・受け手・偽の GitHub まで通して確かめる。
 * 値はすべて作り物。
 */
import { createMessageBatch } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GITHUB_SYNC_MAX_ATTEMPTS } from "../../src/dispatch/core/dispatch.ts";
import { GithubReader } from "../../src/github/reader.ts";
import worker from "../../src/index.ts";
import { recheckApprovals } from "../../src/reconcile/approval-recheck.ts";
import { runReconcile } from "../../src/reconcile/reconcile.ts";
import { testAppPem } from "./support/app-key.ts";
import { Factory, type Mode } from "./support/factory.ts";
import type { FakePull } from "./support/fake-github.ts";
import { clearRecords, rows } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const APP_ID = 12_345;
const PR = 41;
const HEAD = "a1".repeat(20);
const NEXT = "b2".repeat(20);
const FORK = "c3".repeat(20);
const LIST = ".oxlint-complexity.json";
const SMALL = "区分: 小さい — 文言だけ";
const RISKY = "区分: リスクが高い — 表を足す";
const COSTLY = "区分: 費用が増える — 起動が増える";
const HEAVY = "区分: 重いが取り消せる — 配る前に見る。判定が変わる";
const WEAKER = "区分: 守りを弱める — 検査を外す";

const pullOf = (number: number, body: string, given: object = {}) => ({
  number,
  headRefOid: HEAD,
  headRefName: "topic",
  baseRefName: "main",
  body,
  userContentEdits: { totalCount: 0, nodes: [] as ({ diff: string | null } | null)[] },
  ...given,
});
type Pull = ReturnType<typeof pullOf>;

const edited = (versions: (string | null)[], totalCount = versions.length) => ({
  userContentEdits: { totalCount, nodes: versions.map((diff) => ({ diff })) },
});

/** GitHub が結んだ Issue（本文に無くても、画面の横の欄で結べる） */
const closing = (issues: number[], nameWithOwner = "owner/repo", totalCount = issues.length) => ({
  totalCount,
  nodes: issues.map((number) => ({ number, repository: { nameWithOwner } })),
});

/** GraphQL の答えと、書かれたチェックだけの偽の GitHub。ほかの口は、もとの偽の GitHub に渡す */
class ApprovalGithub {
  own: Pull & Record<string, unknown> = pullOf(PR, SMALL);
  others: Pull[] = [];
  totalPulls: number | null = null;
  /** PR の頭と違う commit を返すとき */
  commit: string | null = null;
  /** 次の読みから順に使う答え */
  readonly broken: (() => Response)[] = [];
  /** 前から付いているチェック（`GET /check-runs` の答え）。null なら、書いたものを返す */
  existing: object[] | null = null;
  readonly runs: { name: string; head_sha: string; conclusion: string; summary: string }[] = [];
  /** `GET /compare` の files。一覧の中身は、commit → ファイルごとの上限 */
  files: { filename: string; previous_filename?: string }[] = [{ filename: "src/a.ts" }];
  lists: Record<string, Record<string, number>> = {};
  compareStatus = 200;
  /** 決まった答えを返す口 */
  readonly fixed: Record<string, () => Response> = {
    "/pulls": () => Response.json([{ number: PR, head: { sha: HEAD } }]),
  };
  onWrite = (): void => undefined;
  writeStatus = 201;

  answer(path: string, request: Request): Response | null | Promise<Response> {
    if (path === "/graphql") return this.broken.shift()?.() ?? Response.json(this.read());
    if (path.startsWith("/compare/main...")) return this.compare();
    if (path === `/contents/${LIST}`) return this.complexityList(request);
    const fixed = this.fixed[path];
    if (fixed !== undefined) return fixed();
    if (path === `/commits/${HEAD}/check-runs`) return this.checkRunsOfHead();
    return path === "/check-runs" ? this.writeCheckRun(request) : null;
  }

  private compare(): Response {
    if (this.compareStatus !== 200) return new Response(null, { status: this.compareStatus });
    return Response.json({ merge_base_commit: { sha: FORK }, files: this.files });
  }

  private complexityList(request: Request): Response {
    const list = this.lists[new URL(request.url).searchParams.get("ref") ?? ""];
    if (list === undefined) return new Response(null, { status: 404 });
    const overrides = Object.entries(list).map(([file, max]) => ({
      files: [file],
      rules: { complexity: ["error", { max }] },
    }));
    return Response.json({ overrides });
  }

  private checkRunsOfHead(): Response {
    const mine = this.runs.map(({ summary, ...run }) => ({
      ...run,
      app: { id: APP_ID },
      output: { summary },
    }));
    return Response.json({ check_runs: this.existing ?? mine.slice(-1) });
  }

  private async writeCheckRun(request: Request): Promise<Response> {
    if (this.writeStatus !== 201) return new Response(null, { status: this.writeStatus });
    const { output, ...run } = await request.json<{
      name: string;
      head_sha: string;
      conclusion: string;
      output: { summary: string };
    }>();
    // 毎時の突き合わせは、checks-passed も書く（checks-passed.test.ts）
    if (run.name !== "merge-approval") return Response.json({}, { status: 201 });
    this.runs.push({
      name: run.name,
      head_sha: run.head_sha,
      conclusion: run.conclusion,
      summary: output.summary,
    });
    this.onWrite();
    return Response.json({}, { status: 201 });
  }

  private read(): unknown {
    const nodes = [this.own, ...this.others];
    const associatedPullRequests = { totalCount: this.totalPulls ?? nodes.length, nodes };
    const commit = { oid: this.commit ?? this.own.headRefOid, associatedPullRequests };
    const pullRequest = {
      state: "OPEN",
      isCrossRepository: false,
      closingIssuesReferences: closing([]),
      ...this.own,
      commits: { nodes: [{ commit }] },
    };
    return { data: { repository: { pullRequest } } };
  }

  get conclusions(): string[] {
    return this.runs.map((run) => run.conclusion);
  }
}

async function setUp(mode: Mode = "live", mergeMode: string | null = "hotl") {
  const f = await Factory.create(mode);
  const app = { GITHUB_APP_ID: String(APP_ID), GITHUB_APP_PRIVATE_KEY: await testAppPem() };
  f.extraVars = mergeMode === null ? app : { ...app, MERGE_MODE: mergeMode };
  const github = new ApprovalGithub();
  const rest = f.github.fetch;
  f.github.fetch = async (input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname.replace(/^\/repos\/[^/]+\/[^/]+/u, "");
    return (await github.answer(path, request.clone())) ?? rest(request);
  };
  return { f, github };
}

async function receive(f: Factory, action = "edited"): Promise<void> {
  const response = await f.webhook({
    event: "pull_request",
    payload: {
      action,
      pull_request: {
        number: PR,
        state: "open",
        head: { ref: "topic", sha: HEAD },
        base: { ref: "main" },
      },
      sender: { login: "someone" },
    },
  });
  expect(response.status).toBe(200);
  await f.pump();
}

describe("承認の要否のチェック", () => {
  const cases: [string, Partial<Pick<ApprovalGithub, "own" | "others" | "totalPulls">>, string][] =
    [
      ["軽い区分", { own: pullOf(PR, SMALL) }, "success"],
      ["リスクが高い", { own: pullOf(PR, RISKY) }, "neutral"],
      ["費用が増える", { own: pullOf(PR, COSTLY) }, "neutral"],
      ["区分が無い", { own: pullOf(PR, "本文") }, "neutral"],
      [
        "重い区分から軽く書き換えた",
        { own: pullOf(PR, SMALL, edited([SMALL, WEAKER])) },
        "neutral",
      ],
      ["読めない版がある", { own: pullOf(PR, SMALL, edited([null])) }, "neutral"],
      ["版が多くて読み切れない", { own: pullOf(PR, SMALL, edited([SMALL], 101)) }, "neutral"],
      ["向き先が main でない", { own: pullOf(PR, SMALL, { baseRefName: "side" }) }, "neutral"],
      ["同じ頭の別の PR が待つ", { others: [pullOf(6, WEAKER)] }, "neutral"],
      [
        "同じ頭の別の PR は、向き先も見る",
        { others: [pullOf(6, SMALL, { baseRefName: "side" })] },
        "neutral",
      ],
      [
        "同じ commit を途中に含むだけの PR は数えない",
        { others: [pullOf(6, WEAKER, { headRefOid: NEXT })] },
        "success",
      ],
      ["同じ commit の PR を読み切れない", { totalPulls: 51 }, "neutral"],
    ];
  for (const [name, given, conclusion] of cases) {
    it(`${name}: ${conclusion}`, async () => {
      const { f, github } = await setUp();
      Object.assign(github, given);
      await receive(f);
      expect(github.runs).toMatchObject([{ name: "merge-approval", head_sha: HEAD, conclusion }]);
    });
  }

  it("慎重型・知らない値・選んでいないリポジトリでは、小さい変更も待たせ、「変わらない」は待たせない", async () => {
    for (const mode of ["hitl", "auto", null]) {
      const { f, github } = await setUp("live", mode);
      await receive(f);
      github.own = pullOf(PR, "区分: 変わらない — 整理");
      await receive(f);
      expect(github.conclusions, String(mode)).toEqual(["neutral", "success"]);
    }
  });

  it("支払い先に上限を付けた自律型では、「費用が増える」だけを待たせない", async () => {
    const past = (body: string) => ({ own: pullOf(PR, COSTLY, edited([body])) });
    const given: [Partial<ApprovalGithub>, string | undefined, string | undefined, string][] = [
      [past(COSTLY), "hotl", "true", "success"],
      [{ others: [pullOf(6, COSTLY)] }, "hotl", "true", "success"],
      [past(WEAKER), "hotl", "true", "neutral"],
      [{ own: pullOf(PR, WEAKER) }, "hotl", "true", "neutral"],
      [{ own: pullOf(PR, RISKY) }, "hotl", "true", "neutral"],
      [past(COSTLY), "hotl", "false", "neutral"],
      [past(COSTLY), "hotl", undefined, "neutral"],
      [past(COSTLY), "hitl", "true", "neutral"],
      [{ own: pullOf(PR, HEAVY) }, "high-risk", undefined, "neutral"],
      [{ own: pullOf(PR, HEAVY) }, "irreversible", undefined, "success"],
      [{ own: pullOf(PR, RISKY) }, "irreversible", undefined, "neutral"],
    ];
    for (const [pulls, mode, capped, conclusion] of given) {
      const { f, github } = await setUp("live", mode);
      if (capped !== undefined) f.extraVars = { ...f.extraVars, COSTS_CAPPED: capped };
      Object.assign(github, pulls);
      await receive(f);
      expect(github.conclusions, JSON.stringify([pulls, mode, capped])).toEqual([conclusion]);
    }
  });

  it("影・fork・版の PR・閉じた PR では書かない", async () => {
    for (const mode of ["hotl", null]) {
      const shadow = await setUp("shadow", mode);
      await receive(shadow.f);
      expect(shadow.github.runs, String(mode)).toEqual([]);
    }

    const skipped = [
      { isCrossRepository: true },
      { headRefName: "release-please--main" },
      { headRefName: "mergify/merge-queue/x" },
      { state: "CLOSED" },
    ];
    for (const given of skipped) {
      const { f, github } = await setUp();
      github.own = { ...pullOf(PR, SMALL), ...given };
      await receive(f);
      expect(github.runs).toEqual([]);
    }
  });

  it("commit・本文・向き先が替わる出来事では書き、ほかでは書かない", async () => {
    const { f, github } = await setUp();
    for (const action of ["opened", "synchronize", "reopened", "edited", "ready_for_review"])
      await receive(f, action);
    expect(github.runs).toHaveLength(5);
    await receive(f, "labeled");
    expect(github.runs).toHaveLength(5);
  });
});

describe("毎時の判定し直し", () => {
  const recheck = async (f: Factory, github: ApprovalGithub) => {
    await runReconcile(f.workerEnv(), f.github.fetch);
    await f.pump();
    return github.conclusions;
  };

  it("型を替えたら開いている PR に書き直し、答えが同じなら書かない", async () => {
    const { f, github } = await setUp();
    await receive(f);
    expect(await recheck(f, github)).toEqual(["success"]);
    f.extraVars = { ...f.extraVars, MERGE_MODE: "hitl" };
    expect(await recheck(f, github)).toEqual(["success", "neutral"]);
    expect(await recheck(f, github)).toEqual(["success", "neutral"]);
  });

  it("ほかの App の同じ名前のチェックは、付いていないとみなす", async () => {
    const { f, github } = await setUp();
    await receive(f);
    const summary = github.runs[0]?.summary;
    const run = { name: "merge-approval", conclusion: "success", output: { summary } };
    github.existing = [{ ...run, app: { id: 1 } }];
    expect(await recheck(f, github)).toEqual(["success", "success"]);
  });

  it("Issue の一覧を読めない回でも、判定し直す", async () => {
    const { f, github } = await setUp();
    github.fixed["/issues"] = () => new Response(null, { status: 403 });
    expect(await recheck(f, github)).toEqual(["success"]);
  });

  it("100 件を超える PR も、最後のページまで積む", async () => {
    const { f } = await setUp();
    const sent: number[] = [];
    const queue = {
      sendBatch: (batch: { body: { pr: number } }[]) => {
        sent.push(...batch.map(({ body }) => body.pr));
        return Promise.resolve();
      },
    };
    const reader = new GithubReader("token", "owner/one", (input, init) => {
      const page = Number(new URL(new Request(input, init).url).searchParams.get("page"));
      const count = page === 1 ? 100 : 1;
      const pulls = Array.from({ length: count }, (_, i) => ({
        number: page * 1000 + i,
        head: { sha: HEAD },
      }));
      return Promise.resolve(Response.json(pulls));
    });
    await recheckApprovals({ ...f.workerEnv(), GITHUB_SYNC_QUEUE: queue as never }, reader);
    expect(sent).toHaveLength(101);
    expect(sent.at(-1)).toBe(2000);
  });

  it("リポジトリの載っていない依頼も、台帳の行の型で判定する", async () => {
    const { f, github } = await setUp();
    const given = f.workerEnv();
    await env.DB.prepare(
      "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES (?, 'live', ?, 0)",
    )
      .bind(given.GITHUB_REPOSITORY, JSON.stringify({ MERGE_MODE: "hitl" }))
      .run();
    vi.stubGlobal("fetch", f.github.fetch);
    try {
      const body = { kind: "approval-check", pr: PR, sha: HEAD };
      const message = { id: "m0", timestamp: new Date(), body, attempts: 1 };
      await worker.queue(createMessageBatch("routines-metrics-github-sync", [message]), given);
    } finally {
      vi.unstubAllGlobals();
      await env.DB.exec("DELETE FROM repositories");
    }
    expect(github.conclusions).toEqual(["neutral"]);
  });

  it("型を選んでいないリポジトリでも、慎重型と同じ答えを書く", async () => {
    const { f, github } = await setUp("live", null);
    expect(await recheck(f, github)).toEqual(["neutral"]);
  });
});

describe("承認済みの方針", () => {
  const ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const LINE = `方針: ${ID} の範囲内 — a`;
  const CHILD = `${WEAKER}\n${LINE}\n\nCloses #8`;

  /** #7 の方針を承認し、#8 をその子にする */
  const approved = async (body = CHILD, { repository = "owner/repo", hours = 24 } = {}) => {
    await clearRecords();
    const { f, github } = await setUp();
    github.own = pullOf(PR, body);
    f.github.parents.set(8, 7);
    f.github.parents.set(9, 6);
    await env.DB.prepare(
      `INSERT INTO policy_approvals (id, repository, issue, text, approved_by, approved_at, expires_at)
       VALUES (?, ?, 7, 'a', 'dev-a', 0, ?)`,
    )
      .bind(ID, repository, f.now + hours * 3_600_000)
      .run();
    return { f, github };
  };

  it("方針の Issue かその子に結ぶ PR を待たせず、要約に方針を出す", async () => {
    for (const body of [CHILD, CHILD.replace("#8", "#7"), `${CHILD}\nRefs owner/repo#7`]) {
      const { f, github } = await approved(body);
      await receive(f);
      expect(github.conclusions, body).toEqual(["success"]);
      expect(github.runs[0]?.summary).toContain(ID);
    }
  });

  it("別のリポジトリ・期限切れの承認と、方針と関わらない Issue が 1 つでもある PR は待たせる", async () => {
    const cases: [string, Parameters<typeof approved>[1]][] = [
      [CHILD, { repository: "owner/other" }],
      [CHILD, { hours: 0 }],
      [CHILD.replace("#8", "#9"), {}],
      [CHILD.replace("#8", "#10"), {}],
      [`${WEAKER}\n${LINE}`, {}],
      ...[
        "Refs #9",
        "Closes https://github.com/owner/repo/issues/9",
        "Closes #7, owner/repo#9",
        "Refs #7 と #9",
        "> **Refs** #9",
        "Closes GH-9",
        "Closes\nhttps://github.com/owner/repo/issues/9",
        "Closes **\n#9**",
        "Refs: #7,\n#9",
        "Closes owner/other#7",
      ].map((line): [string, object] => [`${CHILD}\n${line}`, {}]),
    ];
    for (const [body, given] of cases) {
      const { f, github } = await approved(body, given);
      await receive(f);
      expect(github.conclusions, JSON.stringify([body, given])).toEqual(["neutral"]);
    }
  });

  it("ブランチの名前が指す Issue も、方針の Issue かその子でなければ待たせる", async () => {
    for (const [issue, conclusion] of [
      [8, "success"],
      [9, "neutral"],
    ] as const) {
      const { f, github } = await approved();
      github.own = pullOf(PR, CHILD, { headRefName: `claude/issue-${issue}` });
      await receive(f);
      expect(github.conclusions, String(issue)).toEqual([conclusion]);
    }
  });

  it("本文に無くても、GitHub が結んだ Issue が方針と関わらないか、全部を読めなければ待たせる", async () => {
    const cases = [
      [closing([7, 8], "Owner/Repo"), "success"],
      [closing([8, 9]), "neutral"],
      [closing([7], "owner/other"), "neutral"],
      [closing([8], "owner/repo", 2), "neutral"],
      [{ totalCount: 1, nodes: [null] }, "neutral"],
      [null, "neutral"],
    ] as const;
    for (const [closingIssuesReferences, conclusion] of cases) {
      const { f, github } = await approved();
      github.own = pullOf(PR, CHILD, { closingIssuesReferences });
      await receive(f);
      expect(github.conclusions, JSON.stringify(closingIssuesReferences)).toEqual([conclusion]);
    }
  });

  it("ほかの待つ理由は、方針があっても外さない", async () => {
    const cases: Partial<ApprovalGithub>[] = [
      { own: pullOf(PR, CHILD, { baseRefName: "side" }) },
      { own: pullOf(PR, CHILD, edited([CHILD], 101)) },
      { others: [pullOf(6, CHILD)] },
      { files: [{ filename: LIST }], lists: { [FORK]: {}, [HEAD]: { "src/a.ts": 30 } } },
    ];
    for (const given of cases) {
      const { f, github } = await approved();
      Object.assign(github, given);
      await receive(f);
      expect(github.conclusions, JSON.stringify(given)).toEqual(["neutral"]);
    }
  });

  it("取り消しと期限切れの後は、毎時の判定し直しで待つ側に戻す", async () => {
    const revoke = "UPDATE policy_approvals SET revoked_at = 1";
    const ends = [() => env.DB.exec(revoke), (f: Factory) => f.advance(24 * 3_600_000)];
    for (const end of ends) {
      const { f, github } = await approved();
      await receive(f);
      await end(f);
      await runReconcile(f.workerEnv(), f.github.fetch);
      await f.pump();
      expect(github.conclusions).toEqual(["success", "neutral"]);
    }
  });

  it("D1 か親の Issue を読めなければ、success にしない", async () => {
    const { f, github } = await approved();
    github.fixed["/issues/8/parent"] = () => new Response(null, { status: 502 });
    await receive(f);
    expect(github.conclusions).toEqual(["neutral"]);
    await env.DB.exec("ALTER TABLE policy_approvals RENAME TO policy_approvals_away");
    try {
      const broken = await setUp();
      broken.github.own = pullOf(PR, CHILD);
      await receive(broken.f);
      expect(broken.github.conclusions).toEqual(["neutral"]);
    } finally {
      await env.DB.exec("ALTER TABLE policy_approvals_away RENAME TO policy_approvals");
    }
  });
});

describe("AI の回に変えさせないファイル", () => {
  const AI = { headRefName: "claude/issue-7" };
  const NONE = pullOf(PR, "区分: 変わらない — 整理", AI);
  const guarded = async (vars: object, given: Partial<ApprovalGithub> = {}) => {
    const { f, github } = await setUp();
    f.extraVars = { ...f.extraVars, ...vars };
    Object.assign(github, { own: NONE, ...given });
    return { f, github };
  };
  const judge = async (vars: object, given: Partial<ApprovalGithub> = {}) => {
    const { f, github } = await guarded(vars, given);
    await receive(f, "synchronize");
    expect(github.runs).toHaveLength(1);
    return github.runs[0];
  };
  const PATHS = { PROTECTED_PATHS: ".claude/,AGENTS.md" };
  const touched = { files: [{ filename: "src/a.ts" }, { filename: ".claude/settings.json" }] };

  it("AI の回の PR が変えていれば待たせ、当たったファイルを、区分の理由より先に出す", async () => {
    for (const body of ["区分: 変わらない — 整理", WEAKER, "本文"]) {
      const run = await judge(PATHS, { ...touched, own: pullOf(PR, body, AI) });
      expect(run).toMatchObject({ conclusion: "neutral" });
      expect(run?.summary).toContain(".claude/settings.json");
    }
  });

  it("消した・名前を替えたファイルも、前の名前で当てる", async () => {
    const files = [{ filename: "docs/a.md", previous_filename: "AGENTS.md" }];
    expect(await judge(PATHS, { files })).toMatchObject({ conclusion: "neutral" });
  });

  it("変えていない・設定が無い・Issue のブランチの形でない PR は、今までと同じ", async () => {
    expect(await judge(PATHS)).toMatchObject({ conclusion: "success" });
    expect(await judge({}, touched)).toMatchObject({ conclusion: "success" });
    const own = pullOf(PR, SMALL);
    expect(await judge(PATHS, { ...touched, own })).toMatchObject({ conclusion: "success" });
  });

  it("後からの push で変えたら success を替え、戻したら success に戻す", async () => {
    const { f, github } = await guarded(PATHS);
    await receive(f, "opened");
    github.files = touched.files;
    await receive(f, "synchronize");
    github.files = [{ filename: "src/a.ts" }];
    await receive(f, "synchronize");
    expect(github.conclusions).toEqual(["success", "neutral", "success"]);
  });

  it("差分が 300 件に達したら、変えたとみなす", async () => {
    const files = Array.from({ length: 300 }, (_, i) => ({ filename: `f${i}` }));
    const run = await judge(PATHS, { files });
    expect(run).toMatchObject({ conclusion: "neutral" });
    expect(run?.summary).toContain("確かめきれない");
  });

  it("同じ頭の commit を持つ AI の回の PR があれば、別のブランチの PR を判定しても success にしない", async () => {
    const own = pullOf(PR, SMALL);
    const same = await judge(PATHS, { ...touched, own, others: [pullOf(6, SMALL, AI)] });
    expect(same).toMatchObject({ conclusion: "neutral" });
    const others = [pullOf(6, SMALL, { ...AI, headRefOid: NEXT })];
    expect(await judge(PATHS, { ...touched, own, others })).toMatchObject({
      conclusion: "success",
    });
  });

  it("読めない項目・文字列でない値・台帳を読めない間は、変えていなくても待たせ、わけを出す", async () => {
    const cases: [object, string][] = [
      [{ PROTECTED_PATHS: "AGENTS.md,/docs" }, "「/docs」"],
      [{ unreadSettings: "not-string" }, "文字列でない"],
      [{ unreadSettings: "unavailable" }, "台帳を読めない"],
    ];
    for (const [vars, reason] of cases) {
      const run = await judge(vars);
      expect(run).toMatchObject({ conclusion: "neutral" });
      expect(run?.summary).toContain(reason);
      expect(await judge(vars, { own: pullOf(PR, SMALL) })).toMatchObject({
        conclusion: "success",
      });
    }
  });

  describe("settings が壊れて Merge Mode も読めないとき", () => {
    const BROKEN = { MERGE_MODE: "", unreadSettings: "malformed" };

    it("AI の回の PR にだけ neutral を書き、毎時の判定し直しでも前の success を替える", async () => {
      expect((await judge(BROKEN))?.summary).toContain("settings");

      const { f, github } = await guarded({});
      await receive(f);
      f.extraVars = { ...f.extraVars, ...BROKEN };
      await runReconcile(f.workerEnv(), f.github.fetch);
      await f.pump();
      expect(github.conclusions).toEqual(["success", "neutral"]);
    });

    it("ほかの PR には、GitHub に聞けなかったときも何も書かない", async () => {
      const { f, github } = await guarded(BROKEN, { own: pullOf(PR, SMALL) });
      github.broken.push(() => new Response(null, { status: 502 }));
      await receive(f);
      await f.advance(15 * 60_000);
      await f.pump();
      expect(github.broken).toEqual([]);
      expect(github.runs).toEqual([]);
    });

    it("AI の回の PR と分かった後の失敗では、success を残さず、後で受け直す", async () => {
      const { f, github } = await guarded(BROKEN);
      github.onWrite = () => {
        github.onWrite = () => undefined;
        github.broken.push(() => new Response(null, { status: 502 }));
      };
      await receive(f);
      await f.advance(15 * 60_000);
      await f.pump();
      expect(new Set(github.conclusions)).toEqual(new Set(["neutral"]));
      expect(github.runs.at(-1)?.summary).toContain("settings");
    });
  });
});

const ISSUE = 7;
const OWNER = "dev-a";
const LIGHT = "区分: 変わらない — 整理";
const PATHS = { PROTECTED_PATHS: "AGENTS.md" };
const TOUCHED = [{ filename: "AGENTS.md" }];
const RETRY_MS = 15 * 60_000;

/** Issue に着手の札を付けた人がいて、その Issue のブランチの PR が開いている */
const opened = async (
  vars: object = PATHS,
  { pull = {}, own = {}, mode = "live" as Mode, body = LIGHT } = {},
) => {
  const { f, github } = await setUp(mode);
  f.extraVars = { ...f.extraVars, ...vars };
  github.files = TOUCHED;
  github.own = pullOf(PR, body, { headRefName: `claude/issue-${ISSUE}`, ...own });
  f.github.labels.set(ISSUE, new Set(["state:working"]));
  f.github.issueAssignees.set(ISSUE, [OWNER]);
  await f.webhook({
    event: "issues",
    payload: {
      action: "labeled",
      issue: {
        number: ISSUE,
        state: "open",
        updated_at: new Date(f.now).toISOString(),
        labels: [{ name: "state:working" }],
        assignees: [{ login: OWNER }],
        user: { login: "dev-z" },
      },
      label: { name: "state:working" },
      sender: { login: OWNER },
    },
  });
  await f.pump();
  const real: FakePull = {
    number: PR,
    ref: github.own.headRefName,
    sha: HEAD,
    state: "open",
    draft: false,
    mergedAt: null,
    body,
    ...pull,
  };
  f.github.pulls.push(real);
  return { f, github, real };
};
const asks = (f: Factory) =>
  f.github.writes.filter((w) => w.path.endsWith(`/pulls/${PR}/requested_reviewers`)).length;
const records = () =>
  rows<{ kind: string; login: string | null; result: string; reason: string | null }>(
    "SELECT kind, login, result, reason FROM pull_people_writes WHERE issue = ? AND pr = ? ORDER BY at, rowid",
    ISSUE,
    PR,
  );
const record = (
  result: string,
  httpStatus: number | null,
  { attempts = 1, repository = "owner/repo" } = {},
) =>
  env.DB.prepare(
    `INSERT INTO pull_people_writes
       (repository, id, issue, pr, kind, login, result, http_status, attempts, at)
     VALUES (?, ?, ?, ?, 'reviewer', ?, ?, ?, ?, 0)`,
  )
    .bind(repository, crypto.randomUUID(), ISSUE, PR, OWNER, result, httpStatus, attempts)
    .run();
const recheck = async (f: Factory) => {
  await runReconcile(f.workerEnv(), f.github.fetch);
  await f.pump();
};

describe("変えさせないファイルで待つ PR のレビュー", () => {
  it("当たったファイル・読めない設定・読み切れない差分のどれでも、軽い区分のまま、持ち主に頼む。担当者は足さない", async () => {
    const many = Array.from({ length: 300 }, (_, i) => ({ filename: `f${i}` }));
    const cases: [object, { filename: string }[]][] = [
      [PATHS, TOUCHED],
      [{ PROTECTED_PATHS: "/docs" }, []],
      [{ unreadSettings: "not-string" }, []],
      [{ MERGE_MODE: "", unreadSettings: "malformed" }, []],
      [PATHS, many],
    ];
    for (const [vars, files] of cases) {
      await clearRecords();
      const { f, github, real } = await opened(vars);
      github.files = files;
      await receive(f, "ready_for_review");
      expect(github.conclusions).toEqual(["neutral"]);
      expect(real.requested).toEqual([OWNER]);
      expect(real.assignees).toBeUndefined();
      expect(await records()).toEqual([
        { kind: "reviewer", login: OWNER, result: "written", reason: null },
      ]);
    }
  });

  it("Ready の後の push で当たったときも頼み、区分の理由と両方に当たっても頼む", async () => {
    for (const body of [LIGHT, WEAKER]) {
      await clearRecords();
      const { f, github, real } = await opened(PATHS, { body });
      github.files = [{ filename: "src/a.ts" }];
      await receive(f, "ready_for_review");
      expect(asks(f)).toBe(0);
      github.files = TOUCHED;
      await receive(f, "synchronize");
      expect(real.requested).toEqual([OWNER]);
    }
  });

  it("もう一度判定しても、レビューを終えて一覧から消えていても、頼み直さない", async () => {
    const { f, real } = await opened();
    await receive(f, "ready_for_review");
    real.requested = [];
    await receive(f, "synchronize");
    await recheck(f);
    expect(asks(f)).toBe(1);
    expect(await records()).toHaveLength(1);
  });

  it("Ready のときに頼んでいれば頼まず、障害か回数の上限で受け直しをあきらめた記録なら頼む", async () => {
    const cases: [string, number | null, number, number][] = [
      ["written", 201, 1, 0],
      ["skipped", null, 1, 0],
      ["gave-up", 422, 1, 0],
      ["gave-up", 403, 1, 0],
      ["gave-up", 503, GITHUB_SYNC_MAX_ATTEMPTS, 1],
      ["gave-up", 429, GITHUB_SYNC_MAX_ATTEMPTS, 1],
      ["gave-up", 403, GITHUB_SYNC_MAX_ATTEMPTS, 1],
    ];
    for (const [result, status, attempts, count] of cases) {
      await clearRecords();
      await record(result, status, { attempts });
      const { f } = await opened();
      await receive(f, "ready_for_review");
      expect(asks(f), `${result} ${status}`).toBe(count);
    }
  });

  it("別のリポジトリの同じ番号の記録は、頼んだことにしない", async () => {
    await record("written", 201, { repository: "owner/other" });
    const { f } = await opened();
    await receive(f, "ready_for_review");
    expect(asks(f)).toBe(1);
  });
});

describe("変えさせないファイルで待つ PR のレビューを、後から頼むとき", () => {
  it("draft の間は頼まず記録も残さず、Ready になった後の判定で頼む", async () => {
    const { f, github, real } = await opened(PATHS, { pull: { draft: true } });
    await receive(f, "opened");
    expect(github.conclusions).toEqual(["neutral"]);
    expect(asks(f)).toBe(0);
    expect(await records()).toEqual([]);
    real.draft = false;
    await receive(f, "ready_for_review");
    expect(real.requested).toEqual([OWNER]);
  });

  it("毎時の判定し直しでは、同じ答えが付いていてチェックを書かなくても、まだなら頼む", async () => {
    const { f, github, real } = await opened(PATHS, { pull: { draft: true } });
    await receive(f, "opened");
    real.draft = false;
    await recheck(f);
    expect(github.runs).toHaveLength(1);
    expect(real.requested).toEqual([OWNER]);
  });

  it("依頼が一時的に失敗したら受け直して頼み、チェックの答えは変えない", async () => {
    const { f, github, real } = await opened();
    const path = `/pulls/${PR}/requested_reviewers`;
    github.fixed[path] = () => new Response(null, { status: 503 });
    await receive(f, "ready_for_review");
    expect(real.requested).toBeUndefined();
    delete github.fixed[path];
    await f.advance(RETRY_MS);
    await f.pump();
    expect(real.requested).toEqual([OWNER]);
    expect(new Set(github.runs.map((run) => `${run.conclusion} ${run.summary}`)).size).toBe(1);
    expect(github.conclusions).toContain("neutral");
    expect((await records()).map((r) => r.result)).toEqual(["retry", "written"]);
  });

  it("依頼の前に PR を読めなくても、受け直して頼む", async () => {
    const { f, github, real } = await opened();
    github.fixed[`/pulls/${PR}`] = () => new Response(null, { status: 502 });
    await receive(f, "ready_for_review");
    expect(asks(f)).toBe(0);
    delete github.fixed[`/pulls/${PR}`];
    await f.advance(RETRY_MS);
    await f.pump();
    expect(real.requested).toEqual([OWNER]);
    expect(new Set(github.runs.map((run) => run.summary)).size).toBe(1);
  });

  it("頼んだ記録を D1 から読めなければ頼まず、毎時の判定し直しで頼む", async () => {
    const { f, real } = await opened();
    await env.DB.exec("ALTER TABLE pull_people_writes RENAME TO hidden_writes");
    try {
      await receive(f, "ready_for_review");
      expect(asks(f)).toBe(0);
    } finally {
      await env.DB.exec("ALTER TABLE hidden_writes RENAME TO pull_people_writes");
    }
    await recheck(f);
    expect(real.requested).toEqual([OWNER]);
  });

  it("設定が無い・当たらない・ほかの理由だけで待つ・同じ commit の別の PR のせいで待つ PR と、影では頼まない", async () => {
    const cases: Parameters<typeof opened>[] = [
      [{}],
      [{ PROTECTED_PATHS: "docs" }],
      [{}, { body: WEAKER }],
      [PATHS, { own: { headRefName: "topic" } }],
      [PATHS, { mode: "shadow" }],
    ];
    for (const [vars, given] of cases) {
      await clearRecords();
      const { f, github } = await opened(vars, given);
      github.others = [pullOf(6, LIGHT, { headRefName: `claude/issue-${ISSUE}` })];
      await receive(f, "ready_for_review");
      expect(asks(f)).toBe(0);
      expect(await records()).toEqual([]);
    }
  });

  it("持ち主が PR の作者なら頼まず、そのことを 1 回だけ残す", async () => {
    const { f } = await opened(PATHS, { pull: { author: OWNER } });
    await receive(f, "ready_for_review");
    await recheck(f);
    expect(asks(f)).toBe(0);
    expect(await records()).toEqual([
      { kind: "reviewer", login: null, result: "skipped", reason: "author" },
    ]);
  });
});

describe("複雑度の例外の一覧", () => {
  const changed = [{ filename: LIST }, { filename: "src/b.ts", previous_filename: "src/a.ts" }];
  const cases: [string, Partial<ApprovalGithub>, string][] = [
    [
      "増えた",
      { files: changed, lists: { [FORK]: { "src/a.ts": 20 }, [HEAD]: { "src/a.ts": 21 } } },
      "neutral",
    ],
    [
      "減った",
      { files: changed, lists: { [FORK]: { "src/a.ts": 20 }, [HEAD]: { "src/a.ts": 19 } } },
      "success",
    ],
    [
      "ファイルの名前を変えただけ",
      { files: changed, lists: { [FORK]: { "src/a.ts": 20 }, [HEAD]: { "src/b.ts": 20 } } },
      "success",
    ],
    [
      "一覧の名前を変えた",
      {
        files: [{ filename: "old.json", previous_filename: LIST }],
        lists: { [FORK]: { "src/a.ts": 20 } },
      },
      "neutral",
    ],
    ["消した", { files: changed, lists: { [FORK]: { "src/a.ts": 20 } } }, "neutral"],
    ["一覧の無いリポジトリに足した", { files: changed, lists: { [HEAD]: {} } }, "success"],
    [
      "ファイルが多くて読み切れない",
      {
        files: Array.from({ length: 300 }, (_, i) => ({ filename: `f${i}` })),
        lists: { [FORK]: {}, [HEAD]: { "src/a.ts": 21 } },
      },
      "neutral",
    ],
  ];
  for (const [name, given, conclusion] of cases) {
    it(`${name}: ${conclusion}`, async () => {
      const { f, github } = await setUp();
      Object.assign(github, given);
      await receive(f);
      expect(github.conclusions).toEqual([conclusion]);
    });
  }

  it("比べられなければ neutral にし、後で受け直す", async () => {
    const { f, github } = await setUp();
    github.compareStatus = 502;
    await receive(f);
    github.compareStatus = 200;
    await f.advance(15 * 60_000);
    await f.pump();
    expect(github.conclusions).toEqual(["neutral", "success"]);
  });
});

describe("読んでから書くまでに PR が替わったとき", () => {
  it("書いた success を残さず、新しい本文と commit で書き直す", async () => {
    const { f, github } = await setUp();
    github.onWrite = () => {
      github.own = pullOf(PR, RISKY, { headRefOid: NEXT });
    };
    await receive(f);
    expect(github.runs.map((run) => [run.head_sha, run.conclusion])).toEqual([
      [HEAD, "success"],
      [NEXT, "neutral"],
    ]);
  });

  it("確かめ直せなければ neutral にし、後で受け直す", async () => {
    const { f, github } = await setUp();
    github.onWrite = () => {
      github.onWrite = () => undefined;
      github.broken.push(() => new Response(null, { status: 502 }));
    };
    await receive(f);
    expect(github.conclusions).toEqual(["success", "neutral"]);
    await f.advance(15 * 60_000);
    await f.pump();
    expect(github.conclusions).toEqual(["success", "neutral", "success"]);
  });
});

describe("答えが決まらないとき", () => {
  it("読むたびに替わり続けたら、success を残さず、後で受け直す", async () => {
    const { f, github } = await setUp();
    github.own = pullOf(PR, RISKY);
    github.onWrite = () => {
      github.own = pullOf(PR, github.own.body === RISKY ? SMALL : RISKY);
    };
    await receive(f);
    expect(github.conclusions).toEqual(["neutral", "success", "neutral"]);
    github.onWrite = () => undefined;
    github.own = pullOf(PR, SMALL);
    await f.advance(15 * 60_000);
    await f.pump();
    expect(github.conclusions.at(-1)).toBe("success");
  });

  it("書いた後の読み直しで通信が切れても、success を残さない", async () => {
    const { f, github } = await setUp();
    github.onWrite = () => {
      github.onWrite = () => undefined;
      github.broken.push(() => {
        throw new TypeError("network");
      });
    };
    await receive(f);
    expect(github.conclusions).toEqual(["success", "neutral"]);
  });

  it("PR と commit の頭が合うまでは、success を書かない", async () => {
    const { f, github } = await setUp();
    github.commit = NEXT;
    await receive(f);
    github.commit = null;
    await f.advance(15 * 60_000);
    await f.pump();
    expect(github.conclusions).toEqual(["neutral", "success"]);
  });
});

describe("GitHub が答えないとき", () => {
  it("一時的な失敗と、欠けた答えでは、前の success を残さないように neutral にし、後で受け直す", async () => {
    const answers = [
      () => new Response(null, { status: 502 }),
      () => Response.json({ errors: [{ message: "x" }] }),
      () => Response.json({ data: { repository: null } }),
    ];
    for (const answer of answers) {
      const { f, github } = await setUp();
      github.broken.push(answer);
      await receive(f);
      expect(github.runs).toMatchObject([{ head_sha: HEAD, conclusion: "neutral" }]);
      await f.advance(15 * 60_000);
      await f.pump();
      expect(github.conclusions).toEqual(["neutral", "success"]);
    }
  });

  it("neutral も書けなければ、元の失敗がやり直せないものでも、後で受け直す", async () => {
    const { f, github } = await setUp();
    github.compareStatus = 404;
    github.writeStatus = 502;
    await receive(f);
    github.compareStatus = 200;
    github.writeStatus = 201;
    await f.advance(15 * 60_000);
    await f.pump();
    expect(github.conclusions).toEqual(["success"]);
  });

  it("App のトークンを作れなければ、個人のトークンでは書かず、後で受け直す", async () => {
    const { f, github } = await setUp();
    const good = f.extraVars;
    f.extraVars = { ...good, GITHUB_APP_ID: "999", GITHUB_APP_PRIVATE_KEY: "鍵ではない" };
    await receive(f);
    expect(github.runs).toEqual([]);
    f.extraVars = good;
    await f.advance(15 * 60_000);
    await f.pump();
    expect(github.conclusions).toEqual(["success"]);
  });

  it("App に権限が無ければ、あきらめる", async () => {
    const { f, github } = await setUp();
    github.writeStatus = 403;
    await receive(f);
    github.writeStatus = 201;
    await f.advance(60 * 60_000);
    await f.pump();
    expect(github.runs).toEqual([]);
  });
});
