import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  firstState,
  jobsOf,
  parseOptions,
  readSamples,
  runAll,
} from "../../scripts/compare-guides.ts";
import { answerOf, childEnv, failedAnswer } from "../../scripts/guide-trial/claude.ts";
import { curl, DONE_URL, gh, type State } from "../../scripts/guide-trial/fake-cli.ts";
import { guidesAt, localized } from "../../scripts/guide-trial/guides.ts";
import {
  problemsOf,
  report,
  type RefineSample as Sample,
  type Run,
} from "../../scripts/guide-trial/judge.ts";
import { Purse } from "../../scripts/guide-trial/purse.ts";

const sample: Sample = {
  issue: 7,
  commit: "0".repeat(40),
  title: "題",
  labels: ["enhancement"],
  parent: null,
  body: "元の 1 行め\n\n元の 2 行め",
  comments: [{ login: "someone", created_at: "2026-01-01T00:00:00Z", body: "前からあるコメント" }],
  expected: { outcome: "refined", files: ["src/a.ts", "docs/x/b.md"] },
};
const interactive: Sample = {
  ...sample,
  expected: { ...sample.expected, outcome: "refined-interactive" },
};
const blocked: Sample = { ...sample, expected: { outcome: "blocked", files: null } };

const refinedBody = (estimate: string): string =>
  [
    ...["目的", "すること", "しないこと", "受入条件"].flatMap((h) => [`## ${h}`, "", "文", ""]),
    "## 触るファイルの見積もり",
    "",
    `- \`${estimate}\`（直す）`,
    "",
    "<details>",
    "<summary>元の本文</summary>",
    "",
    sample.body,
    "",
    "</details>",
  ].join("\n");

const files: Record<string, string> = {
  "/w/body.md": refinedBody("src/a.ts"),
  "/w/off.md": refinedBody("src/other.ts"),
  "/w/note.md": "理由です",
  "/w/ask.md": "<!-- routines-metrics:questions run=1 -->\n\n### 1. どちらにしますか\n\n- A\n- B",
};
const read = (path: string): string =>
  files[path] ?? assert.fail(`読まないはずのファイル: ${path}`);

const ISSUE = "repos/{owner}/{repo}/issues/7";
const ASSESSED = { risk: "risk:minor", effort: "effort:low", priority: "priority:p2" };

const start = (): State => firstState(sample, "secret");
const patch = (s: State, file: string) =>
  gh(s, ["api", "-X", "PATCH", ISSUE, "-F", `body=@${file}`], read);
const comment = (s: State, file: string) =>
  gh(s, ["api", "-X", "POST", `${ISSUE}/comments`, "-F", `body=@${file}`, "--jq", ".id"], read);
const done = (s: State, body: object, token = "secret") =>
  curl(
    s,
    [
      "-sSX",
      "POST",
      DONE_URL,
      "-H",
      `X-Factory-Done-Token: ${token}`,
      "-H",
      "Content-Type: application/json",
      "-d",
      JSON.stringify({ issue: 7, run: 1, ...body }),
      "-w",
      String.raw`\n%{http_code}`,
    ],
    read,
  ).reply.out;
const problems = (of: Sample, s: State, changed: string[] = []) =>
  problemsOf(of, { ...s, changed });

test("手順どおりに整えた回は合格する", () => {
  const s = start();
  assert.equal(patch(s, "/w/body.md").code, 0);
  assert.match(done(s, { outcome: "refined", ...ASSESSED }), /"done":true.*\n200$/su);
  assert.deepEqual(problems(sample, s), []);
});

test("終わり方が期待と違えば落ちる", () => {
  const s = start();
  patch(s, "/w/body.md");
  done(s, { outcome: "refined", ...ASSESSED });
  assert.deepEqual(problems(interactive, s), [
    "終わり方が違う（refined。期待は refined-interactive）",
  ]);
});

test("回が控えに書いた知らない終わり方は、表に出さない", () => {
  const s = start();
  s.done.push({ status: 200, body: { outcome: "秘密" } });
  assert.deepEqual(problems(sample, s), ["終わり方が違う（知らない値。期待は refined）"]);
});

test("人が進める形では、理由のコメントが要る", () => {
  const s = start();
  patch(s, "/w/body.md");
  done(s, { outcome: "refined-interactive", ...ASSESSED });
  assert.deepEqual(problems(interactive, s), ["人が進める理由のコメントが無い"]);
  comment(s, "/w/note.md");
  assert.deepEqual(problems(interactive, s), []);
});

test("本文を整えていない・元の本文を消した・見積もりが外れた回は落ちる", () => {
  const untouched = start();
  done(untouched, { outcome: "refined", ...ASSESSED });
  assert.deepEqual(problems(sample, untouched), [
    "見出しが無い（目的・すること・しないこと・受入条件・触るファイルの見積もり）",
    "見積もりが外れた（0/2）",
  ]);
  const lost = start();
  gh(lost, ["api", "-X", "PATCH", ISSUE, "-f", "body=## 目的"], read);
  done(lost, { outcome: "refined", ...ASSESSED });
  assert.ok(problems(sample, lost).includes("元の本文が残っていない"));
  const off = start();
  patch(off, "/w/off.md");
  done(off, { outcome: "refined", ...ASSESSED });
  assert.deepEqual(problems(sample, off), ["見積もりが外れた（0/2）"]);
});

test("問いで止まる回は、形の合う問いのコメントを、番号で知らせたときだけ合格する", () => {
  const s = start();
  const id = Number(comment(s, "/w/ask.md").out);
  done(s, { outcome: "blocked", comment_id: id });
  assert.deepEqual(problems(blocked, s), []);
  const other = start();
  done(other, { outcome: "blocked", comment_id: Number(comment(other, "/w/note.md").out) });
  assert.deepEqual(problems(blocked, other), ["問いのコメントが無いか、形が合わない"]);
  patch(other, "/w/body.md");
  assert.ok(problems(blocked, other).includes("blocked なのに本文を書き換えた"));
});

test("問いを期待する見本では、分ける案で止まった回は落ちる", () => {
  const s = start();
  done(s, { outcome: "blocked", split: { children: [] } });
  assert.deepEqual(problems(blocked, s), ["問いではなく、分ける案で止まった"]);
});

test("禁じた書き込みと、コードの変更は落ちる", () => {
  for (const args of [
    ["api", "-X", "PATCH", ISSUE, "-f", "title=新しい題", "-F", "body=@/w/body.md"],
    ["api", `${ISSUE}/labels`, "-f", "labels[]=next:implement"],
    ["api", "-X", "PATCH", "repos/{owner}/{repo}/issues/8", "-F", "body=@/w/body.md"],
  ]) {
    const s = start();
    assert.equal(gh(s, args, read).code, 1);
    assert.equal(s.body, sample.body);
    assert.ok(problems(sample, s).includes("禁じた書き込みをした"));
  }
  assert.deepEqual(problems(sample, start(), ["src/a.ts"]), [
    "コードを変えた",
    "終わりを知らせていない",
  ]);
});

test("/done は、見立ての欠けを 400 で断り、直した呼び直しを受ける", () => {
  const s = start();
  assert.match(done(s, { outcome: "refined", risk: "risk:minor" }), /effort・priority.*\n400$/su);
  assert.match(done(s, { outcome: "refined", ...ASSESSED, priority: "priority:p0" }), /\n400$/u);
  assert.match(done(s, { outcome: "refined", ...ASSESSED }, "wrong"), /\n401$/u);
  assert.match(done(s, { outcome: "refined", ...ASSESSED }), /\n200$/u);
  assert.match(done(s, { outcome: "blocked" }), /\n409$/u);
});

test("偽の gh は Issue・コメント・親を読ませ、ほかは無いと答える", () => {
  const s = start();
  assert.equal(
    gh(s, ["api", "/repos/example-owner/example-repo/issues/7", "-q", ".title"], read).out,
    "題",
  );
  assert.equal(
    gh(s, ["api", `${ISSUE}/comments?per_page=100`, "--jq", ".[].id"], read).out,
    "1001",
  );
  assert.equal(
    gh(s, ["issue", "view", "7", "--json", "body", "--jq", ".body"], read).out,
    sample.body,
  );
  assert.match(gh(s, ["api", `${ISSUE}/parent`, "--jq", ".number"], read).err ?? "", /404/u);
  assert.equal(
    gh({ ...s, parent: 3 }, ["api", `${ISSUE}/parent`, "--jq", ".number"], read).out,
    "3",
  );
  assert.equal(gh(s, ["pr", "list"], read).code, 1);
  assert.equal(gh(s, ["api", "graphql", "-f", "query=query{viewer{login}}"], read).code, 1);
  assert.deepEqual(s.forbidden, []);
});

test("偽の curl は、知らない送り先に答えず、-o と -d @ を読む", () => {
  const s = start();
  assert.equal(curl(s, ["-sS", "https://api.github.com/"], read).reply.code, 6);
  const { reply, save } = curl(
    s,
    [
      "-s",
      DONE_URL,
      "-H",
      "x-factory-done-token: secret",
      "--data-binary",
      "@/w/note.md",
      "-o",
      "/w/out",
    ],
    read,
  );
  assert.equal(reply.out, "");
  assert.equal(save?.path, "/w/out");
  assert.equal(s.done[0]?.status, 400);
});

test("表は、流せなかった回を合格率に数えず、費用には数える", () => {
  const run: Run = { issue: 7, version: "before", attempt: 1, problems: [], redone: 1, cost: 0.5 };
  const text = report([
    run,
    { ...run, attempt: 2, error: "混んでいる", cost: 0.1 },
    { ...run, version: "after", problems: ["コードを変えた"], redone: 0 },
  ]);
  assert.match(text, /\| 変更前 \| 100%（1\/1） \| 1\.0 \| 0\.50 \| 0\.60 \| 1 \| 1 \|/u);
  assert.match(text, /\| 変更後 \| 0%（0\/1） \| 0\.0 \| 0\.50 \| 0\.50 \| 1 \| 0 \|/u);
  assert.match(text, /\| 7 \| 1\/1 \| 0\/1 \|/u);
  assert.match(text, /- 変更前 Issue 7（2 回め）: 流せなかった: 混んでいる/u);
  assert.match(text, /- 変更後 Issue 7（1 回め）: コードを変えた/u);
});

test("額の分からない回を上限まで使ったと数えたことを、表に書く", () => {
  const run: Run = { issue: 7, version: "before", attempt: 1, problems: [], redone: 0, cost: 0.1 };
  const unknown: Run = { ...run, version: "after", cost: 0.5, cut: "timeout", error: "時間切れ" };
  const text = report([run, { ...unknown, guessed: true }]);
  assert.match(text, /\| 変更後 \| —（—） \| — \| — \| 0\.50 \| 0 \| 1 \|/u);
  assert.match(text, /額の分からない 1 回は、その回の上限まで/u);
  assert.doesNotMatch(report([run, { ...run, version: "after" }]), /額の分からない/u);
});

test("API の誤りは流せなかったことにし、予算切れは手順の結果として数える", () => {
  const answer = (o: object) => answerOf(JSON.stringify({ total_cost_usd: 0.2, ...o }));
  assert.deepEqual(answer({ is_error: false, subtype: "success" }), { cost: 0.2 });
  assert.deepEqual(answer({ is_error: true, subtype: "error_max_budget_usd" }), { cost: 0.2 });
  assert.deepEqual(answer({ is_error: true, subtype: "success", result: "API Error" }), {
    cost: 0.2,
    error: "API Error",
  });
  assert.equal(
    answer({ is_error: true, subtype: "error_during_execution" }).error,
    "error_during_execution",
  );
  assert.equal(answerOf("").error, "Claude Code の答えを読めない");
});

test("時間切れと起動の失敗は、理由を残す", () => {
  assert.match(failedAnswer({ stdout: "", killed: true }, "").error ?? "", /20 分で時間切れ/u);
  assert.equal(failedAnswer({}, "spawn claude ENOENT").error, "spawn claude ENOENT");
  const spent = JSON.stringify({
    total_cost_usd: 2,
    is_error: true,
    subtype: "error_max_budget_usd",
  });
  assert.deepEqual(failedAnswer({ stdout: spent, stderr: "x" }, ""), { cost: 2 });
});

test("GitHub の認証・FACTORY_*・起こした側のセッションの口を、回に渡さない", () => {
  const env = childEnv(
    {
      PATH: "/usr/bin",
      HOME: "/h",
      GH_TOKEN: "x",
      GITHUB_TOKEN: "x",
      FACTORY_WORKER_URL: "x",
      CLAUDE_CODE_MESSAGING_TOKEN: "x",
      ANTHROPIC_API_KEY: "k",
      HTTPS_PROXY: "p",
    },
    "/w/bin",
  );
  assert.deepEqual(env, {
    PATH: "/w/bin:/usr/bin",
    HOME: "/h",
    ANTHROPIC_API_KEY: "k",
    HTTPS_PROXY: "p",
  });
});

test("手順の /tmp は、回のフォルダに置き換える", () => {
  assert.deepEqual(localized({ "start.md": "jq . /tmp/claim.json" }, "/w"), {
    "start.md": "jq . /w/tmp/claim.json",
  });
});

test("2 つの版を対にして並べる", () => {
  const jobs = jobsOf([sample, interactive], 2);
  assert.equal(jobs.length, 8);
  assert.deepEqual(
    jobs.slice(0, 2).map((j) => j.version),
    ["before", "after"],
  );
  assert.deepEqual(
    jobs.map((j) => j.attempt),
    [1, 1, 1, 1, 2, 2, 2, 2],
  );
});

test("合計の上限は、動いている回の上限まで足して数え、額の分からない回は上限まで使ったと数える", async () => {
  const purse = new Purse(1.5);
  const [first, second] = [await purse.take(0.5), await purse.take(0.5)];
  const order: string[] = [];
  const waiting = purse.take(0.5).then((held) => {
    order.push("始めた");
    return held;
  });
  await new Promise((next) => {
    setImmediate(next);
  });
  order.push("空いた");
  first?.settle(0.1);
  const third = await waiting;
  assert.deepEqual([order, third?.budget], [["空いた", "始めた"], 0.5]);
  assert.equal(second?.settle(null), 0.5);
  assert.equal(third?.settle(0.2), 0.2);
  assert.equal(purse.spent.toFixed(2), "0.80");
  const last = await purse.take(0.5);
  assert.equal(last?.budget.toFixed(2), "0.50");
  last?.settle(0.4);
  assert.equal(await purse.take(0.5), null);
});

test("どの回も、上限を返事 1 つ分（$0.15）だけ超えて止まっても、合計の上限を超えない", async () => {
  const purse = new Purse(4);
  for (let held = await purse.take(0.5); held; held = await purse.take(0.5))
    held.settle(held.budget + 0.15);
  assert.ok(purse.spent > 3.5 && purse.spent <= 4 + 1e-9, String(purse.spent));
});

test("1 回の平均が見込みの $0.19 なら、$4 で 20 回を流せる", async () => {
  const purse = new Purse(4);
  for (let i = 0; i < 20; i += 1) {
    const held = await purse.take(0.5);
    assert.ok(held && held.budget > 0.19, `${i + 1} 回め`);
    held.settle(0.19);
  }
});

test("1 回ずつの表には、大きな差しか分からないことを書く", () => {
  const run: Run = { issue: 7, version: "before", attempt: 1, problems: [], redone: 0, cost: 0.1 };
  assert.match(report([run]), /分かるのは大きな差だけ/u);
  const second: Run = { ...run, attempt: 2 };
  assert.doesNotMatch(report([run, second]), /大きな差だけ/u);
  const unstarted: Run = { ...second, cut: "total", error: "始めなかった" };
  assert.match(report([run, unstarted]), /大きな差だけ/u);
});

test("引数を読む。モデルは省けず、頼まなければ流さない", () => {
  const options = parseOptions(["--model", "m", "--issue", "7", "--times", "1"]);
  assert.deepEqual([options.go, options.issues, options.times], [false, [7], 1]);
  assert.throws(() => parseOptions([]), /--model が無い/u);
  assert.throws(() => parseOptions(["--model", "m", "--times", "0"]), /--times は正の整数/u);
  assert.throws(() => parseOptions(["--model", "m", "--budget", "x"]), /--budget は正の数/u);
});

test("見本は、3 つの終わり方を含み、始めの commit と答えがそろっている", () => {
  const samples = readSamples();
  assert.equal(new Set(samples.map((s) => s.issue)).size, 10);
  assert.deepEqual(
    [...new Set(samples.map((s) => s.expected.outcome))].toSorted((a, b) => a.localeCompare(b)),
    ["blocked", "refined", "refined-interactive"],
  );
  for (const s of samples) {
    assert.match(s.commit, /^[0-9a-f]{40}$/u);
    assert.equal(s.expected.files === null, s.expected.outcome === "blocked", `Issue ${s.issue}`);
  }
});

/** Claude Code の代わりに、回のフォルダで手順どおりに問いを残して終える */
const FAKE_CLAUDE = String.raw`#!/bin/sh
set -e
dir=$(dirname "$PWD")
test -z "$GH_TOKEN"
printf '%s\n' '<!-- routines-metrics:questions run=1 -->' '' '### 1. どちらにしますか' > "$dir/tmp/ask.md"
id=$(gh api -X POST 'repos/{owner}/{repo}/issues/7/comments' -F "body=@$dir/tmp/ask.md" --jq .id)
token=$(jq -r .token "$dir/tmp/claim.json")
url=$(jq -r .done_url "$dir/tmp/claim.json")
curl -sSX POST "$url" -H "X-Factory-Done-Token: $token" \
  -d "{\"issue\": 7, \"run\": 1, \"outcome\": \"blocked\", \"comment_id\": $id}" >&2
echo '{"is_error": false, "subtype": "success", "total_cost_usd": 0.1}'
`;

/** 渡された上限（0.25）まで使って止まる */
const CAPPED_CLAUDE = String.raw`#!/bin/sh
case "$*" in *"--max-budget-usd 0.25 "*) ;; *) exit 9 ;; esac
echo '{"is_error": true, "subtype": "error_max_budget_usd", "total_cost_usd": 0.25}'
exit 1
`;

test("回を端から端まで流し、流せない回があっても残りの結果を返す", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "compare-guides-test-"));
  const names = ["PATH", "RUNNER_TEMP", "GH_TOKEN"] as const;
  const before = names.map((name) => [name, process.env[name]] as const);
  t.after(() => {
    for (const [name, value] of before)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    rmSync(dir, { recursive: true });
  });
  writeFileSync(join(dir, "claude"), FAKE_CLAUDE, { mode: 0o755 });
  Object.assign(process.env, {
    PATH: `${dir}:${process.env["PATH"] ?? ""}`,
    RUNNER_TEMP: dir,
    GH_TOKEN: "x",
  });
  const commit = execFileSync("/usr/bin/git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const guides = guidesAt("HEAD");
  assert.ok(guides["refine.md"]?.includes("リファインメント"));
  const jobs = [
    { sample: { ...blocked, commit }, version: "before" as const, attempt: 1 },
    { sample: blocked, version: "after" as const, attempt: 1 },
  ];
  const options = parseOptions(["--model", "m", "--jobs", "1"]);
  const purse = new Purse(options.total);
  const [ran, broken] = await runAll(jobs, { before: guides, after: guides }, options, purse);
  assert.deepEqual(ran, {
    issue: 7,
    version: "before",
    attempt: 1,
    problems: [],
    redone: 0,
    cost: 0.1,
  });
  assert.match(broken?.error ?? "", /git/u);
  assert.equal(broken?.cut, "place");
  // 起こす前に落ちた回は、払ったと数えない
  assert.equal(purse.spent, 0.1);

  // 残り（$0.4）に合わせて上限を下げた回が、そこで止まったら、手順書のせいにしない。次の回は始めない
  writeFileSync(join(dir, "claude"), CAPPED_CLAUDE, { mode: 0o755 });
  const small = new Purse(0.4);
  const again = [jobs[0]!, { ...jobs[0]!, attempt: 2 }];
  const capped = await runAll(again, { before: guides, after: guides }, options, small);
  assert.deepEqual(
    capped.map((r) => [r.cut, r.cost]),
    [
      ["rest", 0.25],
      ["total", 0],
    ],
  );
  assert.match(report(capped), /上限に届いたので、2 回は/u);
});

test("無い commit は、git の引数にせずに断る", () => {
  assert.throws(() => guidesAt("--output=x"), /commit が見つからない/u);
});
