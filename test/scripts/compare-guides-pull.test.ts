import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, globSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";

import { comparePull, type Ports } from "../../scripts/compare-guides-pull.ts";
import { setEnv, tempFolder } from "./support/sample-repo.ts";

const HEAD = execFileSync("/usr/bin/git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const [OLD, NEW, OTHER] = ["a".repeat(40), "b".repeat(40), "c".repeat(40)] as const;
const HIDDEN = "hidden-value";

const mark = (after: string, spent: string, result: string): string =>
  `<!-- routines-metrics:compare-guides before=${OLD} after=${after} spent=${spent} result=${result} -->`;
const said = (body: string, login = "owner", type = "User") => ({ body, user: { login, type } });

type World = { comments?: ReturnType<typeof said>[]; now?: string; fork?: boolean };

/** 偽の GitHub。wrote: 書いたコメントの道と本文 */
function github({ comments = [], now = NEW, fork = false }: World = {}) {
  const wrote: { to: string; body: string }[] = [];
  // 手元にある commit は HEAD だけなので、変更前も変更後も HEAD にし、手順書の hash だけを聞かれた順に替える
  const blobs = [OLD, now];
  const head = { sha: HEAD, repo: { full_name: fork ? "x/r" : "o/r" } };
  const pull = { head, base: { ref: "a/b", repo: { full_name: "o/r" } } };
  const page = (path: string) => {
    const at = Number(/&page=(\d+)$/u.exec(path)?.[1] ?? assert.fail(`知らない道: ${path}`)) - 1;
    return JSON.stringify(comments.slice(at * 100, (at + 1) * 100));
  };
  const routes: [string, () => string][] = [
    ["/pulls/5", () => JSON.stringify(pull)],
    [`/compare/a%2Fb...${HEAD}`, () => HEAD],
    [`/contents/docs/jobs/refine.md?ref=${HEAD}`, () => String(blobs.shift())],
    ["/owner/permission", () => "admin"],
    ["/permission", () => "read"],
  ];
  const gh: Ports["gh"] = (args, input) => {
    const [path = "", method, to] = args;
    if (path === "-X") {
      const { body } = JSON.parse(input ?? "") as { body: string };
      wrote.push({ to: `${method} ${to}`, body });
      return "99\n";
    }
    const route = routes.find(([end]) => path.endsWith(end));
    return route ? `${route[1]()}\n` : page(path);
  };
  return { gh, wrote };
}

const sample: Ports["samples"][number] = {
  issue: 7,
  commit: HEAD,
  title: "題",
  labels: [],
  parent: null,
  body: "本文",
  comments: [],
  expected: { outcome: "blocked", files: null },
};

/** 偽の道具を置いて流す。answer: 見本の回の Claude Code の答え・first: 答える前にすること（sh）・without: 起こせない道具 */
function place(t: TestContext, { answer = {}, first = "", without = "" } = {}) {
  const dir = tempFolder(t);
  const calls = join(dir, "calls");
  writeFileSync(calls, "");
  const given = { is_error: false, subtype: "success", total_cost_usd: 0.1, ...answer };
  const claude = `[ "$1" = --version ] && exit 0
printf x >> '${calls}'
${first}
echo '${JSON.stringify({ ...given, result: HIDDEN })}'`;
  for (const [name, lines] of Object.entries({ bwrap: "exit 0", socat: "exit 0", claude }))
    writeFileSync(
      join(dir, name),
      `#!/bin/sh\n[ -z "$GH_TOKEN" ] || exit 9\n${name === without ? "exit 1" : lines}\n`,
      {
        mode: 0o755,
      },
    );
  setEnv(t, { PATH: `${dir}:${process.env["PATH"]}`, RUNNER_TEMP: dir, GH_TOKEN: HIDDEN });
  return {
    dir,
    calls: () => readFileSync(calls, "utf8").length,
    run: (gh: Ports["gh"], ports: Partial<Ports> = {}) =>
      comparePull(5, { gh, fetchCommit: () => {}, samples: [sample], ...ports }),
  };
}

test("新旧を 1 回ずつ流し、先に残りの額を取り置いたコメントを、表と使った額に替える", async (t) => {
  const { calls, run } = place(t);
  const { gh, wrote } = github();
  await run(gh);
  assert.equal(calls(), 2);
  const repo = "repos/{owner}/{repo}/issues";
  assert.deepEqual(
    wrote.map((w) => w.to),
    [`POST ${repo}/5/comments`, `PATCH ${repo}/comments/99`],
  );
  assert.ok(wrote[0]?.body.startsWith(mark(NEW, "4.00", "no")));
  const table = wrote[1]?.body ?? "";
  assert.ok(table.startsWith(mark(NEW, "0.20", "yes")));
  assert.match(table, /分かるのは大きな差だけ/u);
  assert.match(table, /変更後 Issue 7（1 回め）: 終わりを知らせていない/u);
  assert.match(table, /使った額（.*）: \$0\.20（上限 \$4）/u);
});

test("fork・refine.md の変わらない PR・結果のある版の組では、流さず、書かない", async (t) => {
  const { calls, run } = place(t);
  const old = Array.from({ length: 100 }, () => said("話"));
  for (const world of [
    { fork: true },
    { now: OLD },
    { comments: [...old, said(mark(NEW, "3.00", "yes"))] },
    { comments: [said(mark(NEW, "3.00", "yes"), "app[bot]", "Bot")] },
  ]) {
    const { gh, wrote } = github(world);
    assert.match(await run(gh), /流しません/u);
    assert.deepEqual(wrote, []);
  }
  assert.equal(calls(), 0);
});

test("書き込みの権限が無い人の印と、本文の途中の印は読まない", async (t) => {
  const { calls, run } = place(t);
  const comments = [said(mark(NEW, "4.00", "yes"), "other"), said(`> ${mark(NEW, "4.00", "yes")}`)];
  await run(github({ comments }).gh);
  assert.equal(calls(), 2);
});

test("前の版の組と、途中で止まった回の額も足し、残りが足りなければ、始めずにそのことを残す", async (t) => {
  const { calls, run } = place(t);
  // 残り $0.53 は、1 回は始められても、もう片方の版の分が残らない
  for (const spent of ["3.80", "3.47"]) {
    const full = github({ comments: [said(mark(OTHER, spent, "yes"))] });
    await run(full.gh);
    assert.equal(calls(), 0);
    const body = full.wrote[0]?.body ?? "";
    assert.match(body, /残りが足りない/u);
    assert.ok(body.includes(`$${spent}（上限 $4）`));
  }

  // 残りがちょうど $0.55（4 - 3.45 は、小数の誤差で 0.55 より小さくなる）なら始める
  await run(github({ comments: [said(mark(OTHER, "3.45", "yes"))] }).gh);
  assert.equal(calls(), 2);

  const some = github({
    comments: [said(mark(OTHER, "3.00", "yes")), said(mark(NEW, "0.40", "no"))],
  });
  await run(some.gh);
  assert.equal(calls(), 4);
  assert.ok(some.wrote[0]?.body.startsWith(mark(NEW, "0.60", "no")));
  assert.match(some.wrote[1]?.body ?? "", /\$3\.60（上限 \$4）/u);
});

test("道具が無い・見本を取れないときは、モデルを呼ばずに、理由を決まった文で残す", async (t) => {
  t.mock.method(console, "error", () => {});
  for (const [without, name] of [
    ["bwrap", /bubblewrap を起こせない/u],
    ["socat", /socat を起こせない/u],
    ["claude", /Claude Code を起こせない/u],
  ] as const) {
    const { calls, run } = place(t, { without });
    const { gh, wrote } = github();
    await run(gh);
    assert.match(wrote[0]?.body ?? "", name);
    assert.ok(wrote[0]?.body.startsWith(mark(NEW, "0.00", "no")));
    assert.deepEqual([calls(), wrote.length], [0, 1]);
  }
  const { calls, run } = place(t);
  const { gh, wrote } = github();
  await run(gh, { fetchCommit: () => assert.fail(HIDDEN) });
  assert.match(wrote[0]?.body ?? "", /origin から取れない/u);
  assert.doesNotMatch(wrote[0]?.body ?? "", new RegExp(HIDDEN, "u"));
  assert.equal(calls(), 0);
});

test("額を取り置いた後、回を始める前に落ちたら、理由に書き替え、額を戻す", async (t) => {
  t.mock.method(console, "error", () => {});
  const { calls, run } = place(t);
  process.env["RUNNER_TEMP"] = import.meta.filename;
  const { gh, wrote } = github();
  await run(gh);
  assert.ok(wrote[1]?.body.startsWith(mark(NEW, "0.00", "no")));
  assert.match(wrote[1]?.body ?? "", /用意か控えで落ちた/u);
  assert.equal(calls(), 0);
});

test("Claude Code の返事は PR に出さず、1 回も流せなければ、結果があるとは数えない", async (t) => {
  const { run } = place(t, { answer: { is_error: true } });
  const { gh, wrote } = github();
  await run(gh);
  const body = wrote.at(-1)?.body ?? "";
  assert.ok(body.startsWith(mark(NEW, "0.20", "no")));
  assert.match(body, /流せなかった: Claude Code が誤りで終わった/u);
  assert.doesNotMatch(body, new RegExp(HIDDEN, "u"));
});

test("片方の版しか流せなければ、比べになっていないので、結果があるとは数えない", async (t) => {
  const first = `mkdir ../../one 2>/dev/null || { echo '{"is_error":true}'; exit 0; }`;
  const { calls, run } = place(t, { first });
  const { gh, wrote } = github();
  await run(gh);
  assert.equal(calls(), 2);
  const body = wrote.at(-1)?.body ?? "";
  assert.ok(body.startsWith(mark(NEW, "0.60", "no")));
  // 額の分からない回を足した表の費用が、使った額と合う
  const totals = [...body.matchAll(/^\| 変更[前後] \|(?:[^|]*\|){3} (\d+\.\d\d) \|/gmu)];
  assert.deepEqual(new Set(totals.map(([, cost]) => cost)), new Set(["0.10", "0.50"]));
  assert.match(body, /額の分からない 1 回は/u);
});

test("回を始めた後に控えで落ちたら、使った額が 0 に見えても、取り置いた額を戻さない", async (t) => {
  t.mock.method(console, "error", () => {});
  // 控えのファイルの場所をフォルダにして、書けなくする
  const { dir, run } = place(t, {
    answer: { total_cost_usd: 0 },
    first: "mkdir -p ../../runs.jsonl",
  });
  const { gh, wrote } = github();
  await run(gh);
  assert.ok(wrote.at(-1)?.body.startsWith(mark(NEW, "4.00", "no")));
  assert.match(wrote.at(-1)?.body ?? "", /用意か控えで落ちた/u);
  // もう 1 つの回が書き終える前に、フォルダを片付けない
  while (globSync("compare-guides-*/7-*/answer.json", { cwd: dir }).length < 2)
    await setTimeout(20);
});

test("PATH に置かれた別の gh と git は動かさない", (t) => {
  const dir = tempFolder(t);
  const called = join(dir, "called");
  for (const name of ["gh", "git"])
    writeFileSync(join(dir, name), `#!/bin/sh\ntouch '${called}'\n`, { mode: 0o755 });
  const script = join(import.meta.dirname, "../../scripts/compare-guides-pull.ts");
  // 認証が無いと、gh は git を動かす前に落ちる。つながらないプロキシを渡し、GitHub には届かせない
  const env = {
    PATH: `${dir}:/usr/bin:/bin`,
    HOME: dir,
    GH_CONFIG_DIR: dir,
    GH_TOKEN: HIDDEN,
    HTTPS_PROXY: "http://127.0.0.1:1",
  };
  const args = ["--experimental-strip-types", "--no-warnings", script, "--pull", "5"];
  const { status, stderr } = spawnSync(process.execPath, args, { env, encoding: "utf8" });
  assert.equal(existsSync(called), false);
  assert.equal(status, 0);
  assert.match(stderr, /gh/u);
});
