import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { failuresOf, issueOf, type Job, reportFailure } from "../../scripts/deploy-failure.ts";

const step = (name: string, conclusion: string | null) => ({ name, conclusion });
const job = (name: string, ...steps: ReturnType<typeof step>[]): Job => ({
  name,
  conclusion: steps.some((s) => s.conclusion === "failure") ? "failure" : "success",
  html_url: `https://github.com/o/r/actions/runs/5/job/${name.length}`,
  steps,
});
const ESTIMATE = "書き込みの行数を見積もる";
const broken = [
  job("release-please", step("a", "success")),
  job("deploy / deploy (worker-one) / estimate", step("a", "success"), step(ESTIMATE, "failure")),
  job("deploy / deploy (worker-two) / estimate", step(ESTIMATE, "failure"), step("b", "skipped")),
  job("deploy / deploy (worker-one) / deploy"),
];

/** GitHub の代わり。送られた Issue を貯める */
const github = (jobs: readonly Job[], open: readonly { number: number; body: string | null }[]) => {
  const made: { title: string; body: string; assignees: string[] }[] = [];
  const asked: string[] = [];
  const fetcher = ((url: string, init?: RequestInit) => {
    asked.push(url);
    if (init?.method === "POST") {
      made.push(JSON.parse(init.body as string));
      return Promise.resolve(Response.json({ number: 9 }));
    }
    return Promise.resolve(Response.json(url.includes("/jobs") ? { jobs } : open));
  }) as typeof fetch;
  const report = () =>
    reportFailure({ repository: "o/r", id: "5", attempt: "2" }, "token", fetcher);
  return { made, asked, report };
};

describe("落ちた配りの Issue", () => {
  it("同じ段で落ちた Worker を 1 つにまとめ、Worker の名前を出さない", async () => {
    const { made, asked, report } = github(broken, [{ number: 1, body: null }]);
    assert.equal(await report(), "落ちた配りの Issue を作った");
    assert.match(asked[0]!, /\/actions\/runs\/5\/attempts\/2\/jobs\?/u);
    assert.equal(made.length, 1);
    const [{ title, body, assignees }] = made as [(typeof made)[0]];
    assert.equal(title, `本番への配りが「${ESTIMATE}」で落ちた`);
    assert.deepEqual(assignees, ["o"]);
    assert.equal(body.match(new RegExp(ESTIMATE, "gu"))?.length, 2);
    assert.ok(!`${title}${body}`.includes("worker-"));
    // issue-link のチェックが、直しの PR から結んだ Issue に求める見出し
    assert.match(body, /\n## 目的\n[\s\S]*\n## 受入条件\n/u);
  });

  it("同じ段の Issue が開いていれば作らない（リファインメントで本文が書き換わっていても）", async () => {
    const { body } = issueOf(failuresOf(broken));
    const refined = `## 目的\n\n<details>\n\n${body}\n</details>`;
    const { made, report } = github(broken, [{ number: 3, body: refined }]);
    assert.match(await report(), /作らない/u);
    assert.deepEqual(made, []);
  });

  it("違う段で落ちたら、別の Issue にする", async () => {
    const { body } = issueOf(failuresOf([job("targets", step("x", "failure"))]));
    const { made, report } = github(broken, [{ number: 3, body }]);
    await report();
    assert.equal(made.length, 1);
  });

  it("一部の段だけ Issue が開いていれば、残りの段だけで作る。開いた Issue に載る段だけなら作らない", async () => {
    const [x, y] = [step("x", "failure"), step("y", "failure")];
    const bodyOf = (...steps: (typeof x)[]) =>
      issueOf(failuresOf([job("estimate", ...steps)])).body;
    const more = github([job("estimate", x, y)], [{ number: 3, body: bodyOf(x) }]);
    await more.report();
    assert.equal(more.made[0]?.title, "本番への配りが「y」で落ちた");
    assert.ok(!more.made[0].body.includes("estimate/x"));

    const less = github([job("estimate", y)], [{ number: 3, body: bodyOf(x, y) }]);
    await less.report();
    const split = github(
      [job("estimate", x, y)],
      [
        { number: 3, body: bodyOf(x) },
        { number: 4, body: bodyOf(y) },
      ],
    );
    await split.report();
    assert.deepEqual([...less.made, ...split.made], []);
  });

  it("落ちた段の無い失敗（承認しなかったとき）では作らない", async () => {
    const { made, report } = github(
      [{ ...job("deploy / deploy (worker-one) / approve"), conclusion: "failure" }],
      [],
    );
    assert.match(await report(), /作らない/u);
    assert.deepEqual(made, []);
  });
});
