import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { callOf, openPull } from "../../scripts/open-pull.ts";

const input = {
  title: "fix(hooks): 直す",
  body: "本文",
  head: "someone/feature",
  remote: "https://github.com/o/r.git",
};
const env = { FACTORY_WORKER_URL: "https://worker.example/", CLAUDE_CODE_SESSION_ID: "s-1" };

describe("人と進めるセッションの PR を頼む（scripts/open-pull.ts）", () => {
  it("origin のリポジトリの口に、題・本文・ブランチ・セッションを送る", () => {
    for (const remote of [input.remote, "git@github.com:o/r.git", "http://proxy/git/o/r"]) {
      const call = callOf({ ...input, remote }, env);
      assert.ok(typeof call !== "string");
      assert.equal(call.url, "https://worker.example/r/o/r/pull");
      assert.deepEqual(JSON.parse(call.body), {
        title: input.title,
        body: input.body,
        head: input.head,
        session_id: "s-1",
      });
      assert.equal("x-factory-pull-key" in call.headers, false);
    }
  });

  it("環境の URL にリポジトリの頭まで入っていても、重ねて足さない", () => {
    const call = callOf(input, { ...env, FACTORY_WORKER_URL: "https://worker.example/r/x/y" });
    assert.ok(typeof call !== "string");
    assert.equal(call.url, "https://worker.example/r/o/r/pull");
  });

  it("手元の鍵があれば、専用のヘッダで送る", () => {
    const call = callOf(input, { ...env, FACTORY_PULL_KEY: "k" });
    assert.ok(typeof call !== "string");
    assert.equal(call.headers["x-factory-pull-key"], "k");
  });

  it("送り先かセッションの ID が無ければ、理由を返す", () => {
    for (const name of Object.keys(env)) {
      assert.match(String(callOf(input, { ...env, [name]: "" })), /bot の名前で作れません/u);
    }
  });
});

describe("流す", () => {
  let dir = "";
  let file = "";
  let elsewhere = "";
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "open-pull-"));
    file = join(dir, "body.md");
    writeFileSync(file, "本文");
    elsewhere = mkdtempSync(join(tmpdir(), "open-pull-outside-"));
  });
  after(() => {
    rmSync(dir, { recursive: true });
    rmSync(elsewhere, { recursive: true });
  });

  /** 偽の git と Worker。pushed: ブランチが origin にある・status: Worker の答え */
  const ports = ({ pushed = true, status = 200 } = {}) => {
    const asked: { url: string; body: unknown }[] = [];
    const answers: Record<string, string> = {
      "symbolic-ref": input.head,
      "ls-remote": pushed ? "abc\trefs/heads/someone/feature" : "",
      remote: input.remote,
    };
    return {
      asked,
      git: (command = "") => answers[command] ?? "",
      fetch: ((url: string, init: RequestInit) => {
        asked.push({ url, body: JSON.parse(String(init.body)) });
        return Promise.resolve(new Response("answer", { status }));
      }) as typeof fetch,
    };
  };
  const args = (body = file) => ["--title", input.title, "--body-file", body];

  it("本文のファイルと今のブランチを送り、答えを返す", async () => {
    const p = ports();
    const sent = await openPull([...args(), "--base", "someone/lower"], env, p);
    assert.deepEqual(sent, { ok: true, status: 200, answer: "answer" });
    assert.deepEqual(p.asked, [
      {
        url: "https://worker.example/r/o/r/pull",
        body: {
          title: input.title,
          body: "本文",
          head: input.head,
          base: "someone/lower",
          session_id: "s-1",
        },
      },
    ]);
  });

  it("作れなければ、理由の後に次にすることを出し、gh で作らせない", async () => {
    for (const [status, next] of [
      [400, /直して流し直します/u],
      [401, /頼んだ人に伝えます/u],
      [409, /頼んだ人に伝えます/u],
      [502, /2 回まで流し直します.*頼んだ人に伝えます/u],
    ] as const) {
      const { ok, answer } = await openPull(args(), env, ports({ status }));
      assert.equal(ok, false);
      assert.ok(answer.startsWith(`HTTP ${status}: answer\n`), answer);
      assert.match(answer, next);
    }
    let signal: unknown;
    const down = {
      ...ports(),
      fetch: ((_url: string, init: RequestInit) => {
        signal = init.signal;
        return Promise.reject(new TypeError("fetch failed"));
      }) as typeof fetch,
    };
    const unreachable = /Worker に届きません.*fetch failed.*\n.*流し直します.*頼んだ人に伝えます/u;
    await assert.rejects(openPull(args(), env, down), unreachable);
    assert.ok(signal instanceof AbortSignal, "答えの無い Worker を待ち続けない");
    const unset = /bot の名前で作れません.*\n.*gh や GitHub のコネクタでは作りません.*伝えます/u;
    await assert.rejects(openPull(args(), {}, ports()), unset);
  });

  it("push していない・一時のディレクトリの外の本文・足りない引数・値が無いときは、送らない", async () => {
    const p = ports();
    // リポジトリも Node も一時のディレクトリの中のことがあるので、一時のディレクトリを dir に絞り、その隣に置く
    const inDir = { ...env, RUNNER_TEMP: dir };
    const outside = join(elsewhere, "body.md");
    writeFileSync(outside, "本文");
    const unpushed = ports({ pushed: false });
    await assert.rejects(openPull(args(), env, unpushed), /push してから/u);
    await assert.rejects(openPull(args(outside), inDir, p), /ディレクトリ.*の外/u);
    await assert.rejects(openPull(["--title", "題"], env, p), /--body-file/u);
    await assert.rejects(openPull(args(), {}, p), /bot の名前で作れません/u);
    assert.deepEqual([...p.asked, ...unpushed.asked], []);
  });
});
