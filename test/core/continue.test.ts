/**
 * 分けた PR の残りを、人に聞かずに続けてよいか（src/director/core/continue.ts）。番号は Issue #2174 の「必ず人を待つ場合」
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "node:test";

import {
  type ContinueFacts,
  continueWait,
  MECHANISM_PATHS,
} from "../../src/director/core/continue.ts";
import { protectionOf } from "../../src/dispatch/core/protected-paths.ts";

type Change = Partial<ContinueFacts>;

const BODY = "## 目的\n速くする。\n\n## 受入条件\n- [ ] A\n- [ ] B\n- [ ] C";
const LABELS = ["next:implement", "risk:moderate", "effort:medium"];
const LIGHT = "risk:minor effort:low";
const remaining = { criteria: ["C"], next: "C を作る", files: ["src/a.ts"], human: false };

const FACTS: ContinueFacts = {
  remaining,
  before: null,
  continued: 0,
  merged: true,
  started: { body: BODY, labels: LABELS },
  now: { body: BODY, labels: LABELS },
  stopped: false,
  authorTrust: "trusted",
  codeowners: "/.github/ @owner\n/src/guard.ts @owner\n",
  protection: protectionOf("migrations/", undefined),
  line: "auto",
};
const left = (part: Partial<typeof remaining>): Change => ({
  remaining: { ...remaining, ...part },
});
const files = (paths: string): Change => left({ files: paths.split(" ").filter(Boolean) });
const labels = (now: string, started = now): Change => {
  const look = (names: string) => ({ body: BODY, labels: names.split(" ") });
  return { now: look(now), started: look(started) };
};
const bodies = (now: string | null, started: string | null = BODY): Change => ({
  now: { body: now, labels: LABELS },
  started: { body: started, labels: LABELS },
});
const again = (continued: number, ...criteria: string[]): Change => {
  return { continued, before: { ...remaining, criteria } };
};
const guards = (...value: Parameters<typeof protectionOf>): Change => {
  return { protection: protectionOf(...value) };
};

/** どの変え方でも、答えが wait になる。null は続ける */
const answers = (wait: ReturnType<typeof continueWait>, name: string, ...changes: Change[]) => {
  it(`${name} → ${wait ?? "続ける"}`, () => {
    for (const change of changes) {
      assert.equal(continueWait({ ...FACTS, ...change }), wait, JSON.stringify(change));
    }
  });
};

answers(null, "どの場合にも当たらない", {}, { codeowners: "", ...guards("", undefined) });
answers(null, "チェックの印だけが変わった", bodies(BODY.replace("[ ] B", "[x] B")));
answers(null, "見立てが軽くなった", labels(LIGHT, LABELS.join(" ")));
answers(null, "記号の入ったファイルの名前", files("app/(shop)/[id]/page.tsx docs/設計.md"));
answers(null, "2 回めの続きで、残りが減った", again(1, "B", "C"));
answers("no-remaining", "1. 残りが無いか、形が合わない", { remaining: null });
answers("off-scope", "2. 受入条件に無い残り", left({ criteria: ["A", "D"] }));
answers(
  "off-scope",
  "2. 目的か受入条件が変わったか、見出しが無いか、本文が分からない",
  bodies(BODY.replace("速く", "安く")),
  bodies(`${BODY}\n- [ ] D`),
  bodies("- [ ] A", "- [ ] A"),
  bodies(null),
  bodies(BODY, null),
);
answers(
  "too-heavy",
  "3. 始めたときより重いか、上限を超えるか（priority:p0 でも）、見立てが無い",
  labels("risk:moderate effort:low", LIGHT),
  labels("risk:minor effort:medium", LIGHT),
  labels(LIGHT, "risk:minor"),
  labels(LIGHT, "effort:low"),
  labels("risk:severe effort:low priority:p0"),
  labels("risk:critical effort:low"),
  labels("risk:minor effort:high"),
  labels("risk:minor", LIGHT),
  labels("effort:low", LIGHT),
);
answers(null, "段階が「広い」なら、広げた上限まで", {
  line: "wide",
  ...labels("risk:severe effort:high"),
});
answers("too-heavy", "3. 段階が「広い」でも risk:critical は聞く", {
  line: "wide",
  ...labels("risk:critical effort:low"),
});
answers("guarded-files", "4. files が空", files(""));
answers("guarded-files", "4. 番人", files("src/a.ts src/guard.ts"), files(".github/a.yml"));
answers("guarded-files", "4. 仕組みのファイル", files(".claude/a.json"), files("docs/jobs/a.md"));
answers("guarded-files", "4. PROTECTED_PATHS のファイル", files("migrations/0001_a.sql"));
const UNSURE =
  "docs/ src/dispatch pkg.d/guard src/*.ts src/{a,guard}.ts /AGENTS.md `AGENTS.md` ./src/guard.ts docs/../AGENTS.md a.ts・AGENTS.md AGENTS.md（注）";
for (const path of UNSURE.split(" ")) {
  answers("guarded-files", `4. 1 つのファイルと言い切れないパス ${path}`, files(path));
}
answers("guarded-files", "4. CODEOWNERS を読めない", { codeowners: null });
answers("guarded-files", "4. 設定を読めない", guards("", "unavailable"));
answers("guarded-files", "4. 設定に読めない項目がある", guards("*.sql", undefined));
answers("needs-human", "5. 人の操作か答えが要る", left({ human: true }));
answers("no-progress", "6. PR がマージされずに閉じた", { merged: false });
answers("no-progress", "6. 2 回めの続きで、残りが減っていない", again(1, "C"), again(1, "A", "B"));
answers("no-progress", "6. 2 回めの続きで、前の残りが分からない", { continued: 1 });
answers("held", "7. リポジトリを止めている", { stopped: true });
for (const label of ["state:needs-answer", "state:needs-help", "next:human"]) {
  answers("held", `7. ${label} が付いている`, labels(`${LIGHT} ${label}`));
}
answers("untrusted-author", "8. 書いた人が外の人", { authorTrust: "outside" });
answers("untrusted-author", "8. 書いた人を確かめられない", { authorTrust: "unverified" });
answers("limit", "9. 2 回続けた", again(2, "B", "C"));
answers("no-remaining", "2 つ以上に当たれば、番号の小さいほう", { remaining: null, stopped: true });

it("仕組みのファイルの一覧は、整えの手順書（docs/jobs/refine.md）と同じ", () => {
  const guide = readFileSync(new URL("../../docs/jobs/refine.md", import.meta.url), "utf8");
  const [, list = ""] = /仕組みのファイルは次のものです.*\n((?: +- .*\n)+)/u.exec(guide) ?? [];
  const written = Array.from(list.matchAll(/`([^`]+?)\/?`/gu), ([, path]) => path);
  assert.deepEqual(new Set(written), new Set(MECHANISM_PATHS));
});
