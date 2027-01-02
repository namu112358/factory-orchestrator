import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import {
  ATTENDED_HEAD_MS,
  ATTENDED_PULL_MS,
  attendedCounts,
  attendedUntil,
  blockersOf,
  easingFor,
  GUARDED_PATHS,
  type LiveTouch,
  overlaps,
  relaxedFor,
  settledTouch,
  touchRecord,
  touchReleased,
} from "../../src/director/core/overlap.ts";
import { protectionOf } from "../../src/dispatch/core/protected-paths.ts";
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

const here = () => false;
const away = () => true;
const plain = protectionOf(undefined, undefined);
/** AFK も「不可逆のみ」も効かない */
const strict = easingFor(undefined, plain, here);

const holds = (mine: string[], files: string[]): boolean =>
  blockersOf(1, mine, [{ issue: 2, files }], strict).length > 0;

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
    assert.deepEqual(blockersOf(5, ["src/a.ts"], live, strict), [10, 20]);
    assert.deepEqual(blockersOf(5, ["test/a.ts"], live, strict), []);
    assert.deepEqual(blockersOf(5, null, live, strict), []);
    assert.deepEqual(blockersOf(5, [], live, strict), []);
  });

  it("設計の文書だけの重なりは止めない。ほかのファイルも重なれば止める", () => {
    const doc = "docs/design/director.md";
    assert.equal(holds([doc], [doc]), false);
    assert.equal(holds([doc, "src/a.ts"], [doc, "src/b.ts"]), false);
    assert.equal(holds([doc, "src/a.ts"], [doc, "src/a.ts"]), true);
    assert.equal(holds(["docs/design.md"], ["docs/design.md"]), true);
    assert.equal(holds(["docs/runbooks/live.md"], ["docs/runbooks/live.md"]), true);
  });

  it("ファイルの置き場の表だけか、設計の文書と合わせた重なりは止めない。ほかのファイルも重なれば止める", () => {
    const layout = "docs/layout.md";
    const doc = "docs/design/director.md";
    assert.equal(holds([layout], [layout]), false);
    assert.equal(holds([layout, doc], [layout, doc]), false);
    assert.equal(holds([layout, "src/a.ts"], [layout, "src/b.ts"]), false);
    assert.equal(holds([layout, "src/a.ts"], [layout, "src/a.ts"]), true);
    assert.equal(holds([layout, "AGENTS.md"], [layout, "AGENTS.md"]), true);
    assert.equal(holds(["docs/layout.md.txt"], ["docs/layout.md.txt"]), true, "名前の頭だけ同じ");
  });

  it("片方がディレクトリなら、狭いほうのパスで軽いかを決める", () => {
    const doc = "docs/design/director.md";
    assert.equal(holds(["docs/"], [doc]), false);
    assert.equal(holds([doc], ["docs/"]), false);
    assert.equal(holds(["docs/"], ["docs/layout.md"]), false);
    assert.equal(holds(["docs/layout.md"], ["docs/"]), false);
    assert.equal(holds(["docs/"], ["docs/layout.md", "docs/jobs/fix.md"]), true);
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
    assert.deepEqual(blockersOf(5, [doc, "src/a.ts"], live, strict), [20]);
    assert.deepEqual(blockersOf(5, [doc], live, strict), []);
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

  it("期限は、頭を見てから 24 時間と、PR を見てから 72 時間の早いほう", () => {
    const seen = { headSeenAt: 1000, pullSeenAt: 1000 };
    assert.equal(attendedUntil(seen), 1000 + ATTENDED_HEAD_MS);
    const late = { headSeenAt: 1000 + 60 * 3_600_000, pullSeenAt: 1000 };
    assert.equal(attendedUntil(late), 1000 + ATTENDED_PULL_MS);
    for (const x of [seen, late]) {
      assert.equal(attendedCounts(x, attendedUntil(x) - 1), true);
      assert.equal(attendedCounts(x, attendedUntil(x)), false);
    }
  });
});

describe("見直した Issue の触るファイル", () => {
  const before = { files: ["old.ts"], sha: "s1", full: true };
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
      { files: ["new.ts"], sha: "s2", full: true, live: true },
    );
    assert.deepEqual(
      touchRecord({ pull: { headSha: "s1" }, read: null, before, estimate, implementing: false }),
      { files: ["old.ts"], sha: "s1", full: true, live: true },
    );
    // 頭が替わったのに読まなかった・読めなかったら、見積もりで数える（次に読む）
    assert.deepEqual(touchRecord({ pull, read: null, before, estimate, implementing: false }), {
      files: ["est.ts"],
      sha: null,
      full: false,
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
      { files: null, sha: "s2", full: false, live: true },
    );
    assert.deepEqual(
      touchRecord({
        pull,
        read: { sha: "s2", files: null },
        before,
        estimate,
        implementing: false,
      }),
      { files: ["est.ts"], sha: "s2", full: false, live: true },
    );
  });

  it("PR が無ければ見積もり。動いているのは実装の回が動いているときだけ", () => {
    assert.deepEqual(
      touchRecord({ pull: null, read: null, before, estimate, implementing: true }),
      {
        files: ["est.ts"],
        sha: null,
        full: false,
        live: true,
      },
    );
    assert.deepEqual(
      touchRecord({ pull: null, read: null, before, estimate, implementing: false }),
      { files: ["est.ts"], sha: null, full: false, live: false },
    );
  });

  it("変更ファイルが 1 回で読める数に届いたら、全部は読めていないとする", () => {
    const full = (count: number) =>
      touchRecord({
        pull: { headSha: "s2" },
        read: { sha: "s2", files: Array.from({ length: count }, (_, i) => `src/${i}.ts`) },
        before,
        estimate,
        implementing: false,
      }).full;
    assert.deepEqual([full(99), full(100), full(101)], [true, false, false]);
  });

  it("動いていた Issue が動かなくなった・触るファイルが替わった・Approve 待ちに入ったら、止めている待ちを見直させる", () => {
    const was = { files: ["a.ts"], live: true, settled: false };
    assert.equal(touchReleased(was, { ...was, live: false }), true);
    assert.equal(touchReleased(was, { ...was, files: ["b.ts"] }), true);
    assert.equal(touchReleased(was, { ...was, files: ["a.ts", "b.ts"] }), true);
    assert.equal(touchReleased(was, was), false);
    const settled = { ...was, settled: true };
    assert.equal(touchReleased(was, settled), true);
    assert.equal(touchReleased(settled, settled), false);
    assert.equal(touchReleased(settled, was), false);
    const idle = { files: null, live: false, settled: false };
    assert.equal(touchReleased(idle, idle), false);
  });
});

describe("Approve 待ちの相手を待たない（不可逆のみか、待つ側の人が AFK）", () => {
  const eased = easingFor("irreversible", protectionOf("AGENTS.md,docs/jobs/", undefined), here);
  const blockers = (mine: string[], files: string[], settled = true) =>
    blockersOf(1, mine, [{ issue: 2, files, settled }], eased);

  it("番人のファイルの一覧は .github/CODEOWNERS と同じ", () => {
    const listed = readFileSync(new URL("../../.github/CODEOWNERS", import.meta.url), "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "" && !line.startsWith("#"))
      .map((line) => line.split(/\s+/u)[0]!.replaceAll(/^\/|\/$/gu, ""));
    assert.deepEqual(GUARDED_PATHS, listed);
  });

  it("緩めるのは、「不可逆のみ」か、AFK が効くときだけ。緩めた後も待たせるファイルは同じ", () => {
    assert.deepEqual(relaxedFor("irreversible", plain, here)?.paths, GUARDED_PATHS);
    for (const scope of ["all", "behavior", "high-risk", undefined] as const) {
      assert.equal(relaxedFor(scope, plain, here), null, scope);
      assert.deepEqual(
        relaxedFor(scope, plain, away),
        relaxedFor("irreversible", plain, here),
        scope,
      );
    }
  });

  it("PROTECTED_PATHS を読み切れなければ、どちらでも緩めない", () => {
    const unsure = [
      protectionOf("AGENTS.md,/docs", undefined),
      protectionOf(undefined, "not-string"),
    ];
    for (const protection of unsure) {
      assert.equal(relaxedFor("irreversible", protection, here), null);
      assert.equal(relaxedFor("high-risk", protection, away), null);
    }
  });

  it("AFK が答えを変えないときは、台帳から引かない", () => {
    const never = () => assert.fail("引いた");
    assert.notEqual(relaxedFor("irreversible", plain, never), null);
    assert.equal(relaxedFor("high-risk", protectionOf(undefined, "not-string"), never), null);
  });

  it("変更ファイルを全部読めた Approve 待ちだけを、待たない相手にする", () => {
    assert.equal(settledTouch("approve-wait", true), true);
    assert.equal(settledTouch("approve-wait", false), false);
    assert.equal(settledTouch("fix-wait", true), false);
    assert.deepEqual(blockers(["src/a.ts"], ["src/a.ts"]), []);
    assert.deepEqual(blockers(["src/a.ts"], ["src/a.ts"], false), [2]);
    assert.deepEqual(
      blockersOf(1, ["src/a.ts"], [{ issue: 2, files: ["src/a.ts"], settled: true }], strict),
      [2],
    );
  });

  it("番人のファイル・migrations/・PROTECTED_PATHS で重なれば待つ。見積もりがフォルダ名でも同じ", () => {
    for (const [mine, file] of [
      [".mergify.yml", ".mergify.yml"],
      [".github/", ".github/workflows/ci.yml"],
      ["src/github/core/", "src/github/core/approval-check.ts"],
      ["migrations/", "migrations/0031_a.sql"],
      ["db/", "db/migrations/0001.sql"],
      ["AGENTS.md", "AGENTS.md"],
      ["docs/", "docs/jobs/fix.md"],
    ] as const) {
      assert.deepEqual(blockers([mine], [file]), [2], `${mine} と ${file}`);
      assert.deepEqual(
        blockers([mine, "src/a.ts"], ["src/a.ts", file]),
        [2],
        `ほかも重なる ${file}`,
      );
    }
    assert.deepEqual(blockers(["src/github/core/"], ["src/github/core/touches.ts"]), []);
    assert.deepEqual(
      blockers(["src/a.ts"], ["src/a.ts", ".mergify.yml"]),
      [],
      "重ならない所の番人",
    );
    assert.deepEqual(blockers(["src/"], ["src/"]), [2], "中に何があるか分からない");
  });
});

describe("待つ側の人が AFK なら、変更ファイルを全部読めた会話の PR を待たない", () => {
  const scopes = ["all", "behavior", "high-risk", "irreversible", undefined] as const;
  type Reach = NonNullable<LiveTouch["attended"]>;
  const talking = (attended: Reach, files: string[]) => [{ issue: 7, files, attended }];

  it("AFK が効けば、全部読めた相手だけを待たない。効かなければ、どの段でも、今の頭を読めた相手を待つ", () => {
    const blocked = (reach: Reach, isAway: () => boolean) =>
      scopes.map(
        (scope) =>
          blockersOf(1, ["src/a.ts"], talking(reach, ["src/a.ts"]), easingFor(scope, plain, isAway))
            .length > 0,
      );
    const every = (value: boolean) => scopes.map(() => value);
    assert.deepEqual(blocked("full", away), every(false));
    assert.deepEqual(blocked("partial", away), every(true));
    assert.deepEqual(blocked("stale", away), every(true));
    assert.deepEqual(blocked("full", here), every(true));
    assert.deepEqual(blocked("partial", here), every(true));
    assert.deepEqual(blocked("stale", here), every(false), "今の頭を読めない相手は数えない");
  });

  it("番人のファイル・migrations/・PROTECTED_PATHS で重なるか、PROTECTED_PATHS を読み切れなければ待つ", () => {
    const easing = easingFor("high-risk", protectionOf("AGENTS.md", undefined), away);
    for (const file of [".mergify.yml", "migrations/0031_a.sql", "AGENTS.md"]) {
      assert.deepEqual(blockersOf(1, [file], talking("full", [file]), easing), [7], file);
    }
    const unsure = easingFor("high-risk", protectionOf(undefined, "not-string"), away);
    assert.deepEqual(blockersOf(1, ["src/a.ts"], talking("full", ["src/a.ts"]), unsure), [7]);
  });

  it("軽い場所だけで重なる相手は、どこまで読めていても待たない", () => {
    const doc = ["docs/layout.md"];
    const easing = easingFor("high-risk", plain, away);
    for (const reach of ["full", "partial", "stale"] as const)
      assert.deepEqual(blockersOf(1, doc, talking(reach, doc), easing), [], reach);
  });

  it("重なる会話の PR が無ければ、AFK を台帳から引かない", () => {
    const never = () => assert.fail("引いた");
    const easing = easingFor("irreversible", plain, never);
    assert.deepEqual(blockersOf(1, ["src/a.ts"], talking("full", ["src/b.ts"]), easing), []);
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
