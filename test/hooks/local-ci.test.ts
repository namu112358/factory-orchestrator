import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { parse } from "yaml";

// @ts-expect-error: フックは依存を持たない .mjs（型の宣言は無い）
import * as declaration from "../../.claude/hooks/local-ci/scripts/declaration.mjs";

const { parseDeclaration, readDeclaration } = declaration;
const ROOT = join(import.meta.dirname, "..", "..");
const RUN = join(ROOT, ".claude", "hooks", "local-ci", "scripts", "run.mjs");

interface Check {
  id: string;
  command: string;
  after: string[];
  jobs: string[];
  tools: string[];
}
type Tools = Record<string, { command: string; version?: string }>;
interface Result {
  id: string;
  verdict: string;
  reasons: string[];
  exit: number | null;
  ms: number;
  tools: { name: string; version: string | null; expected: string | null; ok: boolean }[];
  jobs: string[];
  scope?: string;
  tests?: number;
}
interface Run {
  at: string;
  head: string;
  base: string | null;
  complete: boolean;
  checks: Result[];
}

const check = (given: Pick<Check, "id" | "command"> & Partial<Check>): Check => ({
  after: [],
  jobs: [`ci-${given.id}`],
  tools: [],
  ...given,
});

/** 作業ツリーの場所 */
interface Tree {
  dir: string;
}
/** 仮のリポジトリの場所と、宣言を足した commit */
interface Repository extends Tree {
  head: string;
}

function git({ dir }: Tree, ...args: string[]) {
  const identity = ["-c", "user.name=test", "-c", "user.email=test@example.com"];
  const options = ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"];
  const result = spawnSync("/usr/bin/git", [...identity, ...options, ...args], {
    cwd: dir,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

const commit = (tree: Tree) => {
  git(tree, "add", "-A");
  git(tree, "commit", "-q", "--allow-empty", "-m", "test");
  return git(tree, "rev-parse", "HEAD");
};

/** 土台の commit の上に、宣言を足した commit のある、仮のリポジトリ */
function repository(
  checks: Check[],
  { tools = {}, remote = true }: { tools?: Tools; remote?: boolean } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "local-ci-test-"));
  git({ dir }, "init", "-q");
  const base = commit({ dir });
  if (remote) git({ dir }, "update-ref", "refs/remotes/origin/main", base);
  writeFileSync(join(dir, "local-ci.json"), JSON.stringify({ tools, checks }));
  return { dir, base, head: commit({ dir }) };
}

function run({ dir }: Tree, ...ids: string[]) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [RUN, ...ids], {
    cwd: dir,
    encoding: "utf8",
  });
  return { status, stdout, stderr };
}

const recordFile = ({ dir, head }: Repository) => join(dir, ".git", "local-ci", `${head}.jsonl`);

const records = (repo: Repository): Run[] =>
  readFileSync(recordFile(repo), "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as Run);

function onlyRecord(repo: Repository): Run {
  const [first, ...rest] = records(repo);
  assert.ok(first);
  assert.equal(rest.length, 0);
  return first;
}

const verdicts = ({ checks }: Run) => checks.map(({ id, verdict }) => [id, verdict]);

/** 自分の印を置き、相手の印が現れるまで待つ（並んでいなければ、10 秒で落ちる） */
const meet = ({ mine, other }: { mine: string; other: string }) =>
  `touch .git/${mine}; i=0; while [ ! -e .git/${other} ]; do i=$((i+1)); [ $i -lt 200 ] || exit 1; sleep 0.05; done`;

describe("宣言した検査を流す", () => {
  it("並べて流し、commit と土台の SHA・合否・秒数・道具の版・CI のジョブの名前を残す", () => {
    const { dir, base, head } = repository(
      [
        check({
          id: "a",
          command: meet({ mine: "a", other: "b" }),
          tools: ["fake"],
          jobs: ["one", "two"],
        }),
        check({ id: "b", command: meet({ mine: "b", other: "a" }) }),
        check({ id: "base", command: `test "$LOCAL_CI_BASE" = "$(git rev-parse HEAD^)"` }),
      ],
      { tools: { fake: { command: "echo v26.15.1", version: "26" } } },
    );

    assert.equal(run({ dir }).status, 0);

    const saved = onlyRecord({ dir, head });
    assert.deepEqual([saved.head, saved.base, saved.complete], [head, base, true]);
    assert.ok(!Number.isNaN(Date.parse(saved.at)));
    assert.deepEqual(verdicts(saved), [
      ["a", "pass"],
      ["b", "pass"],
      ["base", "pass"],
    ]);
    const [first] = saved.checks;
    assert.ok(first && Number.isInteger(first.ms));
    assert.deepEqual(first.jobs, ["one", "two"]);
    assert.deepEqual(first.tools, [{ name: "fake", version: "26.15.1", expected: "26", ok: true }]);
  });

  it("検査が書いた範囲と件数を残し、画面にも出す。書かない検査と、形の違うものには何も足さない", () => {
    const write = (value: string) => `printf '%s' '${value}' > "$LOCAL_CI_SCOPE_FILE"`;
    const { dir, head } = repository([
      check({ id: "changed", command: write('{"scope":"changed","tests":3,"x":1}') }),
      check({ id: "all", command: `${write('{"scope":"all","tests":9}')}; exit 1` }),
      check({ id: "silent", command: 'test -n "$LOCAL_CI_SCOPE_FILE"' }),
      check({ id: "unknown", command: write('{"scope":"some","tests":3}') }),
      check({ id: "negative", command: write('{"scope":"all","tests":-1}') }),
      check({ id: "broken", command: write("{") }),
    ]);

    const { stdout } = run({ dir });

    const found = onlyRecord({ dir, head }).checks.map((result) => [
      result.id,
      ...("scope" in result || "tests" in result ? [result.scope, result.tests] : []),
    ]);
    assert.deepEqual(found, [
      ["changed", "changed", 3],
      ["all", "all", 9],
      ["silent"],
      ["unknown"],
      ["negative"],
      ["broken"],
    ]);
    assert.match(stdout, /pass {2}changed（.*変更した範囲の 3 件）/u);
    assert.match(stdout, /fail {2}all（.*全部の 9 件）/u);
  });

  it("先の検査が終わってから流し、先の検査が落ちても、後の検査とほかの検査を最後まで流す", () => {
    const { dir, head } = repository([
      check({ id: "first", command: "sleep 0.3; touch .git/first; echo 落ちた理由; exit 3" }),
      check({ id: "after", command: "test -e .git/first", after: ["first"] }),
      check({ id: "other", command: "true" }),
    ]);

    const { status, stdout } = run({ dir });

    assert.equal(status, 1);
    assert.match(stdout, /落ちた理由/u);
    const saved = onlyRecord({ dir, head });
    assert.deepEqual(verdicts(saved), [
      ["first", "fail"],
      ["after", "pass"],
      ["other", "pass"],
    ]);
    assert.equal(saved.checks[0]?.exit, 3);
    assert.doesNotMatch(readFileSync(recordFile({ dir, head }), "utf8"), /落ちた理由/u);
  });

  it("流し直すと、前の結果を消さずに 1 行を足す。一部だけの回は、全部流したと数えない", () => {
    const { dir, head } = repository([
      check({ id: "a", command: "true" }),
      check({ id: "b", command: "true", after: ["a"] }),
    ]);

    run({ dir });
    assert.equal(run({ dir }, "b").status, 0);

    const [all, part] = records({ dir, head });
    assert.ok(all && part);
    assert.equal(all.complete, true);
    assert.equal(part.complete, false);
    assert.deepEqual(verdicts(part), [["b", "pass"]]);
  });

  it("既定のブランチが main でなければ、origin/HEAD の指すブランチを土台にする", () => {
    const { dir, base, head } = repository([check({ id: "a", command: "true" })], {
      remote: false,
    });
    git({ dir }, "update-ref", "refs/remotes/origin/trunk", base);
    git({ dir }, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
    git({ dir }, "update-ref", "refs/remotes/origin/main", head);

    run({ dir });

    assert.equal(onlyRecord({ dir, head }).base, base);
  });

  it("worktree から流しても、共通のディレクトリに残す", () => {
    const { dir, head } = repository([check({ id: "a", command: "true" })]);
    const tree = { dir: join(mkdtempSync(join(tmpdir(), "local-ci-tree-")), "tree") };
    git({ dir }, "worktree", "add", "-q", "--detach", tree.dir);

    assert.equal(run(tree).status, 0);

    assert.equal(onlyRecord({ dir, head }).head, head);
  });

  it("宣言が無ければ、何も記録せずに、無いと分かる文を出す", () => {
    const { dir, head } = repository([check({ id: "a", command: "true" })]);
    git({ dir }, "rm", "-q", "local-ci.json");

    const { status, stdout } = run({ dir });

    assert.equal(status, 0);
    assert.match(stdout, /宣言（local-ci\.json）が無い/u);
    assert.equal(existsSync(recordFile({ dir, head })), false);
    assert.equal(existsSync(join(dir, ".git", "local-ci")), false);
  });

  it("宣言に無い検査を頼まれたら、何も記録せずに断る", () => {
    const { dir } = repository([check({ id: "a", command: "true" })]);

    const { status, stderr } = run({ dir }, "b");

    assert.equal(status, 2);
    assert.match(stderr, /b/u);
    assert.equal(existsSync(join(dir, ".git", "local-ci")), false);
  });
});

describe("検査のプロセス", () => {
  /** 動いているか。終わって、まだ回収されていないもの（Z）は、動いていないと数える */
  const alive = ({ pid }: { pid: string }) => {
    const { stdout } = spawnSync("/bin/ps", ["-o", "stat=", "-p", pid], { encoding: "utf8" });
    return stdout.trim() !== "" && !stdout.trim().startsWith("Z");
  };
  /** 10 秒まで待つ */
  const until = async (ready: () => boolean) => {
    for (let i = 0; i < 200 && !ready(); i += 1) await sleep(50);
    assert.ok(ready());
  };

  it("途中で止めると、検査が起動したものも止まり、記録は残らない", async () => {
    const { dir } = repository([
      check({ id: "a", command: "sleep 60 & echo $! > .git/pid; wait" }),
    ]);
    const file = join(dir, ".git", "pid");
    const child = spawn(process.execPath, [RUN], { cwd: dir, stdio: "ignore" });
    const ended = new Promise((done) => child.on("exit", done));
    const pidOf = () => (existsSync(file) ? readFileSync(file, "utf8").trim() : "");
    await until(() => pidOf() !== "");

    child.kill("SIGTERM");

    assert.equal(await ended, 143);
    await until(() => !alive({ pid: pidOf() }));
    assert.equal(existsSync(join(dir, ".git", "local-ci")), false);
  });

  it("検査が、出力を握ったままのものを残しても、終わる", () => {
    const { dir, head } = repository([
      check({ id: "a", command: "sleep 60 & echo $! > .git/pid" }),
    ]);

    assert.equal(run({ dir }).status, 0);

    const [result] = onlyRecord({ dir, head }).checks;
    assert.ok(result && result.ms < 30_000);
  });
});

describe("合格と数えない結果", () => {
  const reasonsOf = (saved: Run) => saved.checks.map(({ verdict, reasons }) => [verdict, reasons]);

  it("版の違う道具・動かない道具を使った検査だけを、void にする", () => {
    const { dir, head } = repository(
      [
        check({ id: "old", command: "true", tools: ["old"] }),
        check({ id: "near", command: "true", tools: ["near"] }),
        check({ id: "broken", command: "false", tools: ["broken"] }),
        check({ id: "fine", command: "true", tools: ["fine"] }),
      ],
      {
        tools: {
          old: { command: "echo v22.24.0", version: "26" },
          // 桁の途中までの一致を、同じ版と読まない
          near: { command: "echo 1.7.120", version: "1.7.12" },
          broken: { command: "echo 26; exit 1" },
          fine: { command: "echo 知らせ 99 >&2; echo 26", version: "26" },
        },
      },
    );

    const { status, stdout } = run({ dir });

    assert.equal(status, 1);
    assert.match(stdout, /old が 22\.24\.0（宣言は 26）/u);
    const saved = onlyRecord({ dir, head });
    assert.deepEqual(reasonsOf(saved), [
      ["void", ["tool"]],
      ["void", ["tool"]],
      ["void", ["tool"]],
      ["pass", []],
    ]);
    assert.deepEqual(
      saved.checks.map(({ exit }) => exit),
      [0, 0, 1, 0],
    );
  });

  it("流す前から、commit していない変更か新しいファイルがある", () => {
    const { dir, head } = repository([check({ id: "a", command: "true" })]);
    git({ dir }, "config", "status.showUntrackedFiles", "no");
    writeFileSync(join(dir, "new.txt"), "");

    assert.equal(run({ dir }).status, 1);

    assert.deepEqual(reasonsOf(onlyRecord({ dir, head })), [["void", ["dirty"]]]);
  });

  it("流す間に、作業ツリーが変わった", () => {
    const { dir, head } = repository([check({ id: "a", command: "touch new.txt" })]);

    run({ dir });

    assert.deepEqual(reasonsOf(onlyRecord({ dir, head })), [["void", ["dirty"]]]);
  });

  it("流す間に、HEAD が動いた。結果は、流し始めた commit に残す", () => {
    const move =
      "git -c user.name=t -c user.email=t@example.com -c core.hooksPath=/dev/null commit -q --no-gpg-sign --allow-empty -m next";
    const { dir, head } = repository([check({ id: "a", command: move })]);

    run({ dir });

    assert.deepEqual(reasonsOf(onlyRecord({ dir, head })), [["void", ["head-moved"]]]);
  });

  it("土台が分からない", () => {
    const { dir, head } = repository([check({ id: "a", command: "true" })], { remote: false });

    run({ dir });

    const saved = onlyRecord({ dir, head });
    assert.equal(saved.base, null);
    assert.deepEqual(reasonsOf(saved), [["void", ["no-base"]]]);
  });
});

describe("宣言の形", () => {
  const cases: [string, unknown, RegExp][] = [
    ["JSON でない", undefined, /JSON/u],
    ["検査が無い", { tools: {}, checks: [] }, /checks/u],
    [
      "id が重なる",
      {
        tools: {},
        checks: [check({ id: "a", command: "true" }), check({ id: "a", command: "true" })],
      },
      /2 つ/u,
    ],
    // 前にあるものだけを指させるので、輪にならない
    [
      "後の検査を待つ",
      {
        tools: {},
        checks: [
          check({ id: "a", command: "true", after: ["b"] }),
          check({ id: "b", command: "true" }),
        ],
      },
      /after の b/u,
    ],
    [
      "知らない道具",
      { tools: {}, checks: [check({ id: "a", command: "true", tools: ["x"] })] },
      /道具 x/u,
    ],
    [
      "版の形が違う",
      {
        tools: { x: { command: "true", version: "^26" } },
        checks: [check({ id: "a", command: "true" })],
      },
      /道具 x の version/u,
    ],
    [
      "版の桁が欠けた",
      {
        tools: { x: { command: "true", version: "26." } },
        checks: [check({ id: "a", command: "true" })],
      },
      /道具 x の version/u,
    ],
  ];
  for (const [name, value, message] of cases)
    it(`${name}ものを断る`, () => {
      assert.throws(() => parseDeclaration(JSON.stringify(value) ?? "{"), message);
    });
});

describe("このリポジトリの宣言", () => {
  interface Step {
    id?: string;
    run?: string;
  }
  interface Job {
    steps: Step[];
    strategy?: { matrix: { shard: number[] } };
  }
  const { tools, checks } = readDeclaration(ROOT) as { tools: Tools; checks: Check[] };
  const workflow = parse(readFileSync(join(ROOT, ".github", "workflows", "ci.yml"), "utf8"), {
    merge: true,
  }) as { jobs: Record<string, Job> };
  /** 検査をしない段（用意と、結果を送る段） */
  const NOT_CHECKS = new Set(["checkout", "install", "curl-retry", "mergify-node"]);
  const staticSteps = workflow.jobs["check-static"]?.steps ?? [];

  const isCheck = ({ id }: Step) => id !== undefined && !NOT_CHECKS.has(id);
  /** ジョブの、画面に出る名前。分けて並べるジョブは、いくつもある */
  const namesOf = ({ id, job }: { id: string; job: Job }) =>
    job.strategy?.matrix.shard.map((shard) => `${id}-${shard}`) ?? [id];
  const pairs = ({ jobs, id }: { jobs: string[]; id: string | undefined }) =>
    jobs.map((name) => `${name}: ${id}`);

  it("検査の id とジョブの名前が、ci.yml の check-* の検査の段と、過不足なく一致する", () => {
    const inCi = ["check-static", "check-node", "check-worker"].flatMap((name) => {
      const job = workflow.jobs[name];
      assert.ok(job);
      const jobs = namesOf({ id: name, job });
      return job.steps.filter(isCheck).flatMap(({ id }) => pairs({ jobs, id }));
    });
    const declared = checks.flatMap(pairs);

    assert.ok(declared.includes("check-static: gitleaks"));
    const [mine, theirs] = [declared, inCi].map((all) =>
      all.toSorted((a, b) => a.localeCompare(b)),
    );
    assert.deepEqual(mine, theirs);
  });

  for (const name of ["gitleaks", "actionlint"])
    it(`${name} の版が、道具・コマンド・ci.yml で同じ`, () => {
      const tool = tools[name];
      const own = checks.find(({ id }) => id === name);
      const step = staticSteps.find(({ id }) => id === name);
      assert.ok(tool?.version && own && step?.run);
      for (const text of [tool.command, own.command, step.run]) {
        const versions = [...text.matchAll(/@v(\d+\.\d+\.\d+)/gu)].map(([, version]) => version);
        assert.deepEqual([...new Set(versions)], [tool.version]);
      }
      assert.ok(own.tools.includes(name));
    });

  it("node の版が ci.yml と同じ", () => {
    const text = readFileSync(join(ROOT, ".github", "workflows", "ci.yml"), "utf8");
    assert.equal(
      /node-version: "(?<version>[\d.]+)"/u.exec(text)?.groups?.version,
      tools.node?.version,
    );
  });
});
