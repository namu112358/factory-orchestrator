import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  ATTENDED_HEAD_MS,
  ATTENDED_PULL_MS,
  attendedCounts,
  blockersOf,
  EARLIER_WAIT_MS,
  goesBefore,
  overlaps,
  touchRecord,
  touchReleased,
} from "../../src/director/core/overlap.ts";
import { estimateOf, estimateOfIssue, pullFilesOf } from "../../src/github/core/touches.ts";
import { queueLine, type QueueStats } from "../../src/slack/core/slack.ts";

const REFINED = `## 目的

何か。

## 触るファイルの見積もり

- \`src/director/core/gate.ts\`（\`selectToStart\` を直す）
- \`./test/core/gate.test.ts\`（足す）
- \`docs/jobs/\` の下
- 見出しの外の行
- \`src/director/core/gate.ts\`（重ねて書いた）

\`.github/workflows/\` に触るので、対話するセッションで進める

<details>
<summary>元の本文</summary>

## 触るファイルの見積もり

- \`src/old.ts\`

</details>
`;

const holds = (mine: string[], files: string[]): boolean =>
  blockersOf(1, mine, [{ issue: 2, files }]).length > 0;

describe("触るファイルの見積もり（本文）", () => {
  it("節の箇条書きの、各行の最初の `パス` を読む。./ は外し、重ねて書いたものは 1 つ。節の後と元の本文は読まない", () => {
    assert.deepEqual(estimateOf(REFINED), [
      "src/director/core/gate.ts",
      "test/core/gate.test.ts",
      "docs/jobs/",
    ]);
  });

  it("節が無い・パスが 1 つも無い・本文が無いなら null（分からない）", () => {
    assert.equal(estimateOf("## 目的\n\n- `src/a.ts`\n"), null);
    assert.equal(estimateOf("## 触るファイルの見積もり\n\n- 未定\n\n## 次\n"), null);
    assert.equal(estimateOf(null), null);
    assert.equal(estimateOfIssue({ number: 1 }), null);
    assert.equal(estimateOfIssue({ number: 1, body: 3 }), null);
    assert.deepEqual(estimateOfIssue({ body: "## 触るファイルの見積もり\r\n\r\n* `a.ts`\r\n" }), [
      "a.ts",
    ]);
  });

  it("節は、# か ## の見出しか <details で終わる（後ろのパスは読まない）", () => {
    for (const end of ["# 次", "## 次", "<details>", "<details open>"]) {
      const body = `## 触るファイルの見積もり\n\n- \`a.ts\`\n\n${end}\n\n- \`b.ts\`\n`;
      assert.deepEqual(estimateOf(body), ["a.ts"], end);
    }
  });
});

describe("PR の変更ファイル", () => {
  it("名前を変えたものは前の名前も数える。形の合わない行は捨てる。1 つも無ければ null", () => {
    assert.deepEqual(
      pullFilesOf([
        { filename: "src/a.ts", status: "modified" },
        { filename: "src/b.ts", previous_filename: "src/old-b.ts", status: "renamed" },
        { filename: 3 },
        null,
      ]),
      ["src/a.ts", "src/b.ts", "src/old-b.ts"],
    );
    assert.equal(pullFilesOf([]), null);
    assert.equal(pullFilesOf({ message: "Not Found" }), null);
  });
});

describe("重なり", () => {
  it("同じファイルか、/ で終わるディレクトリの下なら重なる", () => {
    assert.equal(overlaps(["src/a.ts"], ["src/a.ts"]), true);
    assert.equal(overlaps(["docs/jobs/"], ["docs/jobs/fix.md"]), true);
    assert.equal(overlaps(["docs/jobs/fix.md"], ["docs/jobs/"]), true);
    assert.equal(overlaps(["src/a.ts"], ["src/a.tsx", "src/"]), true);
    assert.equal(overlaps(["src/a.ts"], ["src/a.tsx", "src/b.ts"]), false);
    assert.equal(overlaps(["docs/jobs"], ["docs/jobs/fix.md"]), false);
    assert.equal(overlaps(["docs/design/a.md"], ["docs/design/a.md"]), true, "軽い場所も重なり");
  });

  it("止めるのは、自分の見積もりと重なる、動いているほかの Issue。見積もりが無ければ止めない", () => {
    const live = [
      { issue: 30, files: ["src/b.ts"] },
      { issue: 10, files: ["src/a.ts", "src/c.ts"] },
      { issue: 20, files: ["src/"] },
      { issue: 5, files: ["src/a.ts"] },
    ];
    assert.deepEqual(blockersOf(5, ["src/a.ts"], live), [10, 20]);
    assert.deepEqual(blockersOf(5, ["test/a.ts"], live), []);
    assert.deepEqual(blockersOf(5, null, live), []);
    assert.deepEqual(blockersOf(5, [], live), []);
  });

  it("設計の文書だけの重なりは止めない。ほかのファイルも重なれば止める", () => {
    const doc = "docs/design/director.md";
    assert.equal(holds([doc], [doc]), false);
    assert.equal(holds([doc, "src/a.ts"], [doc, "src/b.ts"]), false);
    assert.equal(holds([doc, "src/a.ts"], [doc, "src/a.ts"]), true);
    assert.equal(holds(["docs/design.md"], ["docs/design.md"]), true);
    assert.equal(holds(["docs/runbooks/live.md"], ["docs/runbooks/live.md"]), true);
  });

  it("片方がディレクトリなら、狭いほうのパスで軽いかを決める", () => {
    const doc = "docs/design/director.md";
    assert.equal(holds(["docs/"], [doc]), false);
    assert.equal(holds([doc], ["docs/"]), false);
    assert.equal(holds(["docs/"], ["docs/design/"]), false);
    assert.equal(holds(["docs/design/"], ["docs/design/"]), false);
    assert.equal(holds(["docs/"], ["docs/"]), true);
    assert.equal(holds(["docs/"], [doc, "docs/jobs/fix.md"]), true);
  });

  it("相手が複数なら、軽くない重なりのある相手だけを返す", () => {
    const doc = "docs/design/director.md";
    const live = [
      { issue: 10, files: [doc] },
      { issue: 20, files: [doc, "src/a.ts"] },
    ];
    assert.deepEqual(blockersOf(5, [doc, "src/a.ts"], live), [20]);
    assert.deepEqual(blockersOf(5, [doc], live), []);
  });
});

describe("会話の PR を数える上限", () => {
  const now = Date.UTC(2026, 11, 31);
  const counts = (headAge: number, pullAge: number) =>
    attendedCounts({ headSeenAt: now - headAge, pullSeenAt: now - pullAge }, now);

  it("今の頭を見てから 24 時間か、PR を見てから 72 時間の、早いほうで数えるのをやめる", () => {
    assert.equal(ATTENDED_HEAD_MS, 24 * 3_600_000);
    assert.equal(ATTENDED_PULL_MS, 72 * 3_600_000);
    assert.equal(counts(ATTENDED_HEAD_MS - 1, ATTENDED_PULL_MS - 1), true);
    assert.equal(counts(ATTENDED_HEAD_MS, ATTENDED_HEAD_MS), false);
    assert.equal(counts(0, ATTENDED_PULL_MS), false);
  });
});

describe("見直した Issue の触るファイル", () => {
  const before = { files: ["old.ts"], sha: "s1" };
  const estimate = ["est.ts"];

  it("開いた PR があれば動いている。今読んだ頭の変更ファイル、無ければ同じ頭で前に読んだもの、無ければ見積もり", () => {
    const pull = { headSha: "s2" };
    assert.deepEqual(
      touchRecord({
        pull,
        read: { sha: "s2", files: ["new.ts"] },
        before,
        estimate,
        implementing: false,
      }),
      { files: ["new.ts"], sha: "s2", live: true },
    );
    assert.deepEqual(
      touchRecord({ pull: { headSha: "s1" }, read: null, before, estimate, implementing: false }),
      { files: ["old.ts"], sha: "s1", live: true },
    );
    // 頭が替わったのに読まなかった・読めなかったら、見積もりで数える（次に読む）
    assert.deepEqual(touchRecord({ pull, read: null, before, estimate, implementing: false }), {
      files: ["est.ts"],
      sha: null,
      live: true,
    });
    assert.deepEqual(
      touchRecord({
        pull,
        read: { sha: "s2", files: null },
        before,
        estimate: null,
        implementing: false,
      }),
      { files: null, sha: "s2", live: true },
    );
    assert.deepEqual(
      touchRecord({
        pull,
        read: { sha: "s2", files: null },
        before,
        estimate,
        implementing: false,
      }),
      { files: ["est.ts"], sha: "s2", live: true },
    );
  });

  it("PR が無ければ見積もり。動いているのは実装の回が動いているときだけ", () => {
    assert.deepEqual(
      touchRecord({ pull: null, read: null, before, estimate, implementing: true }),
      {
        files: ["est.ts"],
        sha: null,
        live: true,
      },
    );
    assert.deepEqual(
      touchRecord({ pull: null, read: null, before, estimate, implementing: false }),
      { files: ["est.ts"], sha: null, live: false },
    );
  });

  it("動いていた Issue が動かなくなった・触るファイルが替わったら、止めている待ちを見直させる", () => {
    const was = { files: ["a.ts"], live: true };
    assert.equal(touchReleased(was, { files: ["a.ts"], sha: null, live: false }), true);
    assert.equal(touchReleased(was, { files: ["b.ts"], sha: "s", live: true }), true);
    assert.equal(touchReleased(was, { files: ["a.ts", "b.ts"], sha: "s", live: true }), true);
    assert.equal(touchReleased(was, { files: ["a.ts"], sha: "s", live: true }), false);
    assert.equal(
      touchReleased({ files: null, live: false }, { files: null, sha: null, live: false }),
      false,
    );
  });
});

describe("毎時のまとめの待ちの行", () => {
  it("重なりで止めている待ちの Issue を出す", () => {
    const q: QueueStats = {
      working: 1,
      waiting: 2,
      oldestWaitingSince: 0,
      owners: [{ login: "alice", used: 1, limit: 3 }],
      total: null,
      overlapped: [12, 15],
    };
    assert.equal(
      queueLine(q, 3_600_000),
      "作業中 1 本（枠 alice 1/3）・待ち 2 本（最長 1 時間・重なりで止めている #12 #15）",
    );
    assert.equal(
      queueLine({ ...q, oldestWaitingSince: null }, 0),
      "作業中 1 本（枠 alice 1/3）・待ち 2 本（重なりで止めている #12 #15）",
    );
  });
});

describe("先の待ちが、後から待ちに入った実装を止めるか", () => {
  const NOW = 1_000 * EARLIER_WAIT_MS;
  const long = NOW - EARLIER_WAIT_MS;
  const later = (issue: number, since: number, urgent = false) => ({ issue, since, urgent });

  it("待ち始めてから EARLIER_WAIT_MS たったら止める。1 ミリ秒前なら止めない", () => {
    assert.equal(goesBefore({ issue: 1, since: long }, later(2, NOW), NOW), true);
    assert.equal(goesBefore({ issue: 1, since: long + 1 }, later(2, NOW), NOW), false);
  });

  it("止めるのは、待ち始めた時刻が前のもの。同じ時刻なら番号の小さいもの。自分は止めない", () => {
    assert.equal(goesBefore({ issue: 9, since: long - 1 }, later(2, long), NOW), true);
    assert.equal(goesBefore({ issue: 1, since: long }, later(2, long - 1), NOW), false);
    assert.equal(goesBefore({ issue: 1, since: long }, later(2, long), NOW), true);
    assert.equal(goesBefore({ issue: 2, since: long }, later(1, long), NOW), false);
    assert.equal(goesBefore({ issue: 2, since: long }, later(2, long), NOW), false);
  });

  it("人が急がせた後の実装は止めない", () => {
    assert.equal(goesBefore({ issue: 1, since: long }, later(2, NOW, true), NOW), false);
  });

  it("互いに重なる待ちが並んでも、先のものから 1 件ずつ始められる", () => {
    const waits = [
      { issue: 7, since: long - 2, files: ["src/a.ts"] },
      { issue: 5, since: long - 1, files: ["src/a.ts"] },
      { issue: 3, since: long, files: ["src/a.ts"] },
      { issue: 4, since: long, files: ["src/a.ts"] },
    ];
    const order: number[] = [];
    while (order.length < waits.length) {
      const left = waits.filter((w) => !order.includes(w.issue));
      const free = left.filter((w) => {
        const before = left.filter((x) => goesBefore(x, later(w.issue, w.since), NOW));
        return blockersOf(w.issue, w.files, before).length === 0;
      });
      assert.equal(free.length, 1);
      order.push(free[0]!.issue);
    }
    assert.deepEqual(order, [7, 5, 3, 4]);
  });
});
