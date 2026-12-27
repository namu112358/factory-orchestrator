/**
 * PR が持ち主の Approve を待つかのチェックを、App の名前で書く。受け口から写しのキュー・受け手・偽の GitHub まで通して確かめる。
 * 値はすべて作り物。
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

const PR = 41;
const HEAD = "a1".repeat(20);
const NEXT = "b2".repeat(20);
const FORK = "c3".repeat(20);
const LIST = ".oxlint-complexity.json";
const SMALL = "区分: 小さい — 文言だけ";
const RISKY = "区分: リスクが高い — 表を足す";
const WEAKER = "区分: 守りを弱める — 検査を外す";

const pullOf = (number: number, body: string, given: object = {}) => ({
  number,
  headRefOid: HEAD,
  baseRefName: "main",
  body,
  userContentEdits: { totalCount: 0, nodes: [] as ({ diff: string | null } | null)[] },
  ...given,
});
type Pull = ReturnType<typeof pullOf>;

const edited = (versions: (string | null)[], totalCount = versions.length) => ({
  userContentEdits: { totalCount, nodes: versions.map((diff) => ({ diff })) },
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
  readonly runs: { name: string; head_sha: string; conclusion: string; summary: string }[] = [];
  /** `GET /compare` の files。一覧の中身は、commit → ファイルごとの上限 */
  files: { filename: string; previous_filename?: string }[] = [{ filename: "src/a.ts" }];
  lists: Record<string, Record<string, number>> = {};
  compareStatus = 200;
  onWrite = (): void => undefined;
  writeStatus = 201;

  async answer(path: string, request: Request): Promise<Response | null> {
    if (path === "/graphql") return this.broken.shift()?.() ?? Response.json(this.read());
    if (path.startsWith("/compare/main...")) {
      if (this.compareStatus !== 200) return new Response(null, { status: this.compareStatus });
      return Response.json({ merge_base_commit: { sha: FORK }, files: this.files });
    }
    if (path === `/contents/${LIST}`) {
      const list = this.lists[new URL(request.url).searchParams.get("ref") ?? ""];
      if (list === undefined) return new Response(null, { status: 404 });
      const overrides = Object.entries(list).map(([file, max]) => ({
        files: [file],
        rules: { complexity: ["error", { max }] },
      }));
      return Response.json({ overrides });
    }
    if (path !== "/check-runs") return null;
    if (this.writeStatus !== 201) return new Response(null, { status: this.writeStatus });
    const { output, ...run } = await request.json<{
      name: string;
      head_sha: string;
      conclusion: string;
      output: { summary: string };
    }>();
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
      headRefName: "topic",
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
  const app = { GITHUB_APP_ID: "12345", GITHUB_APP_PRIVATE_KEY: await testAppPem() };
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

  it("慎重型と、知らない値では、小さい変更も待たせる", async () => {
    for (const mode of ["hitl", "auto"]) {
      const { f, github } = await setUp("live", mode);
      await receive(f);
      expect(github.conclusions).toEqual(["neutral"]);
    }
  });

  it("Merge Mode を選んでいない・影・fork・版の PR・閉じた PR では書かない", async () => {
    const unset = await setUp("live", null);
    await receive(unset.f);
    const shadow = await setUp("shadow");
    await receive(shadow.f);
    expect([...unset.github.runs, ...shadow.github.runs]).toEqual([]);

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
