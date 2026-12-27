/** 偽の GitHub に当てて、読む設定・書くチェックを確かめる */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { checkPull, numbersOf } from "../../scripts/merge-protections.ts";
import { api } from "../../scripts/release-review.ts";

const REPO = "test-owner/test-repo";
const CONFIG = `merge_protections:
  - name: 例
    if: true
    success_conditions:
      - approved-reviews-by=owner
`;

type Written = { head_sha: string; status: string; conclusion?: string };

const pull = (number: number, over: object = {}) => ({
  number,
  state: "open",
  title: "例",
  body: null,
  draft: false,
  changed_files: 1,
  user: { login: "someone" },
  labels: [],
  head: { ref: `topic-${number}`, sha: "abc", repo: { full_name: REPO } },
  base: { ref: "main", repo: { default_branch: "main", full_name: REPO } },
  ...over,
});

function github(options: {
  pulls?: ReturnType<typeof pull>[];
  configs?: Record<string, string>;
  approved?: number[];
  file?: string;
}) {
  const { pulls = [pull(1)], configs = { main: CONFIG }, approved = [], file = "a.ts" } = options;
  const written: Written[] = [];
  const ofPull = (number: number, part: string | undefined): unknown => {
    const reviews = approved.includes(number)
      ? [{ state: "APPROVED", user: { login: "owner" } }]
      : [];
    if (part === undefined) return pulls.find((p) => p.number === number);
    return part === "files" ? [{ filename: file }] : reviews;
  };
  const config = (url: URL): unknown => {
    const source = configs[url.searchParams.get("ref") ?? ""];
    return source && { content: Buffer.from(source).toString("base64") };
  };
  const answer = (url: URL): unknown => {
    const path = url.pathname.replace(`/repos/${REPO}/`, "");
    const [, number, part] = /^pulls\/(\d+)(?:\/(\w+))?$/u.exec(path) ?? [];
    if (number !== undefined) return ofPull(Number(number), part);
    const fixed: Record<string, unknown> = {
      pulls,
      "collaborators/owner/permission": { permission: "admin" },
      "commits/abc/check-runs": { check_runs: [] },
      "commits/abc/statuses": [],
      "compare/main...abc": { behind_by: 0 },
    };
    return path === "contents/.mergify.yml" ? config(url) : fixed[path];
  };
  const fetcher = (async (href: string, init: RequestInit) => {
    await Promise.resolve();
    if (init.method === "POST") {
      written.push(JSON.parse(String(init.body)) as Written);
      return Response.json({});
    }
    const body = answer(new URL(href));
    return body === undefined ? new Response("", { status: 404 }) : Response.json(body);
  }) as typeof fetch;
  return { call: api(REPO, "token", fetcher), written };
}

describe("merge-protections", () => {
  it("満たせば success、満たさなければ failure を、頭の commit に付ける", async () => {
    const good = github({ approved: [1] });
    await checkPull(good.call, 1, true);
    const bad = github({});
    await checkPull(bad.call, 1, true);
    assert.deepEqual(
      [...good.written, ...bad.written].map((w) => [w.head_sha, w.conclusion]),
      [
        ["abc", "success"],
        ["abc", "failure"],
      ],
    );
  });

  it("チェックを待つ間は in_progress にし、結果を付けない", async () => {
    const waiting = CONFIG.replace("approved-reviews-by=owner", "check-success=ci");
    const { call, written } = github({ configs: { main: waiting } });
    await checkPull(call, 1, true);
    assert.deepEqual([written[0]?.status, written[0]?.conclusion], ["in_progress", undefined]);
  });

  it("PR の側の設定では決めない。読めない設定に変える PR は止める", async () => {
    const loose = github({
      configs: { main: CONFIG, abc: "merge_protections: []" },
      file: ".mergify.yml",
    });
    assert.equal((await checkPull(loose.call, 1, false)).outcome, "unmet");
    const broken = github({
      configs: { main: CONFIG, abc: "merge_protections: 1" },
      file: ".mergify.yml",
      approved: [1],
    });
    assert.equal((await checkPull(broken.call, 1, false)).outcome, "unmet");
    assert.deepEqual(loose.written, []);
  });

  it("同じ頭の commit の PR が満たさなければ、通さない", async () => {
    const { call } = github({ pulls: [pull(1), pull(2)], approved: [1] });
    assert.equal((await checkPull(call, 1, false)).outcome, "unmet");
  });

  it("main の設定を読めなければ、failure を付けてから投げる", async () => {
    const { call, written } = github({ configs: { main: "merge_protections: 1" } });
    await assert.rejects(checkPull(call, 1, true));
    assert.equal(written[0]?.conclusion, "failure");
  });

  it("設定が無ければ neutral。列のツールの PR は、作者とリポジトリも見て通す", async () => {
    assert.equal((await checkPull(github({ configs: {} }).call, 1, false)).outcome, "none");
    const queue = (login: string, repo: string) => {
      const head = { ref: "trunk-merge/pr-1/x", sha: "abc", repo: { full_name: repo } };
      return checkPull(github({ pulls: [pull(1, { user: { login }, head })] }).call, 1, false);
    };
    assert.equal((await queue("trunk-io[bot]", REPO)).outcome, "met");
    assert.equal((await queue("someone", REPO)).outcome, "unmet");
    assert.equal((await queue("trunk-io[bot]", "other/fork")).outcome, "unmet");
  });

  it("見る PR を、番号・頭の commit・全部のどれかで選ぶ", async () => {
    const other = { ref: "x", sha: "def", repo: { full_name: REPO } };
    const { call } = github({ pulls: [pull(1), pull(2, { head: other })] });
    assert.deepEqual(await numbersOf(call, { pr: "5" }), [5]);
    assert.deepEqual(await numbersOf(call, { sha: "def" }), [2]);
    assert.deepEqual(await numbersOf(call, { all: true }), [1, 2]);
    await assert.rejects(numbersOf(call, {}));
    await assert.rejects(numbersOf(call, { pr: "1/../2" }));
  });
});
