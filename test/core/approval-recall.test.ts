/** Approve の後に PR の中身が変わったかの判定。値はすべて作り物 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  approvalsOf,
  changedAfterApproval,
  mergedOnlySince,
  recallMessage,
  reviewsOf,
} from "../../src/dispatch/core/approval-recall.ts";
import { changesOf } from "../../src/dispatch/core/evidence.ts";
import {
  approvalRecallRequestOf,
  isApprovalRecallRequest,
} from "../../src/github/core/approval-recall.ts";

const A = "a1".repeat(20);
const B = "b2".repeat(20);
const C = "c3".repeat(20);

type Entry = { patch?: string; blob?: string; mode?: string; from?: string; status?: string };

/** files: 土台に足した変更・others: 変更に出ない、木のファイル */
const at = (files: Record<string, Entry>, others: Record<string, Entry> = {}) => ({
  changes: changesOf({
    files: Object.entries(files).map(([filename, f]) => ({
      filename,
      status: f.status ?? "modified",
      sha: f.blob ?? f.patch,
      patch: f.patch,
      previous_filename: f.from,
    })),
  }),
  tree: {
    truncated: false,
    tree: Object.entries({ ...others, ...files }).map(([path, f]) => ({
      path,
      mode: f.mode ?? "100644",
      sha: f.blob ?? f.patch ?? "blob",
    })),
  },
});

describe("承認を外す頼み", () => {
  const payload = (action: string) => ({ action, pull_request: { number: 12 } });

  it("commit が足されたときと、開き直したときだけ積む", () => {
    for (const action of ["synchronize", "reopened"]) {
      const request = approvalRecallRequestOf("pull_request", payload(action));
      assert.deepEqual(request, { kind: "approval-recall", pr: 12 });
      assert.ok(isApprovalRecallRequest(request));
    }
    assert.equal(approvalRecallRequestOf("pull_request", payload("edited")), null);
    assert.equal(approvalRecallRequestOf("pull_request_review", payload("synchronize")), null);
    assert.equal(approvalRecallRequestOf("pull_request", { action: "synchronize" }), null);
  });
});

describe("今も有効な承認", () => {
  const review = (id: number, state: string, login = "owner", type = "User") => ({
    id,
    state,
    commit_id: id === 1 ? A : B,
    user: { login, type },
  });
  const approvals = (...rows: unknown[]) => approvalsOf(reviewsOf(rows) ?? []);

  it("人ごとに、いちばん新しい承認の commit と、承認の全部を返す。コメントは答えを消さない", () => {
    assert.deepEqual(
      approvals(review(1, "APPROVED"), review(2, "APPROVED"), review(3, "COMMENTED")),
      [{ login: "owner", reviews: [1, 2], commit: B }],
    );
  });

  it("取り下げられた前の承認は外す一覧に入れず、ログイン名の無い人は数えない", () => {
    const rows = [review(1, "APPROVED"), review(2, "DISMISSED"), review(3, "APPROVED")];
    assert.deepEqual(approvals(...rows), [{ login: "owner", reviews: [1, 3], commit: B }]);
    assert.deepEqual(approvals(...rows, review(4, "CHANGES_REQUESTED")), []);
    assert.deepEqual(approvals({ ...review(1, "APPROVED"), user: { type: "User" } }), []);
  });

  it("後で変更を求めた・取り下げられた承認と、bot の承認は数えない", () => {
    for (const state of ["CHANGES_REQUESTED", "DISMISSED"])
      assert.deepEqual(approvals(review(1, "APPROVED"), review(2, state)), []);
    assert.deepEqual(approvals(review(1, "APPROVED", "pullfrog[bot]", "Bot")), []);
  });

  it("配列でない答えは読めない", () => {
    assert.equal(reviewsOf({ message: "x" }), null);
  });
});

describe("承認の後の commit が、取り込みだけか", () => {
  const plain = (sha: string) => ({ sha, merge: false });
  const merge = (sha: string) => ({ sha, merge: true });

  it("承認した commit の後が全部取り込みで、一覧が頭まであるときだけ", () => {
    assert.equal(mergedOnlySince(A, B, [plain(A), merge(B)]), true);
    assert.equal(mergedOnlySince(A, C, [plain(A), merge(B), merge(C)]), true);
    assert.equal(mergedOnlySince(A, C, [plain(A), plain(B), merge(C)]), false);
    assert.equal(mergedOnlySince(A, B, [merge(B)]), false);
    assert.equal(mergedOnlySince(A, C, [plain(A), merge(B)]), false);
  });
});

describe("承認の後に変わったファイル", () => {
  const one = at({ "src/a.ts": { patch: "@@ -1 +1,2 @@\n b()\n+guard()" } });

  it("取り込みで行番号と前後の行だけが変わったら、変わっていない", () => {
    const merged = at({ "src/a.ts": { patch: "@@ -9 +9,2 @@\n c()\n+guard()", blob: "2" } });
    assert.deepEqual(changedAfterApproval(one, merged, true), []);
  });

  it("取り込みでない commit があれば、行を別の所へ動かした変更も数える", () => {
    const moved = at({ "src/a.ts": { patch: "@@ -9 +9,2 @@\n c()\n+guard()", blob: "2" } });
    assert.deepEqual(changedAfterApproval(one, moved, false), ["src/a.ts"]);
  });

  /** 同じ形の処理が並ぶファイルに、足した行。中身の SHA は、行のある場所で変わる */
  const guard = (line: number, version: number) => {
    const patch = `@@ -${line},2 +${line},3 @@\n {\n+guard()\n run()`;
    return at({ "src/a.ts": { patch, blob: `${version}` } });
  };

  it("取り込みでない commit があれば、前後の行が同じ別の場所へ移した変更も数える", () => {
    assert.deepEqual(changedAfterApproval(guard(1, 1), guard(9, 2), false), ["src/a.ts"]);
  });

  it("土台が減らした行の分だけ下へ移し、行番号まで同じになった変更も数える", () => {
    assert.deepEqual(changedAfterApproval(guard(9, 1), guard(9, 2), false), ["src/a.ts"]);
  });

  it("土台を取り込んだだけなら、行番号と中身の SHA が変わっても、変わっていない", () => {
    assert.deepEqual(changedAfterApproval(guard(1, 1), guard(9, 2), true), []);
  });

  it("取り込みでない commit があっても、中身の SHA が同じファイルは数えない。SHA が無ければ数える", () => {
    assert.deepEqual(changedAfterApproval(guard(1, 1), guard(1, 1), false), []);
    const files = [{ filename: "src/a.ts", status: "modified", sha: null, patch: "+1" }];
    const unknown = { changes: changesOf({ files }), tree: null };
    assert.deepEqual(changedAfterApproval(unknown, unknown, false), ["src/a.ts"]);
  });

  it("文書とテストも、増えた・減った・改名したファイルも、名前の順に返す", () => {
    const before = at({
      "src/b.ts": { patch: "+1" },
      "src/gone.ts": { patch: "+1", status: "added" },
    });
    const after = at({
      "test/a.test.ts": { patch: "+1", status: "added" },
      "src/c.ts": { patch: "+1", from: "src/b.ts", status: "renamed" },
      "docs/a.md": { patch: "+1" },
    });
    for (const mergedOnly of [true, false])
      assert.deepEqual(changedAfterApproval(before, after, mergedOnly), [
        "docs/a.md",
        "src/b.ts",
        "src/c.ts",
        "src/gone.ts",
        "test/a.test.ts",
      ]);
  });

  it("下の層がマージされて、変更がまるごと土台に移ったファイルは数えない", () => {
    const lower = { "src/lower.ts": { patch: "+1" } };
    const before = at({ "src/a.ts": { patch: "+1" }, ...lower });
    assert.deepEqual(
      changedAfterApproval(before, at({ "src/a.ts": { patch: "+1" } }, lower), false),
      [],
    );
    const undone = { "src/lower.ts": { blob: "0" } };
    assert.deepEqual(
      changedAfterApproval(before, at({ "src/a.ts": { patch: "+1" } }, undone), false),
      ["src/lower.ts"],
    );
  });

  it("土台の変更を打ち消す取り込みは、ファイルの中身が承認のときと同じでも数える", () => {
    const before = at({ "src/a.ts": { patch: "+mine", blob: "1" } });
    const after = at({ "src/a.ts": { patch: "-theirs\n+mine", blob: "1" } });
    assert.deepEqual(changedAfterApproval(before, after, true), ["src/a.ts"]);
  });

  it("実行の権限だけの変更と、改名の元の復活も数える", () => {
    const run = (mode: string) => at({ "run.sh": { patch: "+1", mode } });
    assert.deepEqual(changedAfterApproval(run("100644"), run("100755"), true), ["run.sh"]);
    const renamed = { "src/new.ts": { patch: "+1", from: "src/old.ts" } };
    assert.deepEqual(
      changedAfterApproval(at(renamed), at(renamed, { "src/old.ts": { blob: "0" } }), true),
      ["src/old.ts"],
    );
  });

  it("差分を読めなければ null。木だけが途中で切れていれば、差分だけで決める", () => {
    const unreadable = { changes: null, tree: null };
    assert.equal(changedAfterApproval(unreadable, one, true), null);
    assert.equal(changedAfterApproval(one, unreadable, true), null);
    const gone = at({ "src/a.ts": { patch: "+1" }, "src/new.ts": { patch: "+1" } });
    assert.deepEqual(changedAfterApproval({ ...one, tree: null }, gone, true), [
      "src/a.ts",
      "src/new.ts",
    ]);
    const cut = (s: typeof one) => ({ ...s, tree: { ...s.tree, truncated: true } });
    const lower = at({ "src/lower.ts": { patch: "+1" }, "src/b.ts": { patch: "+1" } });
    assert.deepEqual(changedAfterApproval(lower, cut(at({}, {})), true), [
      "src/b.ts",
      "src/lower.ts",
    ]);
  });
});

describe("承認を外す文", () => {
  it("承認した commit と、変わったファイルの名前を並べる。多ければ残りは数だけ", () => {
    const files = Array.from({ length: 22 }, (_, i) => `f${i}`);
    const message = recallMessage(A, files);
    assert.match(message, /承認した commit a1a1a1a の後に PR の中身が変わった/u);
    assert.ok(message.includes("`f0`・`f1`"));
    assert.ok(message.endsWith("`f19` ほか 2 件"));
    assert.ok(recallMessage(A, files.slice(0, 20)).endsWith("`f19`"));
    assert.ok(recallMessage(A, ["f"]).endsWith("`f`"));
  });

  it("ファイルの名前を、コードの囲みから出さない", () => {
    assert.ok(recallMessage(A, ["a`\n@someone"]).endsWith(": `a  @someone`"));
  });

  it("比べられなかったときは、そう書く", () => {
    assert.match(recallMessage(A, null), /a1a1a1a の後に.*比べられなかった/u);
    assert.match(recallMessage(null, null), /^承認した commit の後に/u);
  });
});
