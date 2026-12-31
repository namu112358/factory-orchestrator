import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { sessionNotice } from "../../src/github/core/session-notice.ts";
import {
  isStaleSessionRequest,
  judgeSession,
  mergedSessionComment,
  type SessionFacts,
  STALE_SESSION_MS,
  staleSessionRequests,
  workingSession,
} from "../../src/github/core/stale-session.ts";

const NOW = Date.UTC(2031, 0, 10);
const at = (ms: number) => new Date(ms).toISOString();
const OLD = at(NOW - STALE_SESSION_MS);

const issue = (number: number, extra: Record<string, unknown> = {}) => ({
  number,
  state: "open",
  labels: [{ name: "state:working" }],
  created_at: OLD,
  updated_at: OLD,
  ...extra,
});

describe("staleSessionRequests", () => {
  it("作ってからちょうど 3 日の、印の付いた Issue だけを、更新の時刻によらず選ぶ", () => {
    const rows = [
      issue(1, { updated_at: at(NOW) }),
      issue(2, { created_at: at(NOW - STALE_SESSION_MS + 1) }),
      issue(3, { labels: [{ name: "next:human" }] }),
      issue(4, { created_at: null }),
      issue(5, { pull_request: {} }),
      "壊れた行",
    ];
    assert.deepEqual(staleSessionRequests(rows, NOW), [{ kind: "stale-session", issue: 1 }]);
  });
});

const REPO = "acme/widgets";
const FACTS = { issue: 1, repository: REPO, updatedAt: null, editedAt: null, own: "factory[bot]" };
const judge = (timeline: unknown[], extra: Partial<SessionFacts> = {}) =>
  judgeSession(timeline, { ...FACTS, ...extra }, NOW);

/** 本文 body の PR からの参照。pull の欄は GitHub の答えの形 */
const from = (body: string, extra: Record<string, unknown> = {}) => ({
  event: "cross-referenced",
  created_at: at(NOW),
  actor: { login: "dev-a" },
  source: {
    issue: {
      number: 9,
      state: "closed",
      closed_at: OLD,
      pull_request: { merged_at: OLD },
      body,
      repository: { full_name: REPO },
      ...extra,
    },
  },
});

const wrote = (login: string, extra: Record<string, unknown> = {}) => ({
  event: "labeled",
  created_at: at(NOW - 1),
  actor: { login },
  ...extra,
});

describe("judgeSession: 動き", () => {
  const moved = { kind: "keep", reason: "moved" };

  it("オーケストレーターの bot の書き込みは数えず、ほかのだれの書き込みも数える", () => {
    assert.deepEqual(judge([wrote("Factory[bot]")]), { kind: "release" });
    for (const login of ["dev-a", "claude[bot]"]) assert.deepEqual(judge([wrote(login)]), moved);
    assert.deepEqual(judge([wrote("factory[bot]")], { own: null }), moved);
    assert.deepEqual(judge([wrote("dev-a", { created_at: null })]), moved);
  });

  it("書き直したコメントは、書き直した時刻で数える", () => {
    const comment = { event: "commented", created_at: OLD, updated_at: at(NOW), user: {} };
    assert.deepEqual(judge([comment]), moved);
  });

  it("参照と、名指しされた人の側の記録は数えない", () => {
    const rows = ["referenced", "mentioned", "blocking_added"].map((event) =>
      wrote("dev-a", { event }),
    );
    assert.deepEqual(judge(rows), { kind: "release" });
  });

  it("出来事の無い更新と、本文の直しは数える", () => {
    const own = [wrote("factory[bot]")];
    assert.deepEqual(judge(own, { updatedAt: NOW }), { kind: "release" });
    assert.deepEqual(judge([], { updatedAt: NOW }), moved);
    assert.deepEqual(judge(own, { editedAt: NOW - 1000 }), moved);
  });
});

describe("judgeSession: PR", () => {
  const live = { kind: "keep", reason: "live-pull" };
  const ask = { kind: "ask", pulls: [9], told: false, markedAt: null };
  const open = { state: "open", closed_at: null, pull_request: { merged_at: null } };

  it("開いた PR か、閉じてから 3 日たっていない PR の参照があれば、結び方によらず続いていると読む", () => {
    assert.deepEqual(judge([from("#1 の話", open)]), live);
    const closed = (ms: number) => judge([from("#1 の話", { closed_at: at(NOW - ms) })]);
    assert.deepEqual(closed(STALE_SESSION_MS - 1), live);
    assert.deepEqual(closed(STALE_SESSION_MS), { kind: "release" });
    assert.deepEqual(judge([from("Refs #1"), from("Refs #1", open)]), live);
  });

  it("マージ済みの、結ばれた PR があれば人の番にする", () => {
    for (const body of ["Closes #1", "- Refs #1", "Closes #2\n\nRefs #1", "Refs #2, #1"])
      assert.deepEqual(judge([from(body), from(body)]), ask, body);
  });

  it("触れただけ・マージせずに閉じた・ほかのリポジトリの PR と、Issue からの参照では、人の番にしない", () => {
    const elsewhere = { repository: { full_name: "acme/other" } };
    for (const row of [
      from("#1 の話の続き"),
      from("`Refs #1`"),
      from("Refs #1", { pull_request: { merged_at: null } }),
      from("Refs #1", elsewhere),
      from("Refs #1", { ...open, pull_request: undefined }),
      "壊れた行",
    ])
      assert.deepEqual(judge([row]), { kind: "release" }, JSON.stringify(row));
  });

  it("理由のコメントがもうあれば、書いたと読む。その後に人が動いていれば、書き直す", () => {
    const note = (extra: Record<string, unknown>) => ({
      event: "commented",
      created_at: at(NOW - STALE_SESSION_MS - 2),
      actor: { login: "factory[bot]" },
      body: mergedSessionComment([9]),
      ...extra,
    });
    assert.deepEqual(judge([note({}), from("Refs #1")]), { ...ask, told: true });
    const byPerson = { actor: { login: "dev-a" }, author_association: "OWNER" };
    assert.deepEqual(judge([note(byPerson), from("Refs #1")]), { ...ask, told: true });
    const handover = wrote("dev-a", { label: { name: "next:human" } });
    assert.deepEqual(judge([note(byPerson), handover, from("Refs #1")]), { ...ask, told: true });
    const stranger = { actor: { login: "x" }, author_association: "NONE" };
    assert.deepEqual(judge([note(stranger), from("Refs #1")]), ask);
    const later = wrote("dev-a", { created_at: OLD });
    assert.deepEqual(judge([note({}), later, from("Refs #1")]), ask);
  });
});

describe("judgeSession: 知らせの続きと、人の動きの見分け", () => {
  const moved = { kind: "keep", reason: "moved" };
  const byOwner = { actor: { login: "dev-a" }, author_association: "OWNER" };
  const comment = (body: string, created_at: string) => ({
    event: "commented",
    created_at,
    body,
    ...byOwner,
  });
  const note = comment(mergedSessionComment([9]), at(NOW - STALE_SESSION_MS - 2));
  const human = { label: { name: "next:human" } };

  it("書き込みの権限がある人のコメントでも、印が無ければ人の動きに数える", () => {
    assert.deepEqual(judge([comment("続けています", at(NOW - 1))]), moved);
  });

  it("理由のコメントの直後でも、next:human を付けたのでなければ人の動きに数える", () => {
    assert.deepEqual(judge([note, wrote("dev-a", human)]), { kind: "release" });
    assert.deepEqual(judge([note, wrote("dev-a", { ...human, event: "unlabeled" })]), moved);
    assert.deepEqual(judge([note, wrote("dev-a", { label: { name: "bug" } })]), moved);
  });

  it("next:human を付けても、直前が理由のコメントでなければ人の動きに数える", () => {
    const old = comment("続けています", at(NOW - STALE_SESSION_MS - 2));
    for (const before of [[], [old], [{ ...note, author_association: "NONE" }]])
      assert.deepEqual(judge([...before, wrote("dev-a", human)]), moved);
  });
});

describe("judgeSession: 印を付けた時刻", () => {
  const mark = (ms: number, name = "state:working") =>
    wrote("factory[bot]", { created_at: at(NOW - ms), label: { name } });
  const markedAt = (...rows: unknown[]) => {
    const verdict = judge([...rows, from("Refs #1")]);
    return verdict.kind === "ask" ? verdict.markedAt : verdict.kind;
  };

  it("最後に付けた時刻を返し、ほかのラベルと外した時刻は見ない", () => {
    const off = wrote("factory[bot]", { event: "unlabeled", label: { name: "state:working" } });
    assert.equal(markedAt(mark(9000), mark(5000), mark(1000, "next:human"), off), NOW - 5000);
    assert.equal(markedAt(), null);
  });

  it("知らせの ID は、同じ印なら同じ・付け直したら別になる", () => {
    assert.deepEqual(sessionNotice(1, NOW), sessionNotice(1, NOW));
    assert.notEqual(sessionNotice(1, NOW).id, sessionNotice(1, NOW + 1).id);
    assert.notEqual(sessionNotice(1, null).id, sessionNotice(1, NOW).id);
  });
});

describe("workingSession", () => {
  it("引き直した Issue が閉じている・印が無い・PR なら null", () => {
    assert.deepEqual(workingSession(issue(1)), { updatedAt: Date.parse(OLD) });
    for (const extra of [{ state: "closed" }, { labels: [] }, { pull_request: {} }])
      assert.equal(workingSession(issue(1, extra)), null, JSON.stringify(extra));
    assert.equal(workingSession(null), null);
  });
});

it("頼みの形を見分ける", () => {
  assert.equal(isStaleSessionRequest({ kind: "stale-session", issue: 1 }), true);
  assert.equal(isStaleSessionRequest({ kind: "stale-session", issue: 0 }), false);
  assert.equal(isStaleSessionRequest({ kind: "parent-issue", child: 1 }), false);
});
