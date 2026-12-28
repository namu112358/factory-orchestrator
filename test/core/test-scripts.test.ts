// CI は pnpm test ではなく pnpm run test:coverage を流すので、テストの一覧が package.json の 2 か所にある。
// 片方だけを直して、手元では流れるのに CI では流れないテストができないように、2 つを突き合わせる
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { byCodeUnit } from "../../src/flow/core/order.ts";

const { scripts } = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
) as { scripts: Record<string, string> };

const NODE_TESTS = ["test:core", "test:hooks", "test:scripts", "test:built"];

const COVERED = ["coverage:worker", "coverage:console", "coverage:node", "test:rules"];

/** node --test に渡すテストの場所（"…" で囲んだ glob） */
const globsOf = (command: string): string[] =>
  [...command.matchAll(/"(test\/[^"]+\.test\.ts)"/gu)].map((m) => m[1]);

const runsOf = (command: string): string[] =>
  [...command.matchAll(/node --run (\S+)/gu)].map((m) => m[1]);

describe("CI のテスト（pnpm run test:coverage）は、pnpm test と同じテストを流す", () => {
  it("pnpm test が流すのは、test:coverage が受け持つものだけ", () => {
    assert.deepEqual(
      runsOf(scripts.test).toSorted(byCodeUnit),
      [...NODE_TESTS, "test:rules", "test:console", "test:worker"].toSorted(byCodeUnit),
    );
  });

  it("node:test の場所が同じ", () => {
    const fromTest = NODE_TESTS.flatMap((name) => globsOf(scripts[name]));
    assert.ok(fromTest.length >= NODE_TESTS.length);
    assert.deepEqual(
      globsOf(scripts["coverage:node"]).toSorted(byCodeUnit),
      fromTest.toSorted(byCodeUnit),
    );
  });

  it("Vitest と ast-grep の規則のテストも流す", () => {
    assert.equal(scripts["test:worker"], "vitest run");
    assert.equal(scripts["coverage:worker"], `${scripts["test:worker"]} --coverage`);
    assert.equal(scripts["coverage:console"], `${scripts["test:console"]} --coverage`);
    assert.deepEqual(runsOf(scripts["test:coverage"]), COVERED);
  });

  it("管理画面を組み立ててから、組み立てた管理画面のテストを流す", () => {
    for (const name of ["test:built", "coverage:node"]) {
      const built = scripts[name].indexOf("node --run build:console && ");
      assert.ok(built !== -1 && built < scripts[name].indexOf("test/built/"), name);
    }
  });
});

describe("CI は、検査をジョブに分け、1 つずつ最後まで流す", () => {
  const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
  const [, ...jobs] = read(".github/workflows/ci.yml")
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n")
    .split(/\n(?= {2}[\w-]+:\n {4}name: )/u);
  const jobOf = (id: string): string => {
    const job = jobs.find((text) => text.startsWith(`  ${id}:\n`));
    assert.ok(job, id);
    return job;
  };
  const split = jobs
    .map((job) => /^ {2}([\w-]+):/u.exec(job)?.[1] ?? "")
    .filter((id) => id.startsWith("check-"));
  const needsOf = (id: string): string[] =>
    /\n {4}needs: \[(.*)\]\n/u.exec(jobOf(id))?.[1].split(", ") ?? [];
  const checks = split.map(jobOf).join("\n");
  const steps = split.flatMap((id) => {
    const job = jobOf(id);
    return job
      .slice(job.indexOf("\n    steps:\n"))
      .split(/\n {6}- (?:&\w+\n {8})?/u)
      .slice(1);
  });
  const ran = [
    ...checks.matchAll(
      /^ *(?:run:|-) *pnpm run (\S+)(?: --(?:reporter|format) github.*| --shard="\$SHARD")?$/gmu,
    ),
  ].map((m) => m[1]);

  it("手元の typecheck・format:check・lint・テストの全部を流す", () => {
    // Fallow は、土台と出し方が手元と違うので、CI ではスクリプトを通さない（次のテスト）
    const lint = runsOf(scripts.lint).filter((name) => name !== "debt:fallow");
    assert.deepEqual(
      ran.toSorted(byCodeUnit),
      ["typecheck", "format:check", ...lint, ...COVERED].toSorted(byCodeUnit),
    );
  });

  describe("Fallow の段", () => {
    const step = steps.find((text) => text.startsWith("id: fallow\n")) ?? "";
    const command = /\n {8}run: (.*)/u.exec(step)?.[1] ?? "";

    it("手元と同じ検査を、CI の土台で流し、合否は Fallow の終了コードのまま", () => {
      // Fallow は --base に渡した commit そのものと比べる。main の頭を渡すと、main に先に入った変更まで差に出る
      const local = 'fallow audit --base "$(/usr/bin/git merge-base HEAD origin/main)"';
      assert.equal(scripts["debt:fallow"], local);
      assert.ok(runsOf(scripts.lint).includes("debt:fallow"));
      const ci = local.replace(/"\$\(.*\)"/u, "HEAD^1");
      assert.ok(command.startsWith(`pnpm exec ${ci} --format github-annotations | sed `), command);
      // 書かないと pipefail が付かず、sed の終了コードになる
      assert.match(step, /\n {8}shell: bash\n/u);
    });

    it("注釈の題の頭にだけ検査の名前を足し、守りを弱めて落ちた理由は error にする", () => {
      const sed = command.slice(command.indexOf("| ") + 2);
      const input = [
        "::error file=src/a.ts,line=1,col=2,title=Unused export::title=x は使われない",
        "::notice::Fallow: Gates: failed audit-verdict; passed guardrail-weakening. title=x",
        "::notice::Fallow: Gates: passed audit-verdict, guardrail-weakening.",
        "::notice::Fallow: Gates: failed guardrail-weakening (1 against 0); warned audit-verdict.",
        "::notice::Fallow: Gates: failed audit-verdict, guardrail-weakening (1 against 0).",
      ];
      const { stdout } = spawnSync("/bin/bash", ["-e", "-c", sed], {
        env: { PATH: process.env.PATH },
        input: `${input.join("\n")}\n`,
        encoding: "utf8",
      });
      assert.deepEqual(stdout.trimEnd().split("\n"), [
        "::error file=src/a.ts,line=1,col=2,title=Fallow%3A Unused export::title=x は使われない",
        input[1],
        input[2],
        input[3].replace("::notice::", "::error title=Fallow%3A guardrail-weakening::"),
        input[4].replace("::notice::", "::error title=Fallow%3A guardrail-weakening::"),
      ]);
    });
  });

  it("落ちたのに通る書き方が無い", () => {
    assert.doesNotMatch(checks + jobOf("check"), /continue-on-error|\|\| *(?:true|:)/u);
  });

  it("コマンドを流す段は、まとめに出る id を持ち、前が落ちても流れる（用意とまとめを除く）", () => {
    const commands = steps.filter((step) => /^(?: {8})?run:/mu.test(step));
    assert.ok(commands.length > ran.length);
    for (const step of commands) {
      if (step.startsWith("name: 落ちた検査をまとめる")) continue;
      assert.match(step, /^(?: {8})?id: [\w-]+$/mu, step);
      if (step.startsWith("id: install")) continue;
      assert.match(step, /^ {8}if: \$\{\{ !cancelled\(\) /mu, step);
    }
  });

  it("分けたジョブは、どれも落ちた検査をまとめる", () => {
    for (const id of split) assert.match(jobOf(id), /\n {6}- (?:&|\*)summary\n/u, id);
  });

  it("check と sonar は、分けたジョブの全部を待つ", () => {
    assert.deepEqual(needsOf("check"), split);
    assert.deepEqual(needsOf("sonar"), [...split, "dynamic-ci"]);
    for (const id of split) {
      assert.match(jobOf("sonar"), new RegExp(`needs\\.${id}\\.result == 'success'`, "u"));
    }
  });

  it("版の PR だけ、どのジョブも流さない（名前だけでは飛ばさない。sonar と flaky-tests は、飛んだジョブを待つので飛ぶ）", () => {
    const release =
      "!(startsWith(github.head_ref, 'release-please--') && github.event.pull_request.user.login == 'github-actions[bot]')";
    for (const id of ["dynamic-ci", ...split, "check"]) {
      assert.ok(jobOf(id).includes(`&&\n      ${release}`), id);
    }
    assert.equal(jobs.join("\n").split("release-please--").length - 1, split.length + 2);
  });

  it("check は、分けたジョブが落ちても流れ、全部が success のときだけ通る", () => {
    const check = jobOf("check");
    assert.match(check, /\n {4}if: >-\n {6}!cancelled\(\) &&\n {6}!\(startsWith\(.*\)\n {4}\w/u);
    const script = check.slice(check.indexOf("run: |\n") + "run: |\n".length);
    const passes = (...results: string[]): boolean => {
      const needs = Object.fromEntries(results.map((result, i) => [`check-${i}`, { result }]));
      const { status } = spawnSync("/bin/bash", ["-e", "-c", script], {
        env: { PATH: process.env.PATH, NEEDS: JSON.stringify(needs) },
      });
      return status === 0;
    };
    assert.equal(passes("success", "success"), true);
    assert.equal(passes(), false);
    for (const result of ["failure", "cancelled", "skipped"]) {
      assert.equal(passes("success", result), false, result);
      assert.equal(passes(result, "success"), false, result);
    }
  });

  it("flaky-tests は、main のテストが落ちても結果を送り、落ちたテストを通ったことにしない", () => {
    const job = jobOf("flaky-tests");
    assert.match(job, /github\.event_name == 'push' &&/u);
    assert.match(job, /needs\.check-worker\.result == 'failure'/u);
    assert.match(job, /\n {10}quarantine: false\n/u);
    // 鍵を、テストのコードが動くジョブに渡さない
    assert.doesNotMatch(checks, /secrets\./u);
  });

  it("Mergify に、落ちた Vitest のテストをやり直させない", () => {
    const vitest = steps.filter((step) => /pnpm run coverage:(?:console|worker)/u.test(step));
    assert.equal(vitest.length, 2);
    for (const step of vitest) assert.match(step, /^ {10}MERGIFY_TEST_RETRY_ENABLE: "false"$/mu);
  });

  it("sonar は、分けた Worker のテストの全部のカバレッジを読む", () => {
    const shards = /\n {8}shard: \[(.*)\]\n/u.exec(jobOf("check-worker"))?.[1].split(", ") ?? [];
    assert.deepEqual(
      shards,
      shards.map((_, i) => String(i + 1)),
    );
    const paths = /^sonar\.javascript\.lcov\.reportPaths=(.*)$/mu.exec(
      read("sonar-project.properties"),
    );
    assert.deepEqual(paths?.[1].split(","), [
      ...shards.map((shard) => `coverage/coverage-worker-${shard}/lcov.info`),
      "coverage/coverage-node/console/lcov.info",
      "coverage/coverage-node/node.lcov",
    ]);
  });
});
