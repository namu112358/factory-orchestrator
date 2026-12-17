import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { parseSignal, signalToTurnEvent } from "../../src/ingest/core/signal.ts";

const T = Date.UTC(2026, 11, 15, 1, 0, 0);
const AT = "2026-12-15T01:02:03.456Z";

/** .claude/hooks/notify.mjs の buildSignal が作る形 */
const alive = (o: Record<string, unknown> = {}) => ({
  kind: "alive",
  session_id: "session-1",
  hook: "PostToolUse",
  tool: "Bash",
  at: AT,
  issue: 7,
  round: 2,
  ...o,
});

describe("parseSignal（知らせを確かめて直す）", () => {
  it("送る側の形をそのまま受け、時刻をミリ秒にする", () => {
    assert.deepEqual(parseSignal(alive()), {
      kind: "alive",
      sessionId: "session-1",
      hook: "PostToolUse",
      tool: "Bash",
      at: Date.parse(AT),
      issue: 7,
      round: 2,
    });
  });

  it("道具・Issue・回の無い知らせも受ける（回は 0 も受ける）", () => {
    assert.deepEqual(parseSignal({ kind: "end", session_id: "s", hook: "SessionEnd", at: AT }), {
      kind: "end",
      sessionId: "s",
      hook: "SessionEnd",
      tool: null,
      at: Date.parse(AT),
      issue: null,
      round: null,
    });
    assert.equal(parseSignal(alive({ round: 0 }))?.round, 0);
  });

  it("フックの名前ごとの種類を受ける", () => {
    const pairs = [
      ["Notification", "waiting"],
      ["PermissionDenied", "denied"],
      ["Stop", "stop"],
      ["SessionEnd", "end"],
    ];
    for (const [hook, kind] of pairs) {
      const tool = hook === "PermissionDenied" ? "Bash" : undefined;
      assert.equal(parseSignal(alive({ hook, kind, tool }))?.kind, kind, hook);
    }
  });

  it("形が合わなければ null", () => {
    const bad: unknown[] = [
      null,
      [],
      "alive",
      alive({ kind: "stop" }),
      alive({ hook: "PreToolUse" }),
      alive({ hook: "__proto__" }),
      alive({ session_id: "" }),
      alive({ session_id: "s".repeat(201) }),
      alive({ session_id: 1 }),
      alive({ hook: "Stop", kind: "stop" }),
      alive({ tool: "" }),
      alive({ at: "2026-12-15 01:02:03" }),
      alive({ at: "2026-13-45T01:02:03Z" }),
      alive({ at: 1 }),
      alive({ issue: 0 }),
      alive({ issue: "7" }),
      alive({ round: -1 }),
      alive({ round: 1.5 }),
    ];
    for (const input of bad) assert.equal(parseSignal(input), null, JSON.stringify(input));
  });
});

describe("signalToTurnEvent（知らせ → 番の出来事）", () => {
  it("Issue と回のある生きている知らせ → その回の heartbeat（時刻は受けた時刻）", () => {
    assert.deepEqual(signalToTurnEvent(parseSignal(alive())!, T), {
      issue: 7,
      event: { type: "heartbeat", run: 2, at: T },
    });
  });

  it("ほかの種類・Issue か回の無い知らせは null", () => {
    const cases = [
      alive({ hook: "Stop", kind: "stop", tool: undefined }),
      alive({ issue: undefined }),
      alive({ round: undefined }),
    ];
    for (const input of cases) assert.equal(signalToTurnEvent(parseSignal(input)!, T), null);
  });
});
