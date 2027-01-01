import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, realpathSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

// @ts-expect-error: フックは依存を持たない .mjs（型の宣言は無い）
import { findings, saveVerdict, verdictOf } from "../../.claude/hooks/findings.mjs";
// @ts-expect-error: フックは依存を持たない .mjs（型の宣言は無い）
import { refusal } from "../../.claude/hooks/prereview-push.mjs";
// @ts-expect-error: フックは依存を持たない .mjs（型の宣言は無い）
import { handle } from "../../.claude/hooks/prereview-record.mjs";

const SCRIPT = join(import.meta.dirname, "../../.claude/hooks/self-review.mjs");

const git = (dir: string, ...args: string[]) =>
  execFileSync("/usr/bin/git", args, { cwd: dir, encoding: "utf8" }).trim();

function commit(dir: string) {
  const who = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
  git(dir, ...who, "commit", "-q", "--allow-empty", "--no-gpg-sign", "-m", "x");
  return git(dir, "rev-parse", "HEAD");
}

function fakeRepo() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "self-review-test-")));
  git(dir, "init", "-q", "-b", "work");
  git(dir, "remote", "add", "origin", "https://github.com/o/r.git");
  return { dir, head: commit(dir) };
}

const BOTH = { first: true, again: true };
const answering =
  (body: unknown, status = 200): RequestListener =>
  (_request, response) => {
    response.statusCode = status;
    response.end(JSON.stringify(body));
  };

/** 偽の Worker。聞かれた道を残す */
const worker = { url: "", asked: [] as string[], answer: answering(BOTH) };
const server = createServer((request, response) => {
  worker.asked.push(request.url ?? "");
  worker.answer(request, response);
});
before(async () => {
  await once(server.listen(0, "127.0.0.1"), "listening");
  worker.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
  server.closeAllConnections();
  server.close();
});

type Place = { dir: string; body?: string; url?: string };
/** 書いた本人と同じに、コマンドとして流す */
async function run(args: string[], { dir, body = "", url = worker.url }: Place) {
  const env = { PATH: process.env["PATH"], FACTORY_WORKER_URL: url };
  const child = spawn(process.execPath, [SCRIPT, ...args], { cwd: dir, env });
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += String(chunk)));
  child.stdin.on("error", () => {}).end(body);
  const [status] = (await once(child, "close")) as [number];
  return { status, stderr };
}

/** 聞く先の答えを替えて、始まりを流す */
async function startWith(answer: RequestListener, place: Place) {
  worker.answer = answer;
  worker.asked = [];
  const result = await run(["start"], place);
  worker.answer = answering(BOTH);
  return result;
}

/** レビュー役の返事を、フックに届く形で渡す */
const review = ({ dir, head }: ReturnType<typeof fakeRepo>, verdict: "pass" | "stop") =>
  handle(
    {
      hook_event_name: "SubagentStop",
      agent_type: "factory-prereview",
      last_assistant_message: `${verdict === "pass" ? "合格" : "差し戻し"}\nprereview: verdict=${verdict} head=${head}`,
    },
    dir,
  );

const OK = { status: 0, stderr: "" };
const refused = (result: Awaited<ReturnType<typeof run>>, reason: RegExp) => {
  assert.equal(result.status, 1);
  assert.match(result.stderr, reason);
};

describe("自己レビューの記録（self-review）", () => {
  it("始まりの時刻を 1 行めに置き、レビュー役と違う名前で、見た commit に 1 件残す", async () => {
    const { dir, head } = fakeRepo();
    const began = Date.now();
    assert.deepEqual(await run(["start"], { dir }), OK);
    assert.deepEqual(await run(["stop"], { dir, body: "- a.ts:1 — テストが無い\n" }), OK);
    const [found, ...rest] = findings(dir, "work");
    assert.deepEqual(rest, []);
    assert.deepEqual(
      [found.kind, found.name, found.verdict, found.head],
      ["review", "self-review", "stop", head],
    );
    const [, startedAt = "", body] =
      /^self-review: start=(\S+Z)\n([^]*)$/u.exec(found.output) ?? [];
    assert.equal(new Date(startedAt).toISOString(), startedAt);
    assert.ok(began <= Date.parse(startedAt) && startedAt <= found.at);
    assert.equal(body, "- a.ts:1 — テストが無い");
  });

  it("合格でも、レビュー役の合格が無い commit の push は断られる", async () => {
    const { dir, head } = fakeRepo();
    await run(["start"], { dir });
    assert.deepEqual(await run(["pass"], { dir, body: "止める指摘は無い" }), OK);
    assert.equal(verdictOf(dir, head), null);
    const line = `refs/heads/work ${head} refs/heads/work ${"0".repeat(40)}\n`;
    assert.match(refusal(dir, line, false) ?? "", /合格が無い/u);
  });

  it("レビュー役の結果が先にある commit では、短い SHA で渡しても、始まりも結果も断る", async () => {
    const { dir, head } = fakeRepo();
    await run(["start"], { dir });
    saveVerdict(dir, head, "stop");
    for (const args of [["start"], ["pass"], ["stop", head.slice(0, 8)]])
      refused(await run(args, { dir, body: "x" }), /レビュー役の結果がもうある/u);
    assert.deepEqual(findings(dir, "work"), []);
  });

  it("始まりの無い結果・同じ commit への 2 回めの結果は断る。足した commit は、始めからやり直す", async () => {
    const { dir } = fakeRepo();
    refused(await run(["pass"], { dir, body: "x" }), /始まりが無い/u);
    await run(["start"], { dir });
    assert.deepEqual(await run(["pass"], { dir, body: "1 回め" }), OK);
    git(dir, "checkout", "-q", "-b", "other");
    refused(await run(["stop"], { dir, body: "2 回め" }), /自己レビューの結果がもうある/u);
    refused(await run(["start"], { dir }), /自己レビューの結果がもうある/u);
    commit(dir);
    refused(await run(["pass"], { dir, body: "x" }), /始まりが無い/u);
    assert.equal(findings(dir, "work").length, 1);
    assert.deepEqual(findings(dir, "other"), []);
  });

  it("始まりを 2 回流しても、初めの時刻のまま", async () => {
    const { dir } = fakeRepo();
    await run(["start"], { dir });
    const between = new Date().toISOString();
    assert.deepEqual(await run(["start"], { dir }), OK);
    await run(["pass"], { dir, body: "x" });
    const [, startedAt = ""] = /start=(\S+)/u.exec(findings(dir, "work")[0].output) ?? [];
    assert.ok(startedAt !== "" && startedAt <= between);
  });

  it("空の本文・知らない commit・知らない言葉は、残さずに断る", async () => {
    const { dir } = fakeRepo();
    await run(["start"], { dir });
    refused(await run(["pass"], { dir, body: " \n" }), /本文が空/u);
    refused(await run(["start", "none"], { dir }), /commit が見つからない/u);
    refused(await run(["ok"], { dir, body: "x" }), /使い方/u);
    assert.deepEqual(findings(dir, "work"), []);
  });

  it("commit を含むブランチが無ければ、残せないので断る", async () => {
    const { dir } = fakeRepo();
    git(dir, "checkout", "-q", "--detach");
    commit(dir);
    refused(await run(["start"], { dir }), /ブランチが無い/u);
  });
});

/** 始まりが残っていれば、結果を渡せる */
const leftNoStart = async ({ dir }: Place) =>
  refused(await run(["pass"], { dir, body: "x" }), /始まりが無い/u);

describe("自己レビューをするか（self-review の start）", () => {
  it("Worker が「しない」・404・500・形の違う答え・転送を返せば、始まりを残さず断る", async () => {
    const { dir } = fakeRepo();
    const redirect: RequestListener = (request, response) => {
      if (request.url === "/moved") return answering(BOTH)(request, response);
      return response.writeHead(302, { location: "/moved" }).end();
    };
    const answers: [RequestListener, RegExp][] = [
      [answering({ first: false, again: true }), /「しない」と答えた（first）/u],
      [answering(BOTH, 404), /404/u],
      [answering(BOTH, 500), /500/u],
      [answering({ first: "true" }), /「しない」/u],
      [answering(null), /「しない」/u],
      [(_request, response) => response.end("<html>"), /記録しなかった/u],
      [redirect, /記録しなかった/u],
    ];
    for (const [answer, reason] of answers) {
      refused(await startWith(answer, { dir }), reason);
      assert.deepEqual(worker.asked, ["/r/o/r/self-review"]);
      await leftNoStart({ dir });
    }
  });

  it("Worker が答えない・届かない・聞く先が無いときも、始まりを残さず断る", async () => {
    const { dir } = fakeRepo();
    refused(await startWith(() => {}, { dir }), /記録しなかった/u);
    refused(await run(["start"], { dir, url: "http://127.0.0.1:1" }), /記録しなかった/u);
    refused(await run(["start"], { dir, url: "" }), /FACTORY_WORKER_URL/u);
    await leftNoStart({ dir });
  });

  it("環境の値にリポジトリの頭が入っていても、作業中のリポジトリのことを聞く", async () => {
    const { dir } = fakeRepo();
    assert.deepEqual(await startWith(answering(BOTH), { dir, url: `${worker.url}/r/x/y/` }), OK);
    assert.deepEqual(worker.asked, ["/r/o/r/self-review"]);
  });

  it("記録が無ければ最初の 1 回、origin にブランチがあるか合格の後なら見せ直しとして聞く", async () => {
    const onlyAgain = answering({ first: false, again: true });
    const onlyFirst = answering({ first: true, again: false });
    assert.deepEqual(await startWith(onlyFirst, fakeRepo()), OK);

    const elsewhere = fakeRepo();
    git(elsewhere.dir, "update-ref", "refs/remotes/origin/work", elsewhere.head);
    refused(await startWith(onlyFirst, elsewhere), /（again）/u);
    assert.deepEqual(await startWith(onlyAgain, elsewhere), OK);

    const passed = fakeRepo();
    review(passed, "pass");
    commit(passed.dir);
    refused(await startWith(onlyFirst, passed), /（again）/u);
    assert.deepEqual(await startWith(onlyAgain, passed), OK);
  });

  it("差し戻しの後と、自己レビューだけが差し戻した後の見せ直しでは、Worker に聞かずに断る。その後に合格すれば、また聞く", async () => {
    for (const [verdict, reason] of [
      ["stop", /差し戻しの後/u],
      ["pass", /自己レビューだけが見つけた/u],
    ] as const) {
      const { dir, head } = fakeRepo();
      await run(["start"], { dir });
      if (verdict === "pass") await run(["stop"], { dir, body: "- a.ts:1 — 壊れる — 困る" });
      review({ dir, head }, verdict);
      const fixed = commit(dir);
      refused(await startWith(answering(BOTH), { dir }), reason);
      assert.deepEqual(worker.asked, []);
      await leftNoStart({ dir });
      review({ dir, head: fixed }, "pass");
      commit(dir);
      assert.deepEqual(await startWith(answering(BOTH), { dir }), OK);
    }
  });
});
