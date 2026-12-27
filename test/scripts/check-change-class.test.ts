import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { checkChangeClass } from "../../scripts/check-change-class.ts";

const target = { repository: "acme/app", number: 7, sha: "a".repeat(40), token: "t" };
const SMALL = "区分: 小さい — 文言だけ";
const WEAKER = "区分: 守りを弱める — 検査を外す";

/** GraphQL には answer を返し、作ったチェックを貯める */
const github = (answer: unknown, status = 200) => {
  const runs: { name: string; head_sha: string; conclusion: string }[] = [];
  const fetcher = ((url: string, init: { body: string }) => {
    if (url === "https://api.github.com/graphql") {
      return Promise.resolve(Response.json(answer, { status }));
    }
    assert.equal(url, "https://api.github.com/repos/acme/app/check-runs");
    runs.push(JSON.parse(init.body));
    return Promise.resolve(Response.json({}, { status: 201 }));
  }) as unknown as typeof fetch;
  return { fetcher, runs };
};

const pull = (body: string, versions: (string | null)[], totalCount = versions.length) => ({
  data: {
    repository: {
      pullRequest: {
        body,
        userContentEdits: { totalCount, nodes: versions.map((diff) => ({ diff })) },
      },
    },
  },
});

describe("checkChangeClass", () => {
  const cases: [string, unknown, string][] = [
    ["軽い区分で、書き換えが無い", pull(SMALL, []), "success"],
    ["軽い区分で、前の版も軽い", pull(SMALL, [SMALL, "区分:"]), "success"],
    ["守りを弱める", pull(WEAKER, []), "neutral"],
    ["守りを弱めるから軽く書き換えた", pull(SMALL, [SMALL, WEAKER]), "neutral"],
    ["区分の行を消した", pull("本文", [SMALL]), "neutral"],
    ["読めない版がある", pull(SMALL, [null]), "neutral"],
    ["版が多くて全部は読めない", pull(SMALL, [SMALL], 101), "neutral"],
  ];
  for (const [name, answer, conclusion] of cases) {
    it(`${name}: ${conclusion}`, async () => {
      const { fetcher, runs } = github(answer);
      await checkChangeClass(target, fetcher);
      assert.deepEqual(
        runs.map((r) => [r.name, r.head_sha, r.conclusion]),
        [["change-class", target.sha, conclusion]],
      );
    });
  }

  it("GitHub から読めなければ、neutral を書いてから落ちる（前の success を残さない）", async () => {
    const broken: [unknown, number][] = [
      [{}, 500],
      [{ errors: [{ message: "x" }] }, 200],
      [{ data: { repository: null } }, 200],
    ];
    for (const [answer, status] of broken) {
      const { fetcher, runs } = github(answer, status);
      await assert.rejects(checkChangeClass(target, fetcher));
      assert.deepEqual(
        runs.map((r) => r.conclusion),
        ["neutral"],
      );
    }
  });
});
