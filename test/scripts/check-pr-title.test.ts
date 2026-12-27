/**
 * PR の題の確かめ。種類は release-please-config.json の changelog-sections、scope は release-scopes.json から読む。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { titleProblem } from "../../scripts/check-pr-title.ts";
import {
  changelogSections,
  OTHER_EMOJI,
  OTHER_HEADING,
  matchesGlob,
  pathProblems,
  readReleaseConfig,
  releaseScopes,
} from "../../scripts/release-config.ts";
import { byCodeUnit } from "../../src/flow/core/order.ts";
import { TITLE_CHECK_NAME } from "../../src/flow/core/rules.ts";

const config: unknown = JSON.parse(
  readFileSync(new URL("../../release-please-config.json", import.meta.url), "utf8"),
);
const { sections, scopes } = readReleaseConfig();

describe("changelogSections", () => {
  it("changelog-sections を、並びのまま読む", () => {
    assert.deepEqual(
      changelogSections({
        "changelog-sections": [
          { type: "feat", section: "足したこと" },
          { type: "fix", section: "直したこと", hidden: true },
        ],
      }),
      [
        { type: "feat", section: "足したこと", hidden: false },
        { type: "fix", section: "直したこと", hidden: true },
      ],
    );
  });

  it("利用者に関わらない種類は、変更履歴に出さない", () => {
    const hidden = sections.filter((s) => s.hidden).map((s) => s.type);
    assert.deepEqual(hidden.sort(byCodeUnit), [
      "build",
      "chore",
      "ci",
      "docs",
      "refactor",
      "style",
      "test",
    ]);
    assert.deepEqual(
      sections
        .filter((s) => !s.hidden)
        .map((s) => s.type)
        .sort(byCodeUnit),
      ["feat", "fix", "perf", "revert"],
    );
  });

  it("タグと版の PR の題に、部品の名前を入れない（v<版>・`chore(main): release <版>`。docs/runbooks/deploy.md）", () => {
    assert.equal((config as Record<string, unknown>)["include-component-in-tag"], false);
  });

  it("changelog-sections が無い・種類の形が違う・見出しが無いときは止まる", () => {
    assert.throws(() => changelogSections({}));
    assert.throws(() => changelogSections({ "changelog-sections": [] }));
    assert.throws(() =>
      changelogSections({ "changelog-sections": [{ type: "Feat", section: "x" }] }),
    );
    assert.throws(() => changelogSections({ "changelog-sections": [{ section: "x" }] }));
    assert.throws(() => changelogSections({ "changelog-sections": [{ type: "feat" }] }));
  });
});

describe("releaseScopes", () => {
  const one = (scope: string, heading: string, emoji = "🧭") => ({
    scope,
    heading,
    emoji,
    description: "x",
    paths: ["x"],
  });

  it("release-scopes.json の scope・見出し・絵文字は重ならず、どれも「その他」と重ならない", () => {
    assert.equal(new Set(scopes.map((s) => s.scope)).size, scopes.length);
    assert.equal(new Set(scopes.map((s) => s.heading)).size, scopes.length);
    assert.equal(new Set(scopes.map((s) => s.emoji)).size, scopes.length);
    assert.ok(scopes.every((s) => s.heading !== OTHER_HEADING && s.emoji !== OTHER_EMOJI));
  });

  it("絵文字は 1 つ（異体字セレクタ付きも可）。無い・2 つ・字・重なり・「その他」の絵文字は止まる", () => {
    assert.equal(releaseScopes({ scopes: [one("a", "甲", "🗄️")] })[0]!.emoji, "🗄️");
    for (const emoji of ["", "🧭🧭", "A", "指", OTHER_EMOJI])
      assert.throws(() => releaseScopes({ scopes: [one("a", "甲", emoji)] }), /emoji/u, emoji);
    assert.throws(
      () => releaseScopes({ scopes: [one("a", "甲", "📥"), one("b", "乙", "📥")] }),
      /emoji が重なる/u,
    );
  });

  it("scope・見出しの重なり・「その他」・ASCII でない scope・paths の無いものは止まる", () => {
    assert.throws(
      () => releaseScopes({ scopes: [one("a", "甲", "📥"), one("a", "乙", "📤")] }),
      /scope が重なる/u,
    );
    assert.throws(
      () => releaseScopes({ scopes: [one("a", "甲", "📥"), one("b", "甲", "📤")] }),
      /heading が重なる/u,
    );
    assert.throws(() => releaseScopes({ scopes: [one("a", OTHER_HEADING)] }));
    assert.throws(() =>
      releaseScopes({ scopes: [one("オーケストレーター", "オーケストレーター")] }),
    );
    assert.throws(() => releaseScopes({ scopes: [one("A", "甲")] }));
    assert.throws(() =>
      releaseScopes({
        scopes: [{ scope: "a", heading: "甲", emoji: "🧭", description: "x", paths: [] }],
      }),
    );
    assert.throws(() => releaseScopes({ scopes: [] }));
    assert.throws(() => releaseScopes({}));
  });
});

describe("release-scopes.json の paths", () => {
  const tracked = spawnSync("git", ["ls-files"], {
    cwd: fileURLToPath(new URL("../..", import.meta.url)),
    encoding: "utf8",
  })
    .stdout.split("\n")
    .filter((p) => p !== "");
  // 機能に割り振る場所。ここのファイルは、どれもちょうど 1 つの機能に入る
  const AREAS = [
    "src/",
    "scripts/",
    "migrations/",
    ".github/workflows/",
    "docs/jobs/",
    ".claude/hooks/",
    "wrangler.jsonc",
    "release-please-config.json",
    "release-scopes.json",
    ".mergify.yml",
    ".pullfrog/",
  ];
  const inAreas = tracked.filter((p) =>
    AREAS.some((a) => (a.endsWith("/") ? p.startsWith(a) : p === a)),
  );

  it("glob: `*` は `/` を越えず、`**` は越える", () => {
    assert.ok(matchesGlob("docs/jobs/**", "docs/jobs/fix.md"));
    assert.ok(matchesGlob("docs/jobs/**", "docs/jobs/a/b.md"));
    assert.ok(!matchesGlob("docs/jobs/**", "docs/jobs.md"));
    assert.ok(matchesGlob("src/director*.ts", "src/director-plan.ts"));
    assert.ok(!matchesGlob("src/director*.ts", "src/director/x.ts"));
    assert.ok(!matchesGlob("src/index.ts", "src/indexXts"));
  });

  it("割り振るファイルはどれもちょうど 1 つの機能に入り、どの glob も 1 つ以上のファイルに当たる", () => {
    assert.ok(inAreas.length > 0 && AREAS.every((a) => inAreas.some((p) => p.startsWith(a))));
    const problems = pathProblems(inAreas, tracked, scopes);
    assert.equal(
      problems.length,
      0,
      `release-scopes.json の paths を直す:\n${problems.join("\n")}`,
    );
  });

  it("ずれは、入らないファイル・2 つに入るファイル・当たらない glob として出す", () => {
    const two = [
      { scope: "a", heading: "甲", emoji: "🧭", description: "x", paths: ["src/**", "old/*.ts"] },
      { scope: "b", heading: "乙", emoji: "📥", description: "x", paths: ["src/b.ts"] },
    ];
    assert.deepEqual(
      pathProblems(["src/a.ts", "src/b.ts", "x.ts"], ["src/a.ts", "src/b.ts", "x.ts"], two),
      [
        "2 つの機能に入る: src/b.ts（a・b）",
        "どの機能にも入らない: x.ts",
        "どのファイルにも当たらない: a の old/*.ts",
      ],
    );
  });
});

describe("titleProblem", () => {
  const problem = (title: string) => titleProblem(title, sections, scopes);

  it("変更履歴に出る種類は一覧の scope 付き、出ない種類は scope を省いても通す（`!` も可）", () => {
    for (const title of [
      "feat(deploy): release-please を入れ、版（Release）を作ったときに配る",
      "fix(director): 期限の数え違いを直す",
      "feat(ingest)!: 受け口の形を変える",
      "docs: 手順を足す",
      "chore(release)!: 依存を上げる",
      "ci: 段を足す",
    ])
      assert.equal(problem(title), undefined, title);
  });

  it("scope の無い feat・fix は落とす", () => {
    for (const title of ["feat: 題", "fix: 題", "feat!: 題"])
      assert.match(problem(title) ?? "", /変更履歴に出るので、scope を/u, title);
  });

  it("一覧に無い scope は、種類が変更履歴に出なくても落とす", () => {
    assert.match(problem("feat(deps): 題") ?? "", /scope `deps` は release-scopes\.json に無い/u);
    assert.match(problem("chore(deps): 題") ?? "", /scope `deps` は release-scopes\.json に無い/u);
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
      assert.match(problem(title) ?? "", /形でない/u, title);
    assert.match(problem("wip: 題") ?? "", /`wip` は release-please-config\.json に無い/u);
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

  it("合えば 0、合わなければ 1 で、理由と種類・scope の一覧を出す", () => {
    assert.equal(run("docs: 手順を足す").status, 0);
    assert.equal(run("feat(director): 題").status, 0);
    const r = run("手順を足す");
    assert.equal(r.status, 1);
    assert.match(r.stderr, /形でない.*: "手順を足す"/u);
    assert.match(r.stderr, /種類: feat, fix, /u);
    assert.match(r.stderr, /scope が要る種類: feat, fix, perf, revert/u);
    assert.match(r.stderr, /\n {2}director（オーケストレーター）: .*src\/director\/\*\*/u);
    assert.match(run("feat: 題").stderr, /\n {2}hooks（フック）: .*\.claude\/hooks\//u);
  });
});

describe("pr-title.yml と ci.yml", () => {
  const read = (name: string) =>
    readFileSync(new URL(`../../.github/workflows/${name}`, import.meta.url), "utf8");
  const workflow = read("pr-title.yml");
  const ci = read("ci.yml");
  const job = workflow.slice(workflow.indexOf("\n  pr-title:\n"));

  it("ジョブの名前が、オーケストレーターと Mergify の読む題の検査のチェックの名前", () => {
    assert.match(job, new RegExp(`\\n {4}name: ${TITLE_CHECK_NAME}\\n`, "u"));
  });

  it("題を環境変数で渡して確かめる（題を run の字に埋め込まない）", () => {
    assert.match(job, /\n {10}PR_TITLE: \$\{\{ github\.event\.pull_request\.title \}\}\n/u);
    assert.match(job, /\n {8}run: node .*scripts\/check-pr-title\.ts\n/u);
    assert.equal(workflow.match(/pull_request\.title/gu)?.length, 1);
  });

  it("Mergify の列の試しの PR（頭のブランチが mergify/merge-queue/）と release-please の版の PR（release-please--）では、題を確かめない", () => {
    assert.match(
      job,
      /\n {4}if: \$\{\{ !startsWith\(github\.head_ref, 'mergify\/merge-queue\/'\) && !startsWith\(github\.head_ref, 'release-please--'\) \}\}\n/u,
    );
  });

  it("題を直したら確かめ直し、頭の commit ごとにも確かめる", () => {
    assert.match(
      workflow,
      /\n {2}pull_request:\n {4}types: \[opened, synchronize, reopened, edited\]\n/u,
    );
  });

  it("ci.yml は本文の書き換え（edited）で流れ直さず、題を確かめない（列の試しの PR で check が落ち着かなくなる。Issue #467）", () => {
    assert.match(ci, /\n {2}pull_request:\n {4}types: \[opened, synchronize, reopened\]\n/u);
    assert.doesNotMatch(ci, /check-pr-title/u);
  });
});
