import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { beforeRunsMigration, runEnd } from "../../src/core/runs.ts";

describe("runEnd（番の移りで終わった回）", () => {
  it("期限切れの出し直しは、前の回を expired にする", () => {
    assert.deepEqual(runEnd({ turn: "ai", run: 1 }, { turn: "ai", run: 2 }, "expire"), {
      run: 1,
      kind: "expired",
    });
    // 外の番の期限切れ（レビューの起こし直し）も同じ
    assert.deepEqual(runEnd({ turn: "outside", run: 3 }, { turn: "outside", run: 4 }, "expire"), {
      run: 3,
      kind: "expired",
    });
    // 期限切れが続いて人の番にしたときも
    assert.deepEqual(runEnd({ turn: "ai", run: 2 }, { turn: "human", run: 2 }, "expire"), {
      run: 2,
      kind: "expired",
    });
  });

  it("起動をあきらめた移り（fire-failed・fire-timeout）は fire-failed", () => {
    for (const reason of ["fire-failed", "fire-timeout"]) {
      assert.deepEqual(runEnd({ turn: "ai", run: 1 }, { turn: "human", run: 1 }, reason), {
        run: 1,
        kind: "fire-failed",
      });
    }
  });

  it("人の操作で人の番・待ちの番・終わりの番に移った・次の回が始まったときは superseded", () => {
    const cases: [Parameters<typeof runEnd>[0], Parameters<typeof runEnd>[1], string][] = [
      [{ turn: "ai", run: 1 }, { turn: "human", run: 1 }, "unready"],
      [{ turn: "ai", run: 1 }, { turn: "waiting", run: 1 }, "ready"],
      [{ turn: "ai", run: 2 }, { turn: "human", run: 2 }, "pr-closed"],
      [{ turn: "outside", run: 2 }, { turn: "done", run: 2 }, "merged"],
      [{ turn: "outside", run: 1 }, { turn: "ai", run: 2 }, "ci-failed"],
    ];
    for (const [before, after, reason] of cases) {
      assert.deepEqual(runEnd(before, after, reason), { run: before.run, kind: "superseded" });
    }
  });

  it("PR ができて外の番に移るだけ・/done を受けた移り・動いている回の無い番からの移りでは、終わらない", () => {
    assert.equal(runEnd({ turn: "ai", run: 1 }, { turn: "outside", run: 1 }, "pr-opened"), null);
    assert.equal(runEnd({ turn: "ai", run: 1 }, { turn: "waiting", run: 1 }, "done:refined"), null);
    assert.equal(runEnd({ turn: "waiting", run: 0 }, { turn: "ai", run: 1 }, "gate"), null);
    assert.equal(runEnd({ turn: "human", run: 2 }, { turn: "waiting", run: 2 }, "resume"), null);
    assert.equal(runEnd({ turn: "ai", run: 0 }, { turn: "human", run: 0 }, "unready"), null);
    // 仕事だけが替わった（番も回も同じ）
    assert.equal(runEnd({ turn: "ai", run: 1 }, { turn: "ai", run: 1 }, "ready"), null);
  });
});

describe("beforeRunsMigration（マイグレーション 0018 の前の D1 か）", () => {
  it("run の列・runs と sessions の表が無いという誤りだけを見分ける", () => {
    assert.equal(
      beforeRunsMigration("D1_ERROR: table otel_events has no column named run: SQLITE_ERROR"),
      true,
    );
    assert.equal(beforeRunsMigration("D1_ERROR: no such table: sessions: SQLITE_ERROR"), true);
    assert.equal(beforeRunsMigration("no such table: main.runs"), true);
    assert.equal(beforeRunsMigration("no such column: run"), true);
    assert.equal(beforeRunsMigration("table x has no column named runner"), false);
    assert.equal(beforeRunsMigration("no such table: sessions_old"), false);
    assert.equal(beforeRunsMigration("D1_ERROR: network connection lost"), false);
  });
});
