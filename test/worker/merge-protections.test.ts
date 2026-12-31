/**
 * マージの決まりのチェックを、App の名前で書く。受け口から写しのキュー・受け手・偽の GitHub まで通して確かめる。値はすべて作り物。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
const APP_ID = 12345;
const CONFIG = `merge_protections:
  - name: 日本語の名前
    if: true
    success_conditions:
      - label=ok
      - check-success=@github-actions/ci
`;

type Run = {
  id?: number;
  check_suite?: { id: number };
  details_url?: string;
  name: string;
  status: string;
  conclusion: string | null;
  app: { id: number; slug: string };
  output: { summary: string };
};

const ci = (conclusion: string | null): Run => ({
  id: 1,
  check_suite: { id: 1 },
  details_url: "https://github.com/owner/repo/actions/runs/5/job/6",
  name: "ci",
  status: conclusion === null ? "in_progress" : "completed",
  conclusion,
  app: { id: 15368, slug: "github-actions" },
  output: { summary: "" },
});

const base64 = (text: string): string => {
  const bytes = new TextEncoder().encode(text);
  return btoa(Array.from(bytes, (byte) => String.fromCodePoint(byte)).join(""));
};

class ProtectionsGithub {
  config: string | null = CONFIG;
  /** PR が開いているか */
  open = true;
  labels = ["ok"];
  ci: Run = ci("success");
  extra: Run[] = [];
  readonly written: Run[] = [];
  /** この口は、置いた status で失敗する */
  readonly broken = new Map<string, number>();
  file = "a.ts";
  onWrite = (): void => undefined;
  /** コメントの一覧を読まれたとき */
  onComments = (): void => undefined;
  head = HEAD;
  comments: { body: string; performed_via_github_app: { id: number } | null }[] = [];

  async answer(path: string, request: Request): Promise<Response | null> {
    const status = this.broken.get(path);
    if (status !== undefined) return new Response(null, { status });
    if (path === "/check-runs") return this.write(await request.json<Omit<Run, "app">>());
    if (path === "/issues/41/comments" && request.method === "POST") {
      const { body } = await request.json<{ body: string }>();
      this.comments.push({ body, performed_via_github_app: { id: APP_ID } });
      return Response.json({}, { status: 201 });
    }
    if (path === "/issues/41/comments") this.onComments();
    if (path.startsWith("/contents/"))
      return path === "/contents/.mergify.yml" && this.config !== null
        ? Response.json({ content: base64(this.config) })
        : new Response(null, { status: 404 });
    const body = this.read(path);
    return body === undefined ? null : Response.json(body);
  }

  private write(run: Omit<Run, "app">): Response {
    const app = { id: APP_ID, slug: "n-factory-orchestrator" };
    // 毎時の突き合わせは、checks-passed も書く（checks-passed.test.ts）
    if (run.name !== "Trunk Merge Protection") return Response.json({}, { status: 201 });
    this.written.push({ ...run, conclusion: run.conclusion ?? null, app });
    this.onWrite();
    return Response.json({}, { status: 201 });
  }

  private read(path: string): unknown {
    const repo = { full_name: "owner/repo", default_branch: "main" };
    const pull = {
      number: 41,
      state: "open",
      title: "例",
      body: null,
      draft: false,
      changed_files: 1,
      user: { login: "someone" },
      labels: this.labels.map((name) => ({ name })),
      head: { ref: "topic", sha: this.head, repo },
      base: { ref: "main", repo },
    };
    const answers: Record<string, unknown> = {
      "/pulls": this.open ? [pull] : [],
      "/pulls/41": pull,
      "/pulls/41/files": [{ filename: this.file }],
      "/pulls/41/reviews": [],
      [`/commits/${HEAD}/check-runs`]: {
        check_runs: [this.ci, ...this.extra, ...this.written.slice(-1)],
      },
      "/actions/runs": {
        workflow_runs: [
          { check_suite_id: 1, path: ".github/workflows/ci.yml", event: "pull_request" },
          { check_suite_id: 9, path: ".github/workflows/other.yml", event: "pull_request" },
        ],
      },
      "/issues/41/comments": this.comments,
      [`/commits/${HEAD}/statuses`]: [],
      [`/compare/main...${HEAD}`]: { behind_by: 0 },
    };
    return answers[path];
  }

  get answers(): (string | null)[] {
    return this.written.map((run) => run.conclusion ?? run.status);
  }
}

async function setUp(mode: Mode = "live") {
  const f = await Factory.create(mode);
  f.extraVars = {
    TRUNK_MERGE_PROTECTION: "true",
    GITHUB_APP_ID: String(APP_ID),
    GITHUB_APP_PRIVATE_KEY: await testAppPem(),
  };
  const github = new ProtectionsGithub();
  const rest = f.github.fetch;
  f.github.fetch = async (input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname.replace(/^\/repos\/[^/]+\/[^/]+/u, "");
    return (await github.answer(decodeURIComponent(path), request.clone())) ?? rest(request);
  };
  return { f, github };
}

const PULL = {
  number: 41,
  state: "open",
  head: { ref: "topic", sha: HEAD },
  base: { ref: "main" },
};

async function receive(f: Factory, event = "pull_request", action = "labeled"): Promise<void> {
  const subject =
    event === "check_suite"
      ? { check_suite: { head_sha: HEAD, conclusion: "success", pull_requests: [] } }
      : { pull_request: PULL };
  const payload = { action, ...subject, sender: { login: "someone" } };
  expect((await f.webhook({ event, payload })).status).toBe(200);
  await f.pump();
}

describe("マージの決まりのチェック", () => {
  it("満たせば success、待ちは in_progress、満たさなければ failure を書く", async () => {
    const { f, github } = await setUp();
    await receive(f);
    github.ci = ci(null);
    await receive(f);
    await receive(f, "check_suite", "completed");
    github.labels = [];
    await receive(f);
    expect(github.answers).toEqual(["success", "in_progress", "failure"]);
    expect(github.written[2]).toMatchObject({ name: "Trunk Merge Protection", head_sha: HEAD });
    expect(github.written[2]?.output.summary).toContain("日本語の名前");
  });

  it("チェックの組の終わりでも判定し、同じ答えは書き足さない", async () => {
    const { f, github } = await setUp();
    await receive(f, "check_suite", "completed");
    await receive(f, "check_suite", "completed");
    await receive(f, "pull_request_review", "submitted");
    expect(github.answers).toEqual(["success"]);
  });

  it("影・閉じた PR・途中の組・PR の無い commit では書かない", async () => {
    const shadow = await setUp("shadow");
    await receive(shadow.f);
    const { f, github } = await setUp();
    await receive(f, "pull_request", "closed");
    await receive(f, "check_suite", "requested");
    github.open = false;
    await receive(f, "check_suite", "completed");
    github.broken.set("/contents/.mergify.yml", 502);
    await receive(f, "check_suite", "completed");
    expect([...shadow.github.written, ...github.written]).toEqual([]);
  });

  it("書く間に PR が替われば、書き直す", async () => {
    const { f, github } = await setUp();
    github.onWrite = () => {
      github.labels = [];
    };
    await receive(f);
    expect(github.answers).toEqual(["success", "failure"]);
  });

  it("替わり続ければ、success を残さず、後で受け直す", async () => {
    const { f, github } = await setUp();
    github.onWrite = () => {
      github.labels = github.labels.length > 0 ? [] : ["ok"];
    };
    await receive(f);
    expect(github.answers.at(-1)).toBe("failure");
    github.onWrite = () => undefined;
    github.labels = ["ok"];
    await f.advance(15 * 60_000);
    await f.pump();
    expect(github.answers.at(-1)).toBe("success");
  });

  it("読めなければ、前の success を残さず、後で受け直す", async () => {
    const { f, github } = await setUp();
    await receive(f);
    github.broken.set("/pulls/41/files", 502);
    await receive(f);
    expect(github.answers).toEqual(["success", "failure"]);
    github.broken.clear();
    await f.advance(15 * 60_000);
    await f.pump();
    expect(github.answers.at(-1)).toBe("success");
  });

  it("設定を入れていないリポジトリには書かない", async () => {
    const { f, github } = await setUp();
    delete f.extraVars["TRUNK_MERGE_PROTECTION"];
    await receive(f);
    expect(github.written).toEqual([]);
  });

  it("読めない設定は通さず、自分の書いたチェックの出来事が届いても、書き足さない", async () => {
    const { f, github } = await setUp();
    const unreadable = "merge_protections_settings: { auto_merge_conditions: false }";
    for (const config of ["merge_protections: 1", unreadable]) {
      github.config = config;
      await receive(f);
      await receive(f, "check_suite", "completed");
    }
    expect(github.answers).toEqual(["failure"]);
  });

  it("毎時の突き合わせは、main の設定だけが替わった PR を判定し直し、設定を入れていなければ積まない", async () => {
    const { f, github } = await setUp();
    await receive(f);
    const recheck = async () => {
      await runReconcile(f.workerEnv(), f.github.fetch);
      await f.pump();
    };
    github.config = CONFIG.replace("label=ok", "label=other");
    await recheck();
    expect(github.answers).toEqual(["success", "failure"]);
    github.config = CONFIG;
    delete f.extraVars["TRUNK_MERGE_PROTECTION"];
    await recheck();
    expect(github.answers).toEqual(["success", "failure"]);
  });

  it("自分で列に入れる条件に合うかを、チェックの中身に出す。合否は変えない", async () => {
    const { f, github } = await setUp();
    github.config = `${CONFIG}merge_protections_settings:\n  auto_merge_conditions:\n    - base=main\n`;
    await receive(f);
    github.config = github.config.replace("- base=main", "- base=other");
    await receive(f);
    expect(github.answers).toEqual(["success", "success"]);
    expect(github.written.map((run) => run.output.summary.split("### ").at(-1))).toEqual([
      "Trunk Auto Merge #41: 列に入れる（条件は満たした）",
      "Trunk Auto Merge #41: まだ入れない（条件は満たしていない）\n- `base=other`",
    ]);
  });

  it("設定を消したら、前の failure を残さない", async () => {
    const { f, github } = await setUp();
    github.labels = [];
    await receive(f);
    github.config = null;
    await receive(f);
    expect(github.answers).toEqual(["failure", "neutral"]);
  });

  it("まとめて受けた頼みは、1 回に 1 つの commit だけ判定し、同じ commit は 1 つにまとめ、ほかは間を空けて積み直す", async () => {
    const { f, github } = await setUp();
    const ask = (sha: string) => ({ body: { kind: "protections-check" as const, sha } });
    const other = "b2".repeat(20);
    await f.workerEnv().GITHUB_SYNC_QUEUE.sendBatch([ask(HEAD), ask(other), ask(HEAD), ask(other)]);
    await f.pump();
    expect(github.answers).toEqual(["success"]);
    expect(f.statusQueue.map((m) => m.body)).toEqual([ask(other).body]);
    await f.advance(10_000);
    await f.pump();
    expect(f.statusQueue).toEqual([]);
  });

  it("同じ名前のジョブを別のワークフローに足しても、元のジョブの失敗を隠せない", async () => {
    const { f, github } = await setUp();
    github.ci = ci("failure");
    github.extra = [{ ...ci("success"), id: 9, check_suite: { id: 9 } }];
    await receive(f);
    expect(github.answers).toEqual(["failure"]);
  });
});

describe("App のトークンを作れないとき", () => {
  it.each([
    [422, 0],
    [502, 1],
  ])("答えが %i なら、受け直しは %i 件", async (status, left) => {
    forgetReadTokens();
    const { f, github } = await setUp();
    const rest = f.github.fetch;
    f.github.fetch = (input, init) =>
      new Request(input, init).url.endsWith("/access_tokens")
        ? Promise.resolve(new Response(null, { status }))
        : rest(input, init);
    await receive(f);
    forgetReadTokens();
    expect(github.answers).toEqual([]);
    expect(f.statusQueue).toHaveLength(left);
  });
});

describe("古い答えを残さない", () => {
  it("設定を変える PR がマージされたら、開いている PR を判定し直す。ほかの PR のマージと、マージせずに閉じたときはしない", async () => {
    const { f, github } = await setUp();
    await receive(f);
    github.config = CONFIG.replace("label=ok", "label=other");
    const close = async (merged: boolean) => {
      const pull = { ...PULL, state: "closed", merged };
      const payload = { action: "closed", pull_request: pull, sender: { login: "someone" } };
      await f.webhook({ event: "pull_request", payload });
      await f.pump();
    };
    await close(true);
    github.file = ".mergify.yml";
    await close(false);
    expect(github.answers).toEqual(["success"]);
    await close(true);
    expect(github.answers).toEqual(["success", "failure"]);
  });

  it("PR の一覧を読めなければ、前に答えを書いた commit にだけ「判定できない」を書く", async () => {
    const { f, github } = await setUp();
    github.broken.set("/pulls", 502);
    await receive(f, "check_suite", "completed");
    expect(github.answers).toEqual([]);
    github.broken.clear();
    await receive(f);
    github.broken.set("/pulls", 502);
    await receive(f);
    expect(github.answers).toEqual(["success", "failure"]);
  });
});

describe("Trunk Auto Merge", () => {
  const AUTO = `${CONFIG}merge_protections_settings:\n  auto_merge_conditions:\n    - base=main\n`;

  async function setUpAuto(vars: Record<string, string> = {}, mode: Mode = "live") {
    const { f, github } = await setUp(mode);
    f.extraVars = { ...f.extraVars, TRUNK_AUTO_MERGE: "true", MERGE_QUEUE_CHECK: "none", ...vars };
    github.config = AUTO;
    return { f, github };
  }

  it("決まりと条件を満たした PR を、頭の commit ごとに 1 回だけ、コメントで列に入れる", async () => {
    const { f, github } = await setUpAuto();
    github.labels = [];
    await receive(f);
    expect(github.comments).toEqual([]);
    github.labels = ["ok"];
    await receive(f);
    await receive(f, "check_suite", "completed");
    expect(github.comments).toHaveLength(1);
    expect(github.comments[0]?.body).toMatch(new RegExp(`^/trunk merge\n[^]*${HEAD}`, "u"));
  });

  it("前の commit の頼みと、ほかの人の書いた印は、頼んだことに数えない", async () => {
    const { f, github } = await setUpAuto();
    await receive(f);
    const [asked] = github.comments;
    github.comments = [
      { body: asked!.body, performed_via_github_app: null },
      { ...asked!, body: asked!.body.replace(HEAD, "b2".repeat(20)) },
    ];
    await receive(f);
    expect(github.comments).toHaveLength(3);
  });

  it("書く直前に頭の commit が替わっていれば、頼まない", async () => {
    const { f, github } = await setUpAuto();
    github.onComments = () => {
      github.head = "b2".repeat(20);
    };
    await receive(f);
    expect(github.comments).toEqual([]);
  });

  it("条件に合わない・Mergify の列・設定が切・影では、入れない", async () => {
    const other = await setUpAuto();
    other.github.config = AUTO.replace("- base=main", "- base=other");
    const cases = [
      other,
      await setUpAuto({ MERGE_QUEUE_CHECK: "Mergify Merge Queue" }),
      await setUpAuto({ TRUNK_AUTO_MERGE: "false" }),
      await setUpAuto({ TRUNK_MERGE_PROTECTION: "false" }),
      await setUpAuto({}, "shadow"),
    ];
    for (const { f, github } of cases) {
      await receive(f);
      expect(github.comments).toEqual([]);
    }
  });

  it("コメントを書けなければ、合否の答えは変えず、後で頼み直す", async () => {
    const { f, github } = await setUpAuto();
    github.broken.set("/issues/41/comments", 502);
    await receive(f);
    expect(github.answers).toEqual(["success"]);
    github.broken.clear();
    await f.advance(15 * 60_000);
    await f.pump();
    expect(github.answers).toEqual(["success"]);
    expect(github.comments).toHaveLength(1);
  });
});
