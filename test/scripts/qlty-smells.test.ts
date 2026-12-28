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
  type Smell,
} from "../../scripts/qlty-smells.ts";

const smell = (
  path: string,
  rule: string,
  name = "",
  { line = 1, value = 9, code = `${rule}@${path}:${line}` }: Partial<Smell> = {},
): Smell => ({
  path,
  line,
  rule,
  message: name === "" ? rule : `${rule} (count = ${value}): ${name}`,
  name,
  value,
  code,
});

describe("changesOf", () => {
  it("足した・変えた・名前を変えたソースと、まだ追っていないソースを拾い、ほかは拾わない", () => {
    const nameStatus = [
      "M\tsrc/a.ts",
      "A\tsrc/b.ts",
      "R087\tsrc/old.ts\tsrc/new.ts",
      "M\tconsole/src/panel.tsx",
      "M\tdocs/x.md",
      "M\t.claude/hooks/notify.mjs",
      "",
    ].join("\n");
    assert.deepEqual(changesOf(nameStatus, "scripts/c.ts\nREADME.md\n"), [
      { path: "src/a.ts", before: "src/a.ts" },
      { path: "src/b.ts", before: undefined },
      { path: "src/new.ts", before: "src/old.ts" },
      { path: "console/src/panel.tsx", before: "console/src/panel.tsx" },
      { path: ".claude/hooks/notify.mjs", before: ".claude/hooks/notify.mjs" },
      { path: "scripts/c.ts", before: undefined },
    ]);
  });

  it("差分が無ければ空", () => {
    assert.deepEqual(changesOf("", ""), []);
  });
});

describe("addedSmells", () => {
  it("土台にもある smell は、行がずれても数えない", () => {
    const base = [smell("src/a.ts", "function-complexity", "plan", { line: 10 })];
    const head = [smell("src/a.ts", "function-complexity", "plan", { line: 42 })];
    assert.deepEqual(addedSmells(head, base), []);
  });

  it("関数を別のファイルへ移しても（名前を変えたファイルも）、新しい smell と見ない", () => {
    const base = [
      smell("src/plan.ts", "function-complexity", "sendActions"),
      smell("src/old.ts", "return-statements", "decide"),
    ];
    const head = [
      smell("src/plan-send.ts", "function-complexity", "sendActions"),
      smell("src/new.ts", "return-statements", "decide"),
    ];
    assert.deepEqual(addedSmells(head, base), []);
  });

  it("新しい関数の smell と、足したファイルの smell を出す", () => {
    const base = [smell("src/a.ts", "function-complexity", "plan")];
    const head = [
      smell("src/a.ts", "function-complexity", "plan"),
      smell("src/a.ts", "function-complexity", "decide"),
      smell("src/b.ts", "similar-code"),
    ];
    assert.deepEqual(addedSmells(head, base), head.slice(1));
  });

  it("前からある smell も、値が土台より増えたら出し、減った・同じなら出さない", () => {
    const base = [smell("src/a.ts", "return-statements", "derive", { line: 10, value: 27 })];
    const same = [smell("src/a.ts", "return-statements", "derive", { line: 12, value: 27 })];
    const fewer = [smell("src/a.ts", "return-statements", "derive", { line: 12, value: 20 })];
    const more = [smell("src/a.ts", "return-statements", "derive", { line: 12, value: 28 })];
    assert.deepEqual(addedSmells(same, base), []);
    assert.deepEqual(addedSmells(fewer, base), []);
    assert.deepEqual(addedSmells(more, base), more);
  });

  it("同じ組に smell がいくつかあるときは、値の大きい順に土台と並べて比べる", () => {
    const base = [
      smell("src/a.ts", "function-complexity", "parse", { line: 1, value: 12 }),
      smell("src/b.ts", "function-complexity", "parse", { line: 1, value: 30 }),
    ];
    const head = [
      smell("src/a.ts", "function-complexity", "parse", { line: 1, value: 13 }),
      smell("src/b.ts", "function-complexity", "parse", { line: 1, value: 30 }),
    ];
    assert.deepEqual(addedSmells(head, base), [head[0]]);
  });

  it("名前の無い smell は、ファイルごとに数と値を比べる（1 つ消して別のファイルに 1 つ足すと出す）", () => {
    const base = [smell("src/a.ts", "boolean-logic", "", { line: 3, value: 4 })];
    const shifted = [smell("src/a.ts", "boolean-logic", "", { line: 7, value: 4 })];
    assert.deepEqual(addedSmells(shifted, base), []);
    const grown = [smell("src/a.ts", "boolean-logic", "", { line: 7, value: 5 })];
    assert.deepEqual(addedSmells(grown, base), grown);
    const elsewhere = [smell("src/b.ts", "boolean-logic", "", { line: 5, value: 4 })];
    assert.deepEqual(addedSmells(elsewhere, base), elsewhere);
  });

  it("名前の無い smell を、コードを変えずに別のファイルへ移したなら出さない", () => {
    const code = "a && b && c";
    const base = [smell("src/a.ts", "boolean-logic", "", { line: 3, value: 3, code })];
    const moved = [smell("src/b.ts", "boolean-logic", "", { line: 5, value: 3, code })];
    assert.deepEqual(addedSmells(moved, base), []);
  });

  it("元のファイルに残したまま別のファイルへ写したら出す", () => {
    const code = "p && q";
    const base = [smell("src/a.ts", "boolean-logic", "", { code })];
    const copy = smell("src/b.ts", "boolean-logic", "", { code });
    assert.deepEqual(addedSmells([...base, copy], base), [copy]);
  });

  it("移した先に前からある smell を、新しいものと見ない", () => {
    const old = smell("src/b.ts", "boolean-logic", "", { value: 3, code: "x && y" });
    const base = [smell("src/a.ts", "boolean-logic", "", { value: 5, code: "p && q" }), old];
    const moved = smell("src/b.ts", "boolean-logic", "", { value: 5, code: "p && q" });
    assert.deepEqual(addedSmells([moved, old], base), []);
  });

  it("移した先で字下げが変わっても、同じコードと見る", () => {
    const base = [smell("src/a.ts", "boolean-logic", "", { code: "a &&\n    b" })];
    const head = [smell("src/b.ts", "boolean-logic", "", { code: "a &&\n  b" })];
    assert.deepEqual(addedSmells(head, base), []);
  });

  it("大きい関数を割った・名前を変えた先の smell は、同じ規則で減らした分に収まれば出さない", () => {
    const rule = "function-complexity";
    const base = [smell("src/a.ts", rule, "big", { value: 34 }), smell("src/a.ts", rule, "old")];
    const big = smell("src/a.ts", rule, "big", { value: 14 });
    const part = smell("src/b.ts", rule, "part", { value: 20 });
    const renamed = smell("src/a.ts", rule, "renamed");
    assert.deepEqual(addedSmells([big, part, renamed], base), []);
    const extra = smell("src/b.ts", rule, "extra", { value: 1 });
    assert.deepEqual(addedSmells([big, part, renamed, extra], base), [extra]);
  });

  it("減らした分で、ほかの規則の新しい smell と、前からある関数の悪化は消さない", () => {
    const rule = "function-complexity";
    const base = [
      smell("src/a.ts", rule, "gone", { value: 50 }),
      smell("src/a.ts", rule, "kept", { value: 12 }),
    ];
    const worsened = smell("src/a.ts", rule, "kept", { value: 13 });
    const returns = smell("src/a.ts", "return-statements", "fresh");
    assert.deepEqual(addedSmells([worsened, returns], base), [worsened, returns]);
  });

  it("同じファイルの中で、前からある式を写して足したら出す", () => {
    const code = "a && b && c";
    const base = [smell("src/a.ts", "boolean-logic", "", { line: 3, value: 3, code })];
    const head = [
      smell("src/a.ts", "boolean-logic", "", { line: 3, value: 3, code }),
      smell("src/a.ts", "boolean-logic", "", { line: 9, value: 3, code }),
    ];
    assert.deepEqual(addedSmells(head, base), [head[1]]);
  });
});

describe("smellsOf", () => {
  it("規則・場所・関数の名前・値・コードを読み、関数でない smell の名前は空にする", () => {
    const json: unknown = [
      {
        ruleKey: "function-complexity",
        message: "Function with high complexity (count = 27): renderPlan",
        value: 27,
        snippet: "function renderPlan() {}",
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
        value: 27,
        code: "function renderPlan() {}",
      },
      {
        path: "src/y.ts",
        line: 3,
        rule: "similar-code",
        message: "Found 27 lines of similar code in 2 locations (mass = 160)",
        name: "",
        value: 0,
        code: "",
      },
    ]);
  });

  it("式と入れ子は、value（しきい値が入る）でなく、測った値を読む", () => {
    const properties = { threshold: 3, actual: 5 };
    const [found] = smellsOf([{ ruleKey: "boolean-logic", value: 3, properties }]);
    assert.equal(found?.value, 5);
  });

  it("文字の項目は、文字列はそのまま、無い値は空、数と真偽値は文字にして読む", () => {
    const [text, missing, scalar] = smellsOf([
      { ruleKey: "r", message: "m", snippet: "s", location: { path: "p" } },
      { ruleKey: null, message: null, location: { path: null } },
      { ruleKey: 1, message: 0, snippet: false, location: { path: 2.5 } },
    ]);
    const fields = ({ path, rule, message, code }: Smell): string[] => [path, rule, message, code];
    assert.deepEqual(fields(text!), ["p", "r", "m", "s"]);
    assert.deepEqual(fields(missing!), ["", "", "", ""]);
    assert.deepEqual(fields(scalar!), ["2.5", "1", "0", "false"]);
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
