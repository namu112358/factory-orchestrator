/**
 * Qlty の smells の比べ（scripts/qlty-smells.ts）のうち、git と Qlty CLI を呼ばない部分。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  addedSmells,
  changesOf,
  qltyTarget,
  smellsOf,
  type Change,
  type Smell,
} from "../../scripts/qlty-smells.ts";

const smell = (path: string, rule: string, name = "", line = 1): Smell => ({
  path,
  line,
  rule,
  message: name === "" ? rule : `${rule} (count = 9): ${name}`,
  name,
});

describe("changesOf", () => {
  it("足した・変えた・名前を変えたソースと、まだ追っていないソースを拾い、ほかは拾わない", () => {
    const nameStatus = [
      "M\tsrc/a.ts",
      "A\tsrc/b.ts",
      "R087\tsrc/old.ts\tsrc/new.ts",
      "M\tdocs/x.md",
      "M\t.claude/hooks/notify.mjs",
      "",
    ].join("\n");
    assert.deepEqual(changesOf(nameStatus, "scripts/c.ts\nREADME.md\n"), [
      { path: "src/a.ts", before: "src/a.ts" },
      { path: "src/b.ts", before: undefined },
      { path: "src/new.ts", before: "src/old.ts" },
      { path: ".claude/hooks/notify.mjs", before: ".claude/hooks/notify.mjs" },
      { path: "scripts/c.ts", before: undefined },
    ]);
  });

  it("差分が無ければ空", () => {
    assert.deepEqual(changesOf("", ""), []);
  });
});

describe("addedSmells", () => {
  const changes: Change[] = [
    { path: "src/a.ts", before: "src/a.ts" },
    { path: "src/new.ts", before: "src/old.ts" },
    { path: "src/b.ts", before: undefined },
  ];

  it("土台にもある smell は、行がずれても数えない", () => {
    const base = [smell("src/a.ts", "function-complexity", "plan", 10)];
    const head = [smell("src/a.ts", "function-complexity", "plan", 42)];
    assert.deepEqual(addedSmells(head, base, changes), []);
  });

  it("名前を変えたファイルは、土台の元の名前と比べる", () => {
    const base = [smell("src/old.ts", "file-complexity")];
    const head = [smell("src/new.ts", "file-complexity")];
    assert.deepEqual(addedSmells(head, base, changes), []);
  });

  it("新しい関数の smell と、足したファイルの smell を出す", () => {
    const base = [smell("src/a.ts", "function-complexity", "plan")];
    const head = [
      smell("src/a.ts", "function-complexity", "plan"),
      smell("src/a.ts", "function-complexity", "decide"),
      smell("src/b.ts", "file-complexity"),
    ];
    assert.deepEqual(addedSmells(head, base, changes), head.slice(1));
  });

  it("名前の無い smell は、ファイルと規則ごとの数が増えたときだけ、その組をみな出す", () => {
    const base = [smell("src/a.ts", "boolean-logic", "", 3)];
    const same = [smell("src/a.ts", "boolean-logic", "", 5)];
    assert.deepEqual(addedSmells(same, base, changes), []);
    const more = [...same, smell("src/a.ts", "boolean-logic", "", 9)];
    assert.deepEqual(addedSmells(more, base, changes), more);
  });
});

describe("smellsOf", () => {
  it("規則・場所・関数の名前を読み、関数でない smell の名前は空にする", () => {
    const json: unknown = [
      {
        ruleKey: "function-complexity",
        message: "Function with high complexity (count = 27): renderPlan",
        location: { path: "src/x.ts", range: { startLine: 150, endLine: 200 } },
      },
      {
        ruleKey: "similar-code",
        message: "Found 27 lines of similar code in 2 locations (mass = 160)",
        location: { path: "src/y.ts", range: { startLine: 3 } },
      },
    ];
    assert.deepEqual(smellsOf(json), [
      {
        path: "src/x.ts",
        line: 150,
        rule: "function-complexity",
        message: "Function with high complexity (count = 27): renderPlan",
        name: "renderPlan",
      },
      {
        path: "src/y.ts",
        line: 3,
        rule: "similar-code",
        message: "Found 27 lines of similar code in 2 locations (mass = 160)",
        name: "",
      },
    ]);
  });

  it("配列でない答えは受けない", () => {
    assert.throws(() => smellsOf({ issues: [] }), /配列でない/u);
  });
});

describe("qltyTarget", () => {
  it("Linux は musl の版、macOS は Apple の版を選ぶ", () => {
    assert.equal(qltyTarget("linux", "x64"), "x86_64-unknown-linux-musl");
    assert.equal(qltyTarget("linux", "arm64"), "aarch64-unknown-linux-musl");
    assert.equal(qltyTarget("darwin", "arm64"), "aarch64-apple-darwin");
    assert.equal(qltyTarget("darwin", "x64"), "x86_64-apple-darwin");
  });

  it("版の無い OS は undefined", () => {
    assert.equal(qltyTarget("win32", "x64"), undefined);
    assert.equal(qltyTarget("linux", "ia32"), undefined);
  });
});
