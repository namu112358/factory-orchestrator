import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runInNewContext } from "node:vm";

const REPOSITORY = "o/r";
const TREE = "a".repeat(40);
const SPLIT = ["check-static", "check-node", "check-worker"] as const;
type Job = (typeof SPLIT)[number] | "reuse" | "check" | "sonar";

const ci = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
const jobOf = (id: Job): string => {
  const start = ci.indexOf(`\n  ${id}:\n    name: `);
  assert.notEqual(start, -1, id);
  const rest = ci.slice(start + 1);
  const end = rest.search(/\n(?: {2}#.*\n| {2}[\w-]+:\n|\n)/u);
  return end === -1 ? rest : rest.slice(0, end);
};
const scriptOf = (id: Job): string =>
  /\n {8}run: \|\n([^]*)$/u.exec(jobOf(id))?.[1] ?? assert.fail(id);

/** gh の代わりを置いて段を流す。gh は、url に当たる answers を返し、無ければ失敗する */
function run(script: string, env: Record<string, string>, answers: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ci-reuse-"));
  try {
    const cases = Object.entries(answers).map(([url, body], i) => {
      writeFileSync(join(dir, `${i}.json`), body);
      return `*" repos/${REPOSITORY}/actions/${url}"*) cat "${dir}/${i}.json" ;;`;
    });
    const gh = `#!/bin/bash\ncase " $*" in\n${cases.join("\n")}\n*) exit 1 ;;\nesac\n`;
    writeFileSync(join(dir, "gh"), gh, { mode: 0o755 });
    for (const file of ["output", "summary"]) writeFileSync(join(dir, file), "");
    const { status, stdout } = spawnSync("/bin/bash", ["-e", "-c", script], {
      env: {
        PATH: `${dir}:${process.env.PATH}`,
        GITHUB_REPOSITORY: REPOSITORY,
        GITHUB_SERVER_URL: "https://github.com",
        GITHUB_OUTPUT: join(dir, "output"),
        GITHUB_STEP_SUMMARY: join(dir, "summary"),
        ...env,
      },
      encoding: "utf8",
    });
    const read = (file: string) => readFileSync(join(dir, file), "utf8");
    return { status, stdout, output: read("output"), summary: read("summary") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("CI の reuse は、同じ中身で check に通った列の試しだけを選ぶ", () => {
  const trial = (id: number, over: object = {}) => ({
    id,
    event: "pull_request",
    head_branch: "mergify/merge-queue/x",
    head_repository: { full_name: REPOSITORY },
    actor: { login: "mergify[bot]" },
    head_commit: { tree_id: TREE },
    // check は通っていても、実行全体はまだ終わっていないことがある
    conclusion: null,
    ...over,
  });
  const jobs = (conclusion: string | null) => ({
    jobs: [
      { name: "check-node", conclusion: "success" },
      { name: "check", conclusion },
    ],
  });
  const shards = /\n {8}shard: \[(.*)\]\n/u.exec(jobOf("check-worker"))?.[1].split(", ") ?? [];
  const names = ["coverage-node", ...shards.map((shard) => `coverage-worker-${shard}`)];
  const artifacts = (expired: string[] = [], kept = names) => ({
    artifacts: kept.map((name) => ({ name, expired: expired.includes(name) })),
  });
  const RUNS = "workflows/ci.yml/runs ";
  const answersOf = (runs: object[], over: Record<string, unknown> = {}) =>
    Object.fromEntries(
      Object.entries({
        [RUNS]: { workflow_runs: runs },
        "runs/7/jobs": jobs("success"),
        "runs/7/artifacts": artifacts(),
        ...over,
      }).map(([url, body]) => [url, typeof body === "string" ? body : JSON.stringify(body)]),
    );
  const find = (answers: Record<string, string>, tree = TREE) =>
    run(scriptOf("reuse"), { TREE: tree }, answers);

  it("条件がそろえば、その実行の ID を出す", () => {
    const { status, stdout, output } = find(answersOf([trial(7)]));
    assert.deepEqual({ status, stdout, output }, { status: 0, stdout: "", output: "run-id=7\n" });
  });

  it("使えない実行は飛ばし、次の実行を見る", () => {
    const runs = [trial(6), trial(7)];
    const over = { "runs/6/jobs": jobs("failure"), "runs/6/artifacts": artifacts() };
    assert.equal(find(answersOf(runs, over)).output, "run-id=7\n");
  });

  const { "runs/7/artifacts": _, ...withoutArtifacts } = answersOf([trial(7)]);
  const misses: Record<string, [answers: Record<string, string>, tree?: string]> = {
    実行が無い: [answersOf([])],
    "tree が違う": [answersOf([trial(7, { head_commit: { tree_id: "b".repeat(40) } })])],
    "push の tree が分からない": [answersOf([trial(7, { head_commit: { tree_id: "" } })]), ""],
    "actor が違う": [answersOf([trial(7, { actor: { login: "someone" } })])],
    ブランチの名前が違う: [answersOf([trial(7, { head_branch: "claude/issue-1" })])],
    "fork の実行": [answersOf([trial(7, { head_repository: { full_name: "x/r" } })])],
    "pull_request でない": [answersOf([trial(7, { event: "push" })])],
    "check が終わっていない": [answersOf([trial(7)], { "runs/7/jobs": jobs(null) })],
    "check が失敗": [answersOf([trial(7)], { "runs/7/jobs": jobs("failure") })],
    "check がまだ無い": [answersOf([trial(7)], { "runs/7/jobs": { jobs: [] } })],
    "artifact が期限切れ": [
      answersOf([trial(7)], { "runs/7/artifacts": artifacts(["coverage-worker-2"]) }),
    ],
    "実行の一覧の API が失敗": [{}],
    "artifact の API が失敗": [withoutArtifacts],
    実行の一覧を読めない: [answersOf([], { [RUNS]: "<html>" })],
    ジョブの一覧を読めない: [answersOf([trial(7)], { "runs/7/jobs": "{}" })],
  };
  it("カバレッジの artifact が 1 つでも足りなければ、使わない", () => {
    assert.ok(names.length > 1);
    for (const lost of names) {
      const kept = artifacts(
        [],
        names.filter((name) => name !== lost),
      );
      const { status, output } = find(answersOf([trial(7)], { "runs/7/artifacts": kept }));
      assert.deepEqual({ status, output }, { status: 0, output: "" }, lost);
    }
  });

  for (const [name, [answers, tree]] of Object.entries(misses)) {
    it(`${name}: 出力を空にし、警告を出して成功で終える`, () => {
      const { status, stdout, output } = find(answers, tree);
      assert.equal(status, 0);
      assert.equal(output, "");
      assert.match(stdout, /^::warning::/u);
    });
  }
});

describe("CI の check は、列の試しを使い回した push の飛ばしだけを通す", () => {
  type Outcome = { event: string; runId?: string; results: readonly string[] };
  const check = ({ event, runId = "", results }: Outcome) => {
    const needs = {
      ...Object.fromEntries(SPLIT.map((id, i) => [id, { result: results[i], outputs: {} }])),
      reuse: { result: "success", outputs: runId === "" ? {} : { "run-id": runId } },
    };
    const env = { NEEDS: JSON.stringify(needs), GITHUB_EVENT_NAME: event, TREE };
    return run(scriptOf("check"), env);
  };
  const skipped = SPLIT.map(() => "skipped");
  const success = SPLIT.map(() => "success");

  it("push で、ID があり、全部が skipped なら通り、比べた相手をまとめに書く", () => {
    const { status, summary } = check({ event: "push", runId: "7", results: skipped });
    assert.equal(status, 0);
    assert.ok(summary.includes(TREE), summary);
    assert.ok(summary.includes(`https://github.com/${REPOSITORY}/actions/runs/7\n`), summary);
  });

  it("ほかの skipped と、失敗・取り消しは落とす", () => {
    assert.equal(check({ event: "push", results: skipped }).status, 1);
    assert.equal(check({ event: "pull_request", results: skipped }).status, 1);
    assert.equal(check({ event: "pull_request", runId: "7", results: skipped }).status, 1);
    for (const result of ["success", "failure", "cancelled"]) {
      const results = [result, "skipped", "skipped"];
      assert.equal(check({ event: "push", runId: "7", results }).status, 1, result);
    }
  });

  it("全部流れて通ったときは、飛ばしたと書かない", () => {
    for (const event of ["push", "pull_request"]) {
      const { status, summary } = check({ event, results: success });
      assert.deepEqual({ status, summary }, { status: 0, summary: "" });
    }
  });
});

describe("CI のジョブが流れる条件", () => {
  type Scene = { event: string; head?: string; runId?: string; result?: string };
  const conditionOf = (id: Job): string => {
    const job = jobOf(id);
    const block = /\n {4}if: >-\n((?: {6}.*\n)+)/u.exec(job)?.[1];
    return block ?? /\n {4}if: (.*)\n/u.exec(job)?.[1] ?? assert.fail(id);
  };
  const valuesOf = ({ event, head = "", runId = "", result = "success" }: Scene) =>
    new Map([
      ["github.event_name", event],
      ["github.head_ref", head],
      ["github.event.pull_request.user.login", ""],
      ["needs.reuse.outputs.run-id", runId],
      ["needs.dynamic-ci.outputs.sonar", ""],
      ...SPLIT.flatMap((id): [string, string][] => [
        [`needs.dynamic-ci.outputs.${id}`, ""],
        [`needs.${id}.result`, result],
      ]),
    ]);
  /** ジョブの if を、GitHub の式と同じに読む（実行は取り消されていないとする） */
  const runs = (id: Job, scene: Scene) => {
    const values = valuesOf(scene);
    const js = conditionOf(id).replaceAll(/(?:github|needs)\.[\w.-]+/gu, (path) =>
      JSON.stringify(values.get(path) ?? assert.fail(path)),
    );
    const startsWith = (text: string, prefix: string) => text.startsWith(prefix);
    return Boolean(runInNewContext(js, { startsWith, cancelled: () => false }));
  };
  const flowing = (scene: Scene) =>
    (["reuse", ...SPLIT, "check", "sonar"] as const).filter((id) => runs(id, scene));

  it("PR と列の試しでは、今までどおり検査を全部流す", () => {
    const pull = { event: "pull_request", head: "claude/issue-1" };
    const trial = { event: "pull_request", head: "mergify/merge-queue/x" };
    assert.deepEqual(flowing(pull), [...SPLIT, "check", "sonar"]);
    assert.deepEqual(flowing(trial), [...SPLIT, "check"]);
  });

  it("push では、列の試しが見つかったときだけ検査を飛ばし、sonar はどちらでも流す", () => {
    assert.deepEqual(flowing({ event: "push" }), ["reuse", ...SPLIT, "check", "sonar"]);
    const reused = { event: "push", runId: "7", result: "skipped" };
    assert.deepEqual(flowing(reused), ["reuse", "check", "sonar"]);
  });

  it("sonar は、使い回しでない skipped と、落ちた検査では流れない", () => {
    assert.equal(runs("sonar", { event: "push", result: "skipped" }), false);
    assert.equal(runs("sonar", { event: "pull_request", result: "skipped" }), false);
    assert.equal(runs("sonar", { event: "push", runId: "7", result: "failure" }), false);
  });

  it("sonar は、使い回すときだけ、その実行のカバレッジを読む", () => {
    const sonar = jobOf("sonar");
    assert.match(
      sonar,
      / run-id: \$\{\{ needs\.reuse\.outputs\.run-id \|\| github\.run_id \}\}\n/u,
    );
    assert.match(
      sonar,
      / github-token: \$\{\{ needs\.reuse\.outputs\.run-id != '' && github\.token \|\| '' \}\}\n/u,
    );
  });
});
