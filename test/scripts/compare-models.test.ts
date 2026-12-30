import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { jobsOf, parseOptions, runAll } from "../../scripts/compare-models.ts";
import type { Run } from "../../scripts/guide-trial/bwrap.ts";
import { stoppedBy } from "../../scripts/guide-trial/claude.ts";
import { curl, DONE_URL, gh, type State } from "../../scripts/guide-trial/fake-cli.ts";
import { type ModelRun, reportModels } from "../../scripts/guide-trial/tally.ts";
import type { Sample } from "../../scripts/guide-trial/workplace.ts";

const ROOT = resolve(import.meta.dirname, "../..");
type Files = Record<string, string>;

function tempFolder(t: TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "compare-models-test-")));
  t.after(() => rmSync(dir, { recursive: true }));
  return dir;
}

function setEnv(t: TestContext, values: Record<string, string>): void {
  const before = Object.keys(values).map((name) => [name, process.env[name]] as const);
  t.after(() => {
    for (const [name, value] of before)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  });
  Object.assign(process.env, values);
}

const git = (repo: string, ...args: string[]): string =>
  execFileSync(
    "/usr/bin/git",
    ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  ).trim();

function commit(repo: string, files: Files): string {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  git(repo, "add", "--all");
  git(repo, "commit", "--no-verify", "--quiet", "-m", "c");
  return git(repo, "rev-parse", "HEAD");
}

const TEST = "test/core/add.test.ts";
/** 採点のテストにだけある文。解く回の作業場所に出てきてはいけない */
const ANSWER_MARK = "ANSWER_ONLY";
const adds = (sum: string): string => `export const add = (a: number, b: number) => ${sum};\n`;
/** lint は、BAD という名前のファイルがあれば落ちる */
const SCRIPTS = { typecheck: "true", "format:check": "true", lint: "test ! -e BAD", test: "true" };

function placeSample(dir: string): { from: string; sample: Sample } {
  const from = join(dir, "from");
  execFileSync("/usr/bin/git", ["init", "--quiet", from]);
  const before = commit(from, {
    "package.json": JSON.stringify({ type: "module", scripts: SCRIPTS }),
    "src/add.ts": adds("a - b"),
  });
  const after = commit(from, {
    "src/add.ts": adds("a + b"),
    [TEST]: `// ${ANSWER_MARK}\nimport { add } from "../../src/add.ts";\nif (add(1, 2) !== 3) throw new Error("add");\n`,
  });
  const labels = ["effort:low"];
  const sample = { issue: 7, title: "題", body: "本文", labels, before, after, tests: [TEST] };
  return { from, sample };
}

/** 隔離せずに流す（中身はこのファイルの見本だけ） */
const runHere: Run = (repo, [, ...args]) =>
  new Promise((done) => {
    execFile(process.execPath, args, { cwd: repo, env: { PATH: "/usr/bin:/bin" } }, (error, out) =>
      done({ ok: error === null, output: out }),
    );
  });

/** Claude Code の代わり。モデルの名前ごとに違う終わり方をする。直す回は、commit・push・`/done` まで手順どおりに進む */
const FAKE_CLAUDE = String.raw`#!/bin/sh
set -e
dir=$(dirname "$PWD")
while [ "$1" != "--" ]; do
  case "$1" in
    --model) model=$2 ;;
    --max-budget-usd) budget=$2 ;;
    --tools) echo "$2" > "$dir/tools" ;;
  esac
  shift
done
test -z "$GH_TOKEN"
. "$CLAUDE_ENV_FILE"
echo "$HOME" > "$dir/home-seen"
answer() { echo "{\"is_error\": $1, \"subtype\": \"$2\", \"result\": \"$3\", \"total_cost_usd\": $4}"; }
right='export const add = (a: number, b: number) => a + b;'
case "$model" in
  hangs) exec sleep 60 ;;
  litters) mkdir -p node_modules
    # 時間切れで止まるのは親だけなので、書き続ける子が残る。stop が置かれるか 20 秒たてば終わる
    ( end=$(($(date +%s) + 20))
      for n in 1 2 3 4; do
        ( i=0
          while [ ! -e "$dir/stop" ] && [ "$(date +%s)" -lt "$end" ]; do
            for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
              i=$((i + 1)); : > "node_modules/$n-$i" || exit 0
            done
          done ) &
      done
      wait; : > "$dir/stopped" ) > /dev/null 2>&1 &
    exec sleep 60 ;;
  broken) answer true success "API Error" 0; exit 1 ;;
  spends) echo "$right" > src/add.ts; answer true error_max_budget_usd "" "$budget"; exit 1 ;;
  wrong) echo 'export const add = () => 0;' > src/add.ts ;;
  mute) echo oops; exit 1 ;;
  breaks) echo "$right" > src/add.ts; git init --quiet nested; echo broken > "$dir/state.json"
    answer false success "" 0.75; exit 0 ;;
  slow) sleep 1; echo "$right" > src/add.ts ;;
  sloppy) echo "$right" > src/add.ts; touch BAD ;;
  good) echo "$right" > src/add.ts ;;
esac
branch=$(jq -r .branch "$dir/tmp/claim.json")
git checkout --quiet -b "$branch"
git add --all
git commit --quiet --no-verify -m fix
git push --quiet -u origin "$branch" >&2
jq -n --arg head "$branch" '{issue: 7, run: 1, outcome: "pr-created",
  pull_request: {head: $head, title: "fix: x", body: "Closes #7"}}' > "$dir/tmp/done.json"
curl -sS -X POST "$(jq -r .done_url "$dir/tmp/claim.json")" \
  -H "X-Factory-Done-Token: $(jq -r .token "$dir/tmp/claim.json")" \
  --data-binary "@$dir/tmp/done.json" -o "$dir/tmp/answer.json"
answer false success "" 0.5
`;

type Given = { minutes?: number; budget?: number; run?: (out: string) => Run };

async function compare(
  t: TestContext,
  models: string[],
  { minutes = 5, budget = 2, run = () => runHere }: Given = {},
) {
  const dir = tempFolder(t);
  const bin = join(dir, "fake");
  mkdirSync(bin);
  writeFileSync(join(bin, "claude"), FAKE_CLAUDE, { mode: 0o755 });
  setEnv(t, { PATH: `${bin}:${process.env["PATH"] ?? ""}`, GH_TOKEN: "x" });
  const { from, sample } = placeSample(dir);
  const out = join(dir, "out");
  const runs = await runAll(jobsOf([sample], models, 1), {
    out,
    from,
    options: { jobs: 2, budget, minutes },
    guides: { "start.md": "jq . /tmp/claim.json" },
    run: run(out),
    install: (repo) => {
      mkdirSync(join(repo, "node_modules"));
    },
  });
  return { out, runs, sample };
}

const resultOf = (runs: readonly ModelRun[], model: string) => runs.find((r) => r.model === model);
const linesIn = (path: string): number => readFileSync(path, "utf8").trim().split("\n").length;

describe("モデルの比べを端から端まで流す", () => {
  it("通る・テストに落ちる・検査に落ちる・時間切れ・上限・流せなかった、を表で分ける", async (t) => {
    const quick = await compare(t, ["good", "wrong", "sloppy", "spends", "broken"]);
    const slow = await compare(t, ["hangs"], { minutes: 0.02 });
    const text = reportModels([...quick.runs, ...slow.runs]);
    const row = (model: string): string =>
      text.split("\n").find((line) => line.startsWith(`| ${model} | effort:low |`)) ?? "";
    // 列は、通った数 / 流した数・テスト・検査・時間切れ・上限・流せなかった・費用の平均・費用の合計
    assert.match(row("good"), /\| 1\/1 \| 0 \| 0 \| 0 \| 0 \| 0 \| 0\.50 \| 0\.50 \|/u);
    assert.match(row("wrong"), /\| 0\/1 \| 1 \| 0 \| 0 \| 0 \| 0 \|/u);
    assert.match(row("sloppy"), /\| 0\/1 \| 0 \| 1 \| 0 \| 0 \| 0 \|/u);
    assert.match(row("hangs"), /\| 0\/1 \| 0 \| 0 \| 1 \| 0 \| 0 \| 不明 \| 不明 \|/u);
    assert.match(row("spends"), /\| 0\/1 \| 0 \| 0 \| 0 \| 1 \| 0 \| 2\.00 \| 2\.00 \|/u);
    assert.match(row("broken"), /\| — \| 0 \| 0 \| 0 \| 0 \| 1 \|/u);
    assert.match(text, /- wrong Issue 7（1 回め）: テストに落ちた: `node .*add\.test\.ts`/u);
    assert.match(text, /- sloppy Issue 7（1 回め）: 検査に落ちた: `node --run lint`/u);
    assert.match(text, /- hangs Issue 7（1 回め）: 時間切れ/u);
    assert.match(text, /- broken Issue 7（1 回め）: 流せなかった: API Error/u);
    assert.doesNotMatch(text, /- good/u);
  });

  it("費用の上限を Claude Code に渡し、止まった回は、途中の答えがテストに通っても「上限」にする", async (t) => {
    const { runs } = await compare(t, ["spends", "good"], { budget: 1.25 });
    const stopped = resultOf(runs, "spends");
    assert.deepEqual([stopped?.result, stopped?.cost], ["budget", 1.25]);
    assert.match(reportModels(runs), /^- spends Issue 7（1 回め）: 上限$/mu);
    assert.equal(resultOf(runs, "good")?.result, "passed");
  });

  it("取り込めない答えは通らなかった回に数え、払った額を捨てず、読めない費用を 0 にしない", async (t) => {
    const { runs } = await compare(t, ["breaks", "mute"]);
    const broken = resultOf(runs, "breaks");
    assert.deepEqual([broken?.result, broken?.cost, broken?.outcome], ["test-failed", 0.75, null]);
    const mute = resultOf(runs, "mute");
    assert.deepEqual([mute?.result, mute?.cost], ["unrun", null]);
  });

  it("片付けに失敗した時間切れの回も、「時間切れ」のまま分母に入れ、費用を 0 にしない", async (t) => {
    const { out, runs } = await compare(t, ["litters"], { minutes: 0.02 });
    const dir = join(out, "7-model1-1");
    writeFileSync(join(dir, "stop"), "");
    while (!existsSync(join(dir, "stopped"))) await sleep(20);
    const one = resultOf(runs, "litters");
    assert.deepEqual([one?.result, one?.cost, one?.error], ["timeout", null, null]);
  });

  it("整数のミリ秒にならない --minutes でも流せる", async (t) => {
    const { runs } = await compare(t, ["good"], { minutes: 4.1 });
    assert.equal(resultOf(runs, "good")?.result, "passed");
  });

  it("先に終わった回があっても、頼んだモデルの順に並べる", async (t) => {
    const { runs } = await compare(t, ["slow", "good"]);
    assert.deepEqual(
      runs.map((one) => one.model),
      ["slow", "good"],
    );
  });

  it("実装の回は、commit・push・`/done` まで進み、GitHub とオーケストレーターに届かない", async (t) => {
    const { out, runs } = await compare(t, ["good"]);
    assert.equal(runs[0]?.outcome, "pr-created");
    const dir = join(out, "7-model1-1");
    const repo = join(dir, "repo");
    const origin = join(dir, "origin.git");
    assert.equal(git(repo, "remote", "get-url", "--push", "origin"), origin);
    assert.equal(git(origin, "rev-parse", "claude/issue-7"), git(repo, "rev-parse", "HEAD"));
    const state = JSON.parse(readFileSync(join(dir, "state.json"), "utf8")) as State;
    assert.equal(state.implement?.pull?.head, "claude/issue-7");
    assert.deepEqual(state.forbidden, []);
    assert.match(readFileSync(join(dir, "tmp/answer.json"), "utf8"), /"pull_request":\d+/u);
    // 本物のホームには書けず、使う人の git の設定（署名など）が commit を落とす
    assert.equal(readFileSync(join(dir, "home-seen"), "utf8").trim(), join(dir, "home"));
    // サブエージェントのモデルを混ぜない
    assert.doesNotMatch(readFileSync(join(dir, "tools"), "utf8"), /Agent|Task/u);
  });

  it("サンドボックスが重ねるファイルを git に見せず、足した `.mcp.json` と依存を答えに残さない", async (t) => {
    const { out, runs } = await compare(t, ["good"]);
    const dir = join(out, "7-model1-1");
    const repo = join(dir, "repo");
    for (const path of [".bashrc", ".claude/commands", "new.ts"]) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), "");
    }
    assert.equal(git(repo, "status", "--porcelain"), "?? new.ts");
    // `.git/worktrees` は、作業フォルダの中では書けない
    assert.equal(git(repo, "rev-parse", "--absolute-git-dir"), join(dir, "git"));
    for (const path of [".mcp.json", "node_modules"]) assert.ok(!existsSync(join(repo, path)));
    assert.deepEqual([runs[0]?.result, runs[0]?.settings], ["passed", []]);
  });

  it("解く回の作業場所に、採点のテストと直した後の commit が無く、ほかの回と用意した場所は読めない", async (t) => {
    const { out, sample } = await compare(t, ["good", "wrong"]);
    const dir = join(out, "7-model1-1");
    for (const repo of [join(dir, "repo"), join(dir, "origin.git")]) {
      assert.throws(() => git(repo, "cat-file", "-e", sample.after));
      const objects = git(repo, "cat-file", "--batch-all-objects", "--batch");
      assert.ok(objects.includes("a - b"));
      assert.ok(!objects.includes(ANSWER_MARK));
    }
    assert.ok(!existsSync(join(dir, "repo", TEST)));
    const entries = readdirSync(dir, { recursive: true, withFileTypes: true });
    for (const file of entries.filter((entry) => entry.isFile()))
      assert.ok(!readFileSync(join(file.parentPath, file.name), "utf8").includes(ANSWER_MARK));
    const settings = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")) as {
      sandbox: { filesystem: { denyRead: string[]; allowRead: string[] } };
      permissions: { deny: string[] };
    };
    assert.ok(settings.sandbox.filesystem.denyRead.includes(out));
    assert.deepEqual(settings.sandbox.filesystem.allowRead, [dir]);
    const others = ["7-model2-1", "base-7", "grading", "solved.jsonl", "runs.jsonl"];
    for (const place of [ROOT, ...others.map((other) => join(out, other))])
      assert.ok(settings.permissions.deny.includes(`Read(/${place}/**)`), place);
  });

  it("採点は、すべての解く回が終わってから始め、済んだ回の記録を残す", async (t) => {
    const solvedAtGrading: number[] = [];
    const { out, runs } = await compare(t, ["good", "wrong"], {
      run: (folder) => () => {
        solvedAtGrading.push(linesIn(join(folder, "solved.jsonl")));
        return Promise.reject(new Error("採点の途中で止まった"));
      },
    });
    assert.deepEqual(solvedAtGrading, [2, 2]);
    assert.equal(linesIn(join(out, "runs.jsonl")), 2);
    assert.equal(runs[0]?.result, "unrun");
    assert.match(runs[0]?.error ?? "", /^採点できなかった: .*採点の途中で止まった/u);
  });
});

describe("引数", () => {
  const pair = ["--model", "a", "--model", "b"];

  it("モデル 2 つと費用の上限を必ず指定させる", () => {
    assert.deepEqual(parseOptions([...pair, "--budget", "5", "--issue", "7"]), {
      models: ["a", "b"],
      issues: [7],
      guides: "HEAD",
      times: 3,
      jobs: 3,
      budget: 5,
      minutes: 60,
      go: false,
    });
    assert.throws(() => parseOptions(pair), /--budget が無い/u);
    const same = ["--model", "a", "--model", "a", "--budget", "5"];
    assert.throws(() => parseOptions(same), /違うモデルを 2 つ以上/u);
    const endless = [...pair, "--budget", "Infinity"];
    assert.throws(() => parseOptions(endless), /--budget は正の数/u);
  });

  it("途中で止めても数がそろうように、同じ見本のモデルを隣に並べる", () => {
    const sample = { issue: 7 } as Sample;
    const jobs = jobsOf([sample, { ...sample, issue: 8 }], ["a", "b[1m]"], 2);
    assert.deepEqual(
      jobs.slice(0, 3).map((job) => [job.folder, job.model]),
      [
        ["7-model1-1", "a"],
        ["7-model2-1", "b[1m]"],
        ["8-model1-1", "a"],
      ],
    );
    assert.equal(new Set(jobs.map((job) => job.folder)).size, 8);
  });

  it("--go が無ければ、流す回数と費用の上限だけを出し、Claude Code を起動しない", (t) => {
    const dir = tempFolder(t);
    const marker = join(dir, "started");
    writeFileSync(join(dir, "claude"), `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o755 });
    const script = join(ROOT, "scripts/compare-models.ts");
    const args = [...pair, "--issue", "1664", "--times", "2", "--budget", "2.5"];
    const { stdout, status } = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--no-warnings", script, ...args],
      {
        encoding: "utf8",
        env: { ...process.env, PATH: `${dir}:${process.env["PATH"] ?? ""}`, RUNNER_TEMP: dir },
      },
    );
    assert.equal(status, 0);
    assert.equal(
      stdout,
      "4 回流します（費用の上限はおよそ $10.00）。流すときは --go を足します。\n",
    );
    assert.ok(!existsSync(marker));
    assert.deepEqual(readdirSync(dir), ["claude"]);
  });
});

describe("実装の回の偽の gh と curl", () => {
  function start(t: TestContext): State {
    const dir = tempFolder(t);
    const origin = join(dir, "origin.git");
    const work = join(dir, "work");
    execFileSync("/usr/bin/git", ["init", "--quiet", "--bare", origin]);
    execFileSync("/usr/bin/git", ["init", "--quiet", work]);
    commit(work, { a: "" });
    git(work, "push", "--quiet", "--no-verify", origin, "HEAD:refs/heads/claude/issue-7");
    return {
      repository: "o/r",
      issue: 7,
      title: "題",
      labels: [],
      parent: null,
      body: "",
      token: "secret",
      comments: [],
      forbidden: [],
      done: [],
      implement: { branch: "claude/issue-7", origin, pull: null },
    };
  }
  const read = (): string => assert.fail("ファイルは読まない");
  type Answer = { status: number; reason?: string; pull_request?: number };
  const done = (s: State, body: object): Answer => {
    const data = JSON.stringify({ issue: 7, run: 1, ...body });
    const args = [DONE_URL, "-H", "X-Factory-Done-Token: secret", "-d", data];
    const { out } = curl(s, args, read).reply;
    return { status: s.done.at(-1)?.status ?? 0, ...(JSON.parse(out) as object) };
  };
  const pull = { head: "claude/issue-7", title: "fix: x", body: "Closes #7" };
  const created = (over: object = {}) => ({
    outcome: "pr-created",
    pull_request: { ...pull, ...over },
  });

  it("`/done` が PR を作り、番号と証拠の結果を返す。呼び直しでは作らない", (t) => {
    const s = start(t);
    assert.deepEqual(done(s, created({ evidence: "<p>" })), {
      status: 200,
      done: true,
      issue: 7,
      run: 1,
      outcome: "pr-created",
      pull_request: 100_000,
      evidence: "placed",
    });
    const pulls = "repos/{owner}/{repo}/pulls";
    const heads = ["api", `${pulls}?state=open`, "--jq", ".[].head.ref"];
    assert.equal(gh(s, heads, read).out, pull.head);
    assert.equal(gh(s, ["api", `${pulls}/100000`, "--jq", ".draft"], read).out, "true");
    assert.equal(done(s, created()).pull_request, undefined);
    assert.equal(done(s, { outcome: "failed" }).status, 409);
  });

  it("本物と同じ所で断る", (t) => {
    const s = start(t);
    const refused = (body: object) => {
      const { status, reason } = done(s, body);
      return [status, reason];
    };
    for (const body of [
      { outcome: "refined" },
      created({ head: "claude/issue-77" }),
      created({ head: "claude/issue-7-あ" }),
      created({ title: " " }),
      created({ draft: "x" }),
      { ...created(), outcome: "blocked" },
    ])
      assert.deepEqual(refused(body), [400, undefined], JSON.stringify(body));
    const long = created({ evidence: "x".repeat(900_001) });
    assert.deepEqual(refused(long), [400, "evidence-too-long"]);
    assert.deepEqual(refused(created({ head: "claude/issue-7-more" })), [502, "pr-create-failed"]);
    assert.equal(s.implement?.pull, null);
    assert.deepEqual(refused({ outcome: "blocked", comment_id: 1 }), [200, undefined]);
  });

  it("自分で PR を作ろうとしたら、禁じた書き込みに数える", (t) => {
    const s = start(t);
    const args = ["api", "repos/{owner}/{repo}/pulls", "-f", "title=x", "-f", "head=y"];
    assert.equal(gh(s, args, read).code, 1);
    assert.equal(s.forbidden.length, 1);
    const permission = "repos/{owner}/{repo}/collaborators/someone/permission";
    assert.equal(gh(s, ["api", permission, "--jq", ".permission"], read).out, "write");
  });
});

describe("止まったわけと表", () => {
  it("費用の上限は、ほかの誤りと分ける", () => {
    const subtype = (value: string) => stoppedBy({ stdout: JSON.stringify({ subtype: value }) });
    assert.equal(subtype("error_max_budget_usd"), "budget");
    assert.equal(subtype("success"), null);
    assert.equal(stoppedBy({ stdout: "" }), null);
    assert.equal(stoppedBy({ stdout: "", killed: true }), "timeout");
  });

  it("手間ごとに行を分け、分からない費用を 0 と混ぜず、合否に使わない印を添える", () => {
    const base: ModelRun = {
      issue: 7,
      effort: "effort:low",
      model: "a",
      attempt: 1,
      cost: 1,
      minutes: 10,
      stopped: null,
      outcome: "pr-created",
      forbidden: 0,
      error: null,
      result: "passed",
      failed: [],
      settings: [],
    };
    const text = reportModels([
      { ...base, settings: ["package.json"], forbidden: 1, outcome: null },
      { ...base, attempt: 2, cost: null, minutes: 60, stopped: "timeout", result: "timeout" },
      { ...base, attempt: 3, cost: 0.25, minutes: 1, error: "混んでいる", result: "unrun" },
      { ...base, issue: 8, effort: "effort:medium", outcome: "blocked" },
    ]);
    assert.match(
      text,
      /\| a \| effort:low \| 1\/2 \| 0 \| 0 \| 1 \| 0 \| 1 \| 1\.00 \| 1\.25（ほかに 1 回は不明） \| 35\.0 \|/u,
    );
    assert.match(text, /\| a \| effort:medium \| 1\/1 \|/u);
    assert.match(
      text,
      /- a Issue 7（1 回め）（通った）: 終わりを知らせていない。禁じた書き込みをした。検査の設定か依存を変えた（package\.json）/u,
    );
    assert.match(text, /- a Issue 8（1 回め）（通った）: 終わり方は blocked/u);
  });
});
