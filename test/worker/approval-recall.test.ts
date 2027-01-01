/**
 * Approve の後に中身が変わった PR の承認を外し、頼み直す。受け口から写しのキュー・受け手・偽の GitHub まで通して確かめる。
 * 値はすべて作り物。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GITHUB_SYNC_MAX_ATTEMPTS } from "../../src/dispatch/core/dispatch.ts";
import { APPROVAL_RECALL_DELAY_SECONDS } from "../../src/github/core/approval-recall.ts";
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

const PR = 41;
const OLD = "a1".repeat(20);
const HEAD = "b2".repeat(20);

type Review = {
  id: number;
  state: string;
  commit_id: string | null;
  user: { login: string; type: string };
};

const approved = (id: number, commit: string | null, login = "owner", type = "User"): Review => ({
  id,
  state: "APPROVED",
  commit_id: commit,
  user: { login, type },
});

/** PR とレビューだけの偽の GitHub。ほかの口は、もとの偽の GitHub に渡す */
class ReviewGithub {
  state = "open";
  reviews: Review[] = [approved(1, OLD)];
  /** 頭の commit が取り込み（親が 2 つ）か */
  merged = false;
  /** commit ごとの、土台に足した変更（ファイル → 差分の行）。無い commit は 404 */
  readonly changes: Record<string, Record<string, string>> = {
    [OLD]: { "src/a.ts": "@@ -1 +1,2 @@\n b()\n+1" },
    [HEAD]: { "src/a.ts": "@@ -1 +1,2 @@\n b()\n+1" },
  };
  /** 書いたものと、その順 */
  readonly writes: string[] = [];
  readonly messages: string[] = [];
  /** `<メソッド> <パスの終わり>` ごとの、次から順に返す失敗 */
  readonly failures: Record<string, number[]> = {};
  onCompare = (): void => undefined;

  answer(request: Request, path: string): Response | null | Promise<Response | null> {
    const failed = this.failures[`${request.method} ${path.split("/").at(-1)}`]?.shift();
    if (failed !== undefined) return new Response(null, { status: failed });
    return request.method === "GET" ? this.read(path, request) : this.write(path, request);
  }

  private read(path: string, request: Request): Response | null {
    const compared = /^\/compare\/main\.\.\.([0-9a-f]+)$/u.exec(path);
    if (compared) return this.compare(compared[1]);
    const tree = /^\/git\/trees\/([0-9a-f]{40})$/u.exec(path);
    return tree ? this.tree(tree[1]) : this.pull(path, request);
  }

  private pull(path: string, request: Request): Response | null {
    if (path === `/pulls/${PR}`)
      return Response.json({
        number: PR,
        state: this.state,
        head: { sha: HEAD },
        base: { ref: "main" },
      });
    if (path === `/pulls/${PR}/reviews`) return Response.json(this.page(request));
    if (path === `/pulls/${PR}/commits`)
      return Response.json([
        { sha: OLD, parents: [{}] },
        { sha: HEAD, parents: this.merged ? [{}, {}] : [{}] },
      ]);
    return null;
  }

  private page(request: Request): Review[] {
    const page = Number(new URL(request.url).searchParams.get("page"));
    return this.reviews.slice((page - 1) * 100, page * 100);
  }

  private compare(sha: string): Response {
    this.onCompare();
    const files = this.changes[sha];
    if (files === undefined) return new Response(null, { status: 404 });
    return Response.json({
      files: Object.entries(files).map(([filename, patch]) => ({
        filename,
        status: "modified",
        sha: patch,
        patch,
      })),
    });
  }

  private tree(sha: string): Response {
    const files = Object.entries(this.changes[sha] ?? {});
    return Response.json({
      truncated: false,
      tree: files.map(([path, blob]) => ({ path, mode: "100644", sha: blob })),
    });
  }

  private async write(path: string, request: Request): Promise<Response | null> {
    if (path === `/pulls/${PR}/requested_reviewers`) {
      const { reviewers } = await request.json<{ reviewers: string[] }>();
      this.writes.push(`頼む ${reviewers.join(",")}`);
      return Response.json({}, { status: 201 });
    }
    const dismissed = new RegExp(`^/pulls/${PR}/reviews/(\\d+)/dismissals$`, "u").exec(path);
    if (!dismissed) return null;
    const { message } = await request.json<{ message: string }>();
    const review = this.reviews.find((r) => r.id === Number(dismissed[1]));
    if (review) review.state = "DISMISSED";
    this.writes.push(`外す ${dismissed[1]}`);
    this.messages.push(message);
    return Response.json({});
  }
}

async function setUp(mode: Mode = "live") {
  const f = await Factory.create(mode);
  f.extraVars = { GITHUB_APP_ID: "12345", GITHUB_APP_PRIVATE_KEY: await testAppPem() };
  const github = new ReviewGithub();
  const rest = f.github.fetch;
  f.github.fetch = async (input, init) => {
    const request = new Request(input, init);
    const path = decodeURIComponent(new URL(request.url).pathname).replace(
      /^\/repos\/[^/]+\/[^/]+/u,
      "",
    );
    return (await github.answer(request.clone(), path)) ?? rest(request);
  };
  return { f, github };
}

async function push(f: Factory, action = "synchronize"): Promise<void> {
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
  await f.advance(APPROVAL_RECALL_DELAY_SECONDS * 1000);
  await f.pump();
}

const DONE = ["頼む owner", "外す 1"];

describe("Approve の後に commit が足されたとき", () => {
  it("中身が変わっていれば、変わったファイルを書いて承認を外し、同じ人に頼み直す。2 回受けても 1 回だけ", async () => {
    const { f, github } = await setUp();
    github.changes[HEAD] = { "src/a.ts": "+2", "src/b.ts": "+x" };
    await push(f);
    expect(github.writes).toEqual(DONE);
    expect(github.messages[0]).toContain("`src/a.ts`・`src/b.ts`");

    await push(f);
    expect(github.writes).toEqual(DONE);
  });

  it("閉じている間に中身が変わった PR を開き直しても、外す", async () => {
    const { f, github } = await setUp();
    github.changes[HEAD] = { "src/a.ts": "+2" };
    await push(f, "reopened");
    expect(github.writes).toEqual(DONE);
  });

  it("土台を取り込んだだけで、足した行と消した行が同じなら、承認を残す", async () => {
    const { f, github } = await setUp();
    github.merged = true;
    github.changes[HEAD] = { "src/a.ts": "@@ -9 +9,2 @@\n c()\n+1" };
    await push(f);
    expect(github.writes).toEqual([]);
  });

  it("足した行を、前後の行が同じ別の場所へふつうの commit で移せば外し、中身が同じなら残す", async () => {
    const same = await setUp();
    await push(same.f);
    expect(same.github.writes).toEqual([]);

    const { f, github } = await setUp();
    github.changes[HEAD] = { "src/a.ts": "@@ -9 +9,2 @@\n b()\n+1" };
    await push(f);
    expect(github.writes).toEqual(DONE);
    expect(github.messages[0]).toContain("`src/a.ts`");
  });

  it("衝突を解いた取り込みで中身が変われば、外す", async () => {
    const { f, github } = await setUp();
    github.merged = true;
    github.changes[HEAD] = { "src/a.ts": "+1\n+2" };
    await push(f);
    expect(github.writes).toEqual(DONE);
  });

  it.each(["docs/a.md", "test/a.test.ts"])("%s だけの変更でも外す", async (path) => {
    const { f, github } = await setUp();
    github.changes[HEAD] = { ...github.changes[OLD], [path]: "+x" };
    await push(f);
    expect(github.writes).toEqual(DONE);
  });

  it("承認した commit が無い・ファイルが多すぎるときは、比べられないので外す", async () => {
    const gone = await setUp();
    delete gone.github.changes[OLD];
    await push(gone.f);
    expect(gone.github.writes).toEqual(DONE);

    const unknown = await setUp();
    unknown.github.reviews = [approved(1, null)];
    await push(unknown.f);
    expect(unknown.github.writes).toEqual(DONE);

    const many = await setUp();
    many.github.changes[HEAD] = Object.fromEntries(
      Array.from({ length: 300 }, (_, i) => [`src/${i}.ts`, "+1"]),
    );
    await push(many.f);
    expect(many.github.writes).toEqual(DONE);
    expect(many.github.messages[0]).toContain("比べられなかった");
  });

  it("同じ人の古い承認も、2 ページめにある承認も、残さず外す", async () => {
    const { f, github } = await setUp();
    const comments = Array.from({ length: 100 }, (_, i) => ({
      ...approved(i + 10, OLD),
      state: "COMMENTED",
    }));
    github.reviews = [approved(1, OLD), ...comments, approved(2, OLD)];
    github.changes[HEAD] = { "src/a.ts": "+2" };
    await push(f);
    expect(github.writes).toEqual(["頼む owner", "外す 1", "外す 2"]);
  });
});

describe("書かないとき", () => {
  const cases: [string, (github: ReviewGithub) => void][] = [
    ["承認が無い", (g) => (g.reviews = [])],
    ["bot だけが承認した", (g) => (g.reviews = [approved(1, OLD, "pullfrog[bot]", "Bot")])],
    ["今の頭を承認している", (g) => (g.reviews = [approved(1, HEAD)])],
    ["PR が閉じている", (g) => (g.state = "closed")],
    [
      "比べている間に、今の頭を承認した",
      (g) => {
        g.onCompare = () => (g.reviews = [approved(1, OLD), approved(2, HEAD)]);
      },
    ],
  ];

  it.each(cases)("%s", async (_, arrange) => {
    const { f, github } = await setUp();
    github.changes[HEAD] = { "src/a.ts": "+2" };
    arrange(github);
    await push(f);
    expect(github.writes).toEqual([]);
  });

  it("影", async () => {
    const { f, github } = await setUp("shadow");
    github.changes[HEAD] = { "src/a.ts": "+2" };
    await push(f);
    expect(github.writes).toEqual([]);
  });
});

describe("GitHub が失敗したとき", () => {
  async function retried(f: Factory, times = 1): Promise<void> {
    for (let i = 0; i < times; i++) {
      await f.advance(15 * 60_000);
      await f.pump();
    }
  }

  it.each([502, 429])("比べる答えが %d なら、外さずに受け直す", async (status) => {
    const { f, github } = await setUp();
    github.changes[HEAD] = { "src/a.ts": "+2" };
    github.failures[`GET main...${HEAD}`] = [status];
    await push(f);
    expect(github.writes).toEqual([]);
    await retried(f);
    expect(github.writes).toEqual(DONE);
  });

  it("受け直しをあきらめたら、外さずに、誤りとして記録に残す", async () => {
    const { f, github } = await setUp();
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    github.changes[HEAD] = { "src/a.ts": "+2" };
    github.failures[`GET main...${HEAD}`] = Array.from(
      { length: GITHUB_SYNC_MAX_ATTEMPTS },
      () => 502,
    );
    await push(f);
    await retried(f, GITHUB_SYNC_MAX_ATTEMPTS);
    const gaveUp = error.mock.calls.filter(
      ([what, work]) => String(what).includes("あきらめました") && work === "承認の外し直し",
    );
    error.mockRestore();
    expect(github.writes).toEqual([]);
    expect(gaveUp).toEqual([
      [expect.any(String), "承認の外し直し", { kind: "approval-recall", pr: PR }],
    ]);
  });

  it("外す所だけが失敗しても、受け直しで、頼み直しが抜けずに終わる", async () => {
    const { f, github } = await setUp();
    github.changes[HEAD] = { "src/a.ts": "+2" };
    github.failures["PUT dismissals"] = [502];
    await push(f);
    expect(github.writes).toEqual(["頼む owner"]);
    await retried(f);
    expect(github.writes).toEqual(["頼む owner", ...DONE]);
  });

  it("承認の 1 つを外せなくても、ほかの人の承認は外す", async () => {
    const { f, github } = await setUp();
    github.reviews = [approved(1, OLD), approved(2, OLD, "other")];
    github.changes[HEAD] = { "src/a.ts": "+2" };
    github.failures["PUT dismissals"] = [422];
    await push(f);
    expect(github.writes).toEqual(["頼む owner", "頼む other", "外す 2"]);
  });

  it("頼み直せない人の承認も外す", async () => {
    const { f, github } = await setUp();
    github.changes[HEAD] = { "src/a.ts": "+2" };
    github.failures["POST requested_reviewers"] = [422];
    await push(f);
    expect(github.writes).toEqual(["外す 1"]);
  });
});
