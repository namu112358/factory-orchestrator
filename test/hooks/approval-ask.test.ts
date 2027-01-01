import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

// @ts-expect-error: プラグインは依存を持たない .mjs（型の宣言は無い）
import * as approval from "../../.claude/hooks/factory-pull/scripts/approval-ask.mjs";

const { askRefusal, readAsk } = approval;
const SCRIPT = fileURLToPath(
  new URL("../../.claude/hooks/factory-pull/scripts/approval-ask.mjs", import.meta.url),
);
const HOOKS = new URL("../../.claude/hooks/factory-pull/hooks/hooks.json", import.meta.url);
const env = { FACTORY_WORKER_URL: "https://worker.example/" };
const URL_1 = "https://github.com/o/r/pull/1";
const message = (text: string) => ({
  tool_name: "mcp__chat__post_message",
  tool_input: { thread_id: "t-1", text },
});
const card = (tool_input: object) => ({ tool_name: "mcp__chat__request_decision", tool_input });
const SECTIONS = ["何が変わるか: 通知が届く", "決めること: 送るか", "おすすめ: 送る。早く気付ける"];

describe("承認の頼みの見分け", () => {
  it("はっきりした頼みと、承認待ちだと言い切る文を見つける", () => {
    for (const body of [
      `${URL_1} を Approve してください`,
      `${URL_1} の Approve ボタンを押してください`,
      `Approve してください ${URL_1}`,
      "PR #12 を承認してよいですか？",
      "PR 12 を承認してもよろしいでしょうか",
      "PR #12 を承認してもいい？",
      "PR #12 を承認してもらってもいいですか？",
      `${URL_1} を **Approve** してください`,
      `${URL_1} を \`Approve\` してください`,
      `${URL_1} を[承認](${URL_1})してください`,
      "PR **#12** の **承認**をお願いします",
      "[PR #12](https://example.com/a) は **承認** 待ちです",
      "PR #12 の「Approve」を押してください",
      "PR #12 を承認して、マージしてください",
      "PR #12 の承認だけお願いします",
      "PR #12 の承認、お願いします",
      "PR #12 の承認をよろしくお願いします",
      "PR #12 の承認のほど、よろしくお願いいたします",
      "PRs #12 と #13 を承認してください",
      "PR #12 は承認待ちでしたが、もう一度承認してください",
      "PR #12 の承認をいただきたいです",
      "PR #12 を承認していただけると助かります",
      "PR #12 を承認するか決めてください",
      "PR #12 を承認するか、決めてください",
      "PR #12 の承認願います",
      `${URL_1} を承認（Approve）してください`,
      `${URL_1} の Approve（承認）をお願いします`,
      "PR 番号 12 は承認待ちです",
      "PR #12 は承認待ち",
      "PR #12 は承認待ちです（検査は通りました）",
      "PR #12 は承認待ちですが、問題はありません",
      "PR #12 の承認を待っています",
      "PR #11 をマージしたので PR #12 を承認してください",
      "PR #12 を承認していただけますか",
      "PR #12 は承認が必要です（まだ確認できていません）",
      "PR #12 の承認をお願いしたいのですが、いかがでしょうか",
      "pull request #12 needs your approval",
      "Please approve PR #12",
      "PR #11 をマージしました。\n続けて PR #12 を承認してほしいです",
    ])
      assert.notEqual(readAsk(message(body)), null, body);
  });

  it("報告・説明・頼みの残っていない文・PR に触れない文は見つけない", () => {
    for (const body of [
      "PR #12 を承認しました",
      "PR #12 を承認していただきました。マージされました",
      "PR #12 の承認待ちは無くなりました",
      "PR #12 は承認待ちでしたが、マージされました",
      "PR #12 は承認待ちで止まっていましたが、マージされました",
      "PR #12 に承認の必要はありません",
      "PR #12 は承認待ちではありません",
      "PR #12 は承認済みです。確認してください",
      "PR #12 をマージしました。\n承認待ち: なし",
      "PR #12 をマージしました。承認待ちの PR は 0 件です",
      "PR #12 で、承認待ちの PR が一覧に出るようになりました",
      "PR #12 で、承認待ちの通知を直しました",
      "PR #12 を出しました。検査が通ると承認待ちになります",
      "PR #12 の承認待ちの間に、次の作業を進めます",
      "PR #12 を出しました。守りを弱める種類の PR は承認が必要です",
      "承認待ちの PR #12 がマージされました",
      "PR #12 の承認を待っていましたが、承認されたのでマージします",
      "PR #12 を承認してくださいましたので、マージします",
      "PR #12 を承認してくださいと頼みました",
      "承認をお願いしていた PR #12 はマージされました",
      "PR #12 の承認を待ってマージしました",
      "PR #12 は承認が必要なので、承認をもらってマージしました",
      "PR #12 の承認待ちが終わり、マージされました",
      "PR #12「Approve 待ちなら着手を待たせない」をマージしました",
      "PR #12 no longer needs your approval",
      "この方針を承認してください",
      "#12 を承認してください",
      "PR 3 件が承認待ちです",
      `${URL_1} を作りました`,
    ])
      assert.equal(readAsk(message(body)), null, body);
  });
});

describe("承認の頼みに要るもの", () => {
  const missing = (input: object): string[] =>
    (readAsk(input)?.missing ?? ["頼みではない"]).map((part: string) => part.split("（")[0] ?? "");
  const ask = `PR #12 を承認してください\n`;

  it("番号と題だけなら、3 つとも足りない", () => {
    assert.deepEqual(missing(message(`${ask}feat: 通知を足す`)), [
      "何が変わるか",
      "決めること",
      "おすすめ",
    ]);
  });

  it("1 つ欠ければ、それだけを挙げる", () => {
    for (const section of SECTIONS) {
      const rest = SECTIONS.filter((other) => other !== section).join("\n");
      assert.deepEqual(missing(message(ask + rest)), [section.split(":")[0]]);
    }
  });

  it("3 つがそろえば、語・見出し・表のどれでも足りる", () => {
    for (const body of [
      SECTIONS.join("\n"),
      "## 何が変わるか\n通知\n\n**決めてほしいこと**: 送るか\n- AI のおすすめ: 送る",
      "① 何が変わるか: 通知\n2. 決めること: 送るか\n3. おすすめは、送る",
      "| PR | 何が変わるか | 決めること | おすすめ |\n| --- | :-- | --- | --- |\n| 12 | a | b | c |",
      "| 項目 | 中身 |\n|---|---|\n| 何が変わるか | a |\n| 決めること | b |\n| おすすめ | c |",
    ])
      assert.deepEqual(missing(message(ask + body)), [], body);
  });

  it("断る文の見せ方のまま、かぎ括弧で囲んだ見出しの語も数える", () => {
    const body = "「何が変わるか」: 通知\n「決めること:」送るか\n「おすすめ」: 送る";
    assert.deepEqual(missing(message(ask + body)), []);
    const elsewhere = "「何が変わるか」は PR を見てください\n決めること: a\nおすすめ: b";
    assert.deepEqual(missing(message(ask + elsewhere)), ["何が変わるか"]);
  });

  it("文の途中の語と、PR を見に行かせるだけの文は数えない", () => {
    const body = "この PR で何が変わるか、決めること、おすすめは本文にあります";
    assert.equal(missing(message(ask + body)).length, 3);
    const elsewhere = "何が変わるかは PR を見てください\n決めること: a\nおすすめ: b";
    assert.deepEqual(missing(message(ask + elsewhere)), ["何が変わるか"]);
  });

  const options = [
    { id: "a", label: "Approve", description: "何が変わるか: 通知が届く" },
    { id: "b", label: "直す", description: "通知の宛先を変える" },
  ];

  it("カードは、選択肢のそれぞれに説明があれば「決めること」が足りる", () => {
    const question = "PR #12 をどうしますか";
    const links = ["https://a.example", "https://b.example"];
    assert.deepEqual(
      missing(card({ question, links, options, reason: "おすすめの理由: 早い" })),
      [],
    );
    const advised = [{ ...options[0], label: "Approve（おすすめ）" }, options[1]];
    assert.deepEqual(missing(card({ question, options: advised, reason: "早い" })), []);
    const bareOptions = [{ id: "a", label: "Approve" }, options[1]];
    assert.deepEqual(missing(card({ question, options: bareOptions })), [
      "何が変わるか",
      "決めること",
      "おすすめ",
    ]);
    assert.ok(missing(card({ question, options: [options[0]] })).includes("頼みではない"));
  });

  it("カードの名前だけの選択肢も読む", () => {
    assert.equal(
      missing(card({ question: "PR #12", options: ["はい、承認する", "やめる"] })).length,
      3,
    );
    for (const name of [
      "✅ Approve",
      "👍 承認する",
      "A. 承認",
      "PR #12 を承認する",
      "承認（おすすめ）",
    ])
      assert.notEqual(readAsk(card({ question: "PR #12", options: [name, "やめる"] })), null, name);
    for (const name of ["承認しない", "承認待ちの一覧を直す", "承認する前に直す"])
      assert.equal(readAsk(card({ question: "PR #12", options: [name, "やめる"] })), null, name);
    const other = card({ question: "PR #12 の題", options: ["短い", "長い"] });
    assert.equal(readAsk(other), null);
  });
});

describe("承認の頼みを断る", () => {
  const asked = async (input: object, over: object = {}) => {
    const urls: string[] = [];
    const reason = await askRefusal(input, {
      env,
      claimed: false,
      originOf: () => "git@github.com:o/here.git",
      fetch: (url: string) => {
        urls.push(new URL(url).pathname);
        if (url.includes("/broken/")) return Promise.reject(new Error("届かない"));
        return Promise.resolve(Response.json({ installed: !url.includes("/none/") }));
      },
      ...over,
    });
    return { reason, urls };
  };
  const at = (...names: string[]) =>
    message(
      `${names.map((name) => `https://github.com/o/${name}/pull/1`).join(" と ")} を承認してください`,
    );

  it("足りないものと、写す元を答える", async () => {
    const { reason, urls } = await asked(at("r"));
    assert.match(
      reason,
      /- 何が変わるか[\s\S]*- 決めること[\s\S]*- おすすめ[\s\S]*決めてほしいこと/u,
    );
    assert.deepEqual(urls, ["/r/o/r/installed"]);
  });

  it("URL が無ければ origin のリポジトリを聞き、読めなければ通す", async () => {
    const input = message("PR #1 を承認してください");
    const { reason, urls } = await asked(input);
    assert.notEqual(reason, null);
    assert.deepEqual(urls, ["/r/o/here/installed"]);
    assert.deepEqual(await asked(input, { originOf: () => "" }), { reason: null, urls: [] });
  });

  it("入っていないリポジトリだけなら通し、1 つでも入っていれば断る", async () => {
    assert.equal((await asked(at("none"))).reason, null);
    assert.notEqual((await asked(at("none", "r"))).reason, null);
    assert.notEqual((await asked(at("broken", "r"))).reason, null);
    await assert.rejects(asked(at("broken", "none")), /届かない/u);
  });

  it("そろった頼み・Worker の無い環境・AI の回では、聞きもしない", async () => {
    const quiet = { reason: null, urls: [] };
    assert.deepEqual(
      await asked(message(`${URL_1} を承認してください\n${SECTIONS.join("\n")}`)),
      quiet,
    );
    assert.deepEqual(await asked(at("r"), { env: {} }), quiet);
    assert.deepEqual(await asked(at("r"), { claimed: true }), quiet);
  });

  it("フックは、どのコネクタの道具でも、名前の終わりで当たる", () => {
    const { hooks } = JSON.parse(readFileSync(HOOKS, "utf8")) as {
      hooks: { PreToolUse: { matcher: string; hooks: { command: string }[] }[] };
    };
    const found = hooks.PreToolUse.find((group) =>
      group.hooks.some((hook) => hook.command.includes("approval-ask.mjs")),
    );
    // 英数字と | だけの matcher は完全一致になる（https://code.claude.com/docs/en/hooks の Matcher patterns）
    const matcher = /(post_message|edit_message|request_decision)$/u;
    assert.equal(found?.matcher, matcher.source);
    for (const name of ["post_message", "edit_message", "request_decision"])
      assert.ok(matcher.test(`mcp__chat__${name}`), name);
    assert.equal(matcher.test("mcp__chat__post_message_draft"), false);
  });
});

describe("承認の頼みをフックとして流す", () => {
  it("終了コード 2 で断り、AI の回と確かめられないときは通す", async (t) => {
    const server = createServer((request, response) => {
      response.statusCode = request.url === "/r/o/broken/installed" ? 503 : 200;
      response.end('{"installed":true}');
    });
    t.after(() => server.close());
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const worker = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const dir = mkdtempSync(join(tmpdir(), "approval-ask-test-"));
    const claim = join(dir, "claim.json");
    writeFileSync(claim, "{}");
    const run = async (input: object, file = join(dir, "none.json")) => {
      const child = spawn(process.execPath, [SCRIPT], {
        env: { ...process.env, FACTORY_WORKER_URL: worker, FACTORY_CLAIM_FILE: file },
        stdio: ["pipe", "ignore", "ignore"],
      });
      child.stdin.end(JSON.stringify(input));
      const [code] = await once(child, "exit");
      return code as number;
    };
    const ask = message(`${URL_1} を承認してください`);
    assert.equal(await run(ask), 2);
    assert.equal(await run(ask, claim), 0);
    const broken = message("https://github.com/o/broken/pull/1 を承認してください");
    assert.equal(await run(broken), 0);
  });
});
