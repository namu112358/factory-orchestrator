/**
 * マージの決まりのチェックを、App の名前で書く。受け口から写しのキュー・受け手・偽の GitHub まで通して確かめる。値はすべて作り物。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { testAppPem } from "./support/app-key.ts";
import { clearRecords, Factory, type Mode } from "./support/factory.ts";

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
  labels = ["ok"];
  ci: Run = ci("success");
  extra: Run[] = [];
  readonly written: Run[] = [];
  /** この口は、置いた status で失敗する */
  readonly broken = new Map<string, number>();
  onWrite = (): void => undefined;

  async answer(path: string, request: Request): Promise<Response | null> {
    const status = this.broken.get(path);
    if (status !== undefined) return new Response(null, { status });
    if (path === "/check-runs") return this.write(await request.json<Omit<Run, "app">>());
    if (path.startsWith("/contents/"))
      return path === "/contents/.mergify.yml" && this.config !== null
        ? Response.json({ content: base64(this.config) })
        : new Response(null, { status: 404 });
    const body = this.read(path);
    return body === undefined ? null : Response.json(body);
  }

  private write(run: Omit<Run, "app">): Response {
    const app = { id: APP_ID, slug: "n-factory-orchestrator" };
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
      head: { ref: "topic", sha: HEAD, repo },
      base: { ref: "main", repo },
    };
    const answers: Record<string, unknown> = {
      "/pulls": [pull],
      "/pulls/41": pull,
      "/pulls/41/files": [{ filename: "a.ts" }],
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
    MERGE_PROTECTION: "true",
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
    github.labels = [];
    await receive(f);
    expect(github.answers).toEqual(["success", "in_progress", "failure"]);
    expect(github.written[2]).toMatchObject({ name: "Merge Protection", head_sha: HEAD });
    expect(github.written[2]?.output.summary).toContain("日本語の名前");
  });

  it("チェックの組の終わりでも判定し、同じ答えは書き足さない", async () => {
    const { f, github } = await setUp();
    await receive(f, "check_suite", "completed");
    await receive(f, "check_suite", "completed");
    await receive(f, "pull_request_review", "submitted");
    expect(github.answers).toEqual(["success"]);
  });

  it("影・設定の無いリポジトリ・閉じた PR・途中の組では書かない", async () => {
    const shadow = await setUp("shadow");
    await receive(shadow.f);
    const { f, github } = await setUp();
    await receive(f, "pull_request", "closed");
    await receive(f, "check_suite", "requested");
    github.config = null;
    await receive(f);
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
    delete f.extraVars["MERGE_PROTECTION"];
    await receive(f);
    expect(github.written).toEqual([]);
  });

  it("読めない設定は通さず、自分の書いたチェックの出来事が届いても、書き足さない", async () => {
    const { f, github } = await setUp();
    github.config = "merge_protections: 1";
    await receive(f);
    await receive(f, "check_suite", "completed");
    expect(github.answers).toEqual(["failure"]);
  });

  it("毎時の頼みでは、開いている PR の頭の commit を判定し直す", async () => {
    const { f, github } = await setUp();
    await f
      .workerEnv()
      .GITHUB_SYNC_QUEUE.sendBatch([{ body: { kind: "protections-check", sha: null } }]);
    await f.pump();
    expect(github.answers).toEqual(["success"]);
  });

  it("同じ名前のジョブを別のワークフローに足しても、元のジョブの失敗を隠せない", async () => {
    const { f, github } = await setUp();
    github.ci = ci("failure");
    github.extra = [{ ...ci("success"), id: 9, check_suite: { id: 9 } }];
    await receive(f);
    expect(github.answers).toEqual(["failure"]);
  });
});
