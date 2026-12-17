/**
 * PR の題の確かめ。種類は release-please-config.json の changelog-sections から読む。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

import { titleProblem, titleTypes } from "../../scripts/check-pr-title.ts";

const config: unknown = JSON.parse(
  readFileSync(new URL("../../release-please-config.json", import.meta.url), "utf8"),
);
const types = titleTypes(config);

describe("titleTypes", () => {
  it("changelog-sections の種類を、並びのまま読む", () => {
    assert.deepEqual(
      titleTypes({ "changelog-sections": [{ type: "feat" }, { type: "fix", hidden: true }] }),
      ["feat", "fix"],
    );
  });

  it("利用者に関わらない種類は、変更履歴に出さない", () => {
    const sections = (config as { "changelog-sections": { type: string; hidden?: boolean }[] })[
      "changelog-sections"
    ];
    const hidden = sections.filter((s) => s.hidden === true).map((s) => s.type);
    assert.deepEqual(hidden.sort(), ["build", "chore", "ci", "docs", "refactor", "style", "test"]);
    assert.deepEqual(types.filter((t) => !hidden.includes(t)).sort(), [
      "feat",
      "fix",
      "perf",
      "revert",
    ]);
  });

  it("タグと版の PR の題に、部品の名前を入れない（v<版>・`chore(main): release <版>`。docs/deploy.md）", () => {
    assert.equal((config as Record<string, unknown>)["include-component-in-tag"], false);
  });

  it("changelog-sections が無い・種類の形が違うときは止まる", () => {
    assert.throws(() => titleTypes({}));
    assert.throws(() => titleTypes({ "changelog-sections": [] }));
    assert.throws(() => titleTypes({ "changelog-sections": [{ type: "Feat" }] }));
    assert.throws(() => titleTypes({ "changelog-sections": [{ section: "x" }] }));
  });
});

describe("titleProblem", () => {
  it("`<種類>: <題>`・scope 付き・`!` 付きは通す", () => {
    for (const title of [
      "feat: release-please を入れ、版（Release）を作ったときに配る",
      "fix(director): 期限の数え違いを直す",
      "feat!: 受け口の形を変える",
      "chore(deps)!: 依存を上げる",
    ])
      assert.equal(titleProblem(title, types), undefined, title);
  });

  it("形の違う題・設定に無い種類は落とす", () => {
    for (const title of [
      "配りを直す",
      "feat:題",
      "feat: ",
      "Feat: 題",
      "feat(): 題",
      "feat (x): 題",
      " feat: 題",
      "[WIP] feat: 題",
    ])
      assert.match(titleProblem(title, types) ?? "", /形でない/, title);
    assert.match(
      titleProblem("wip: 題", types) ?? "",
      /`wip` は release-please-config\.json に無い/,
    );
  });
});

describe("道具として流す", () => {
  const run = (title: string) =>
    spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--no-warnings",
        fileURLToPath(new URL("../../scripts/check-pr-title.ts", import.meta.url)),
      ],
      { env: { PATH: process.env.PATH ?? "", PR_TITLE: title }, encoding: "utf8" },
    );

  it("合えば 0、合わなければ 1 で、理由と種類の一覧を出す", () => {
    assert.equal(run("docs: 手順を足す").status, 0);
    const r = run("手順を足す");
    assert.equal(r.status, 1);
    assert.match(r.stderr, /形でない.*: "手順を足す"/);
    assert.match(r.stderr, /種類: feat, fix, /);
  });
});

describe("ci.yml の check", () => {
  const ci = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
  const step = ci.slice(ci.indexOf("      - name: PR の題の形を確かめる\n"));

  it("PR のときだけ、題を環境変数で渡して確かめる（push の check・題の無い出来事では落とさない）", () => {
    assert.ok(step.length > 0 && step.length < ci.length);
    assert.match(step, /\n {8}if: github\.event_name == 'pull_request' && /);
    assert.match(step, /\n {10}PR_TITLE: \$\{\{ github\.event\.pull_request\.title \}\}\n/);
    assert.match(step, /\n {8}run: node .*scripts\/check-pr-title\.ts\n/);
    // 題を run の字に埋め込まない
    assert.equal(ci.match(/pull_request\.title/g)?.length, 1);
  });

  it("Mergify の列の試しの PR（頭のブランチが mergify/merge-queue/）では、題を確かめない", () => {
    assert.match(
      step,
      /\n {8}if: .*&& !startsWith\(github\.head_ref, 'mergify\/merge-queue\/'\)\n/,
    );
  });

  it("題を直したら確かめ直す", () => {
    assert.match(
      ci,
      /\n {2}pull_request:\n(?: +#.*\n)? {4}types: \[opened, synchronize, reopened, edited\]\n/,
    );
  });
});
