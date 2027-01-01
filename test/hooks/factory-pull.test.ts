import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

// @ts-expect-error: 同上
import * as approval from "../../.claude/hooks/factory-pull/scripts/approval-ask.mjs";
// @ts-expect-error: 同上
import { findPull } from "../../.claude/hooks/factory-pull/scripts/command.mjs";
// @ts-expect-error: プラグインは依存を持たない .mjs（型の宣言は無い）
import * as guard from "../../.claude/hooks/factory-pull/scripts/guard.mjs";
// @ts-expect-error: 同上
import { openPull } from "../../.claude/hooks/factory-pull/scripts/open-pull.mjs";

const { refusal, USE_GH_MARK } = guard;
const { askRefusal, readAsk } = approval;
const GUARD = fileURLToPath(
  new URL("../../.claude/hooks/factory-pull/scripts/guard.mjs", import.meta.url),
);
const ASK_GUARD = fileURLToPath(
  new URL("../../.claude/hooks/factory-pull/scripts/approval-ask.mjs", import.meta.url),
);
const bash = (command: string) => ({ tool_name: "Bash", tool_input: { command } });
/** 作る先。名指しは owner/name、場所はパス、読めなければ "?"、作らなければ null */
function pullAt(command: string): string | null {
  const found = findPull(command, "/work", USE_GH_MARK);
  return found === null ? null : (found.name ?? found.dir ?? "?");
}
const createsPull = (command: string) => pullAt(command) !== null;
const scratch = () => mkdtempSync(join(tmpdir(), "factory-pull-test-"));
const env = { FACTORY_WORKER_URL: "https://worker.example/", CLAUDE_CODE_SESSION_ID: "s-1" };

const PLUGIN_JSON = ".claude/hooks/factory-pull/.claude-plugin/plugin.json";
const readJson = (path: string): unknown =>
  JSON.parse(readFileSync(new URL(`../../${path}`, import.meta.url), "utf8"));

describe("プラグインの版", () => {
  it("このリポジトリの版と同じ", () => {
    const plugin = readJson(PLUGIN_JSON) as { version?: string };
    const manifest = readJson(".release-please-manifest.json") as { ".": string };
    assert.equal(
      plugin.version,
      manifest["."],
      "版が食い違う。実装の途中で次の版が出たなら、main を取り込んで値を合わせる",
    );
  });

  it("版の PR が一緒に上げる", () => {
    const config = readJson("release-please-config.json") as {
      packages: { ".": { "extra-files"?: unknown[] } };
    };
    assert.deepEqual(
      config.packages["."]["extra-files"]?.filter(
        (file) => (file as { path?: string }).path === PLUGIN_JSON,
      ),
      [{ type: "json", path: PLUGIN_JSON, jsonpath: "$.version" }],
    );
  });
});

describe("PR を作るコマンドの見分け", () => {
  it("PR を作るものを見つける", () => {
    for (const command of [
      "gh pr create --fill",
      "cd app && GH_TOKEN=x gh pr create \\\n  --fill",
      "gh api repos/o/r/pulls -f title=x -f head=y",
      "gh api -X POST 'repos/o/r/pulls' --input body.json",
      "gh api \\\n  --method POST /repos/o/r/pulls",
    ])
      assert.equal(createsPull(command), true, command);
  });

  it("読むだけ・PR を直すだけ・文に出てくるだけのものは見つけない", () => {
    for (const command of [
      "gh pr view 1",
      "gh api repos/o/r/pulls",
      "gh api -X GET repos/o/r/pulls -f state=open",
      "gh api -X PATCH repos/o/r/pulls/1 -f title=x",
      "gh api repos/o/r/pulls/1/comments -f body=x",
      'git commit -m "gh pr create を止める"',
      "cat > /tmp/b.md <<'EOF'\ngh pr create\nEOF\nls",
    ])
      assert.equal(createsPull(command), false, command);
    assert.equal(createsPull("cat <<EOF\nx\nEOF\ngh pr create"), true);
    assert.equal(createsPull("cat <<< foo\ngh pr create"), true);
  });
});

describe("PR を作る先", () => {
  const check = (cases: readonly (readonly [string, string | null])[]) => {
    for (const [command, at] of cases) assert.equal(pullAt(command), at, command);
  };

  it("名指しを読む", () => {
    check([
      ["cd app && gh pr create -R x/y", "x/y"],
      ["(gh pr create --repo=github.com/x/y)", "x/y"],
      ["gh pr -R x/y create", "x/y"],
      ["gh pr create -R https://github.com/x/y.git", "x/y"],
      ["GH_REPO=x/y gh pr create", "x/y"],
      ["gh pr create -dR x/y", "x/y"],
      ["gh api -X POST 'repos/x/y/pulls' --input b.json", "x/y"],
      ['gh pr create --title "a; b & c" --repo x/y', "x/y"],
      ['gh pr create --body "1\n2" --repo x/y', "x/y"],
      ['gh pr create --body "$(cat <<\'EOF\'\nit\'s "x" -R a/b\nEOF\n)" --repo x/y && ls', "x/y"],
    ]);
  });

  it("名指しが無ければ、その前に cd した先を読む", () => {
    check([
      ["gh pr create --fill", "/work"],
      ["case $x in\r\na) gh pr create ;;\nesac", "/work"],
      ["gh pr list -R x/y; gh pr create", "/work"],
      ['gh pr create --title "-R x/y の直し"', "/work"],
      ["gh api repos/{owner}/{repo}/pulls -f head=y", "/work"],
      ["cd app && git push && gh pr create", "/work/app"],
      ['cd "/other dir" && url=$(gh pr create)', "/other dir"],
      ["cd app; gh pr create; cd ..", "/work/app"],
      ["pushd app && gh pr create", "/work/app"],
      ["pushd app; popd; gh pr create", "?"],
      ["gh pr create --body 'x\ncd app\n' && cd /b", "/work"],
      ["(cd app && ls); gh pr create", "/work"],
      ["# it's\ngh pr create", "/work"],
      ['echo "$(cd app && gh pr create)"', "/work/app"],
    ]);
  });

  it("変数で渡した先は、今の場所と取り違えず、読めないと答える", () => {
    check([
      ['gh pr create -R "$R"', "?"],
      ['cd "$DIR" && gh pr create', "?"],
      ["cd $(pwd) && gh pr create", "?"],
      ["gh api repos/$R/pulls -f head=y", null],
      ["gh api repos/$O/$R/pulls -f head=y", "?"],
    ]);
  });
});

describe("案内", () => {
  /** answer: 台帳を聞いた答え */
  const asked = async (over: object = {}, answer = new Response('{"installed":true}')) => {
    const urls: string[] = [];
    const reason = await refusal(bash("gh pr create -R o/r"), {
      env,
      claimed: false,
      fetch: (url: string) => {
        urls.push(url);
        return Promise.resolve(answer);
      },
      ...over,
    });
    return { reason, urls };
  };

  it("オーケストレーターの入っているリポジトリでは、スクリプトの場所を添えて止める", async () => {
    const { reason, urls } = await asked();
    assert.match(reason, /scripts\/open-pull\.mjs/u);
    assert.deepEqual(urls, ["https://worker.example/r/o/r/installed"]);
  });

  it("入っていないリポジトリ（台帳に無い・App を外した）では止めない", async () => {
    assert.equal((await asked({}, new Response("{}", { status: 404 }))).reason, null);
    assert.equal((await asked({}, new Response('{"installed":false}'))).reason, null);
  });

  it("名指しが無ければ origin のリポジトリを聞き、作る先を読めなければ聞かずに通す", async () => {
    const at = (command: string, origin: string) =>
      refusal(bash(command), {
        env,
        claimed: false,
        originOf: () => origin,
        fetch: (url: string) =>
          Promise.resolve(Response.json({ installed: url.includes("/r/o/here/") })),
      });
    assert.match(await at("gh pr create", "git@github.com:o/here.git\n"), /o\/here の clone/u);
    assert.equal(await at("gh pr create", ""), null);
    assert.equal(await at('gh pr create -R "$R"', "git@github.com:o/here.git"), null);
  });

  it("環境の URL にリポジトリの頭まで入っていても、作る先のリポジトリを聞く", async () => {
    const url = "https://worker.example/r/x/y/";
    const { reason, urls } = await asked({ env: { FACTORY_WORKER_URL: url } });
    assert.notEqual(reason, null);
    assert.deepEqual(urls, ["https://worker.example/r/o/r/installed"]);
  });

  it("Worker の無い環境と、AI の回では、聞きもしない", async () => {
    assert.deepEqual(await asked({ env: {} }), { reason: null, urls: [] });
    assert.deepEqual(await asked({ claimed: true }), { reason: null, urls: [] });
  });
});

const URL_1 = "https://github.com/o/r/pull/1";
const message = (body: string) => ({
  tool_name: "mcp__chat__post_message",
  tool_input: { thread_id: "t-1", text: body },
});
const card = (tool_input: object) => ({ tool_name: "mcp__chat__request_decision", tool_input });
const SECTIONS = ["何が変わるか: 通知が届く", "決めること: 送るか", "おすすめ: 送る。早く気付ける"];

describe("承認の頼みの見分け", () => {
  const asks = (body: string) => readAsk(message(body)) !== null;

  it("PR の承認を頼む文を見つける", () => {
    for (const body of [
      `${URL_1} を Approve してください`,
      `${URL_1} の Approve ボタンを押してください`,
      "PR #12 を承認してよいですか？",
      "PR 12 を承認してもよろしいでしょうか",
      "PR #12 を承認してもいい？",
      `${URL_1} を **Approve** してください`,
      `${URL_1} を \`Approve\` してください`,
      `${URL_1} を[承認](${URL_1})してください`,
      "PR **#12** の **承認**をお願いします",
      "[PR #12](https://example.com/a) は **承認** 待ちです",
      "PR #12 の「Approve」を押してください",
      "PR #12 を承認して、マージしてください",
      "PR #12 の承認だけお願いします",
      "PR #12 の承認、お願いします",
      "PRs #12 と #13 を承認してください",
      "PR #12 は承認待ちでしたが、もう一度承認してください",
      "PR #12 の承認をいただきたいです",
      "PR #12 を承認するか決めてください",
      "PR 番号 12 は承認待ちです",
      "PR #12 が承認待ちになりました",
      "PR #11 をマージしたので PR #12 を承認してください",
      "PR #12 は承認待ちですが、問題はありません",
      "PR #12 の承認をお願いします",
      "PR #12 を承認していただけますか",
      "PR #12 は承認が必要です（まだ確認できていません）",
      "pull request #12 needs your approval",
      "PR #11 をマージしました。\n続けて PR #12 を承認してほしいです",
    ])
      assert.equal(asks(body), true, body);
  });

  it("報告・頼みの残っていない文・PR に触れない文は見つけない", () => {
    for (const body of [
      "PR #12 を承認しました",
      "PR #12 を承認していただきました。マージされました",
      "PR #12 の承認待ちは無くなりました",
      "PR #12 は承認待ちでしたが、マージされました",
      "PR #12 に承認の必要はありません",
      "PR #12 は承認済みです。確認してください",
      "承認待ちの PR #12 がマージされました",
      "PR #12 の承認を待っていましたが、承認されたのでマージします",
      "PR #12 を承認してくださいましたので、マージします",
      "承認をお願いしていた PR #12 はマージされました",
      "PR #12 の承認を待ってマージしました",
      "PR #12 は承認が必要なので、承認をもらってマージしました",
      "PR #12 の承認待ちが終わり、マージされました",
      "PR #12 は承認待ちから外れました",
      "PR #12「Approve 待ちなら着手を待たせない」をマージしました",
      "PR #12「Approve 待ちなら着手を待たせない」の検査が動いています",
      "この方針を承認してください",
      "#12 を承認してください",
      "PR 3 件が承認待ちです",
      `${URL_1} を作りました`,
    ])
      assert.equal(asks(body), false, body);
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
    const { hooks } = readJson(".claude/hooks/factory-pull/hooks/hooks.json") as {
      hooks: { PreToolUse: { matcher: string; hooks: { command: string }[] }[] };
    };
    const found = hooks.PreToolUse.find((group) =>
      group.hooks.some((hook) => hook.command.includes("approval-ask.mjs")),
    );
    // 英数字と | だけの matcher は完全一致になる（https://code.claude.com/docs/en/hooks の Matcher patterns）
    assert.match(found?.matcher ?? "", /[^\w|, -]/u);
    const matcher = new RegExp(found?.matcher ?? "", "u");
    for (const name of ["post_message", "edit_message", "request_decision"])
      assert.ok(matcher.test(`mcp__chat__${name}`), name);
    assert.equal(matcher.test("mcp__chat__post_message_draft"), false);
  });
});

describe("フックとして流す", () => {
  let server: Server;
  let worker = "";
  before(async () => {
    server = createServer((request, response) => {
      response.statusCode = request.url === "/r/o/broken/installed" ? 503 : 200;
      response.end('{"installed":true}');
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    worker = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => server.close());

  const run = (command: string, claim?: string) => runWith(GUARD, bash(command), claim);
  const runWith = async (script: string, input: object, claim = join(scratch(), "none.json")) => {
    const child = spawn(process.execPath, [script], {
      env: { ...process.env, FACTORY_WORKER_URL: worker, FACTORY_CLAIM_FILE: claim },
      stdio: ["pipe", "ignore", "ignore"],
    });
    child.stdin.end(JSON.stringify(input));
    const [code] = await once(child, "exit");
    return code as number;
  };

  it("終了コード 2 で断り、確かめられなければ通す", async () => {
    assert.equal(await run("gh pr create -R o/r"), 2);
    assert.equal(await run("gh pr create -R o/broken"), 0);
    assert.equal(await run("git status"), 0);
  });

  it("承認の頼みも、終了コード 2 で断り、AI の回と確かめられないときは通す", async () => {
    const claim = join(scratch(), "claim.json");
    writeFileSync(claim, "{}");
    const ask = (name: string) => message(`https://github.com/o/${name}/pull/1 を承認してください`);
    assert.equal(await runWith(ASK_GUARD, ask("r")), 2);
    assert.equal(await runWith(ASK_GUARD, ask("r"), claim), 0);
    assert.equal(await runWith(ASK_GUARD, ask("broken")), 0);
  });

  it("自分が置いた /claim の答えがあれば通し、シンボリックリンクなら断る", async () => {
    const claim = join(scratch(), "claim.json");
    writeFileSync(claim, "{}");
    assert.equal(await run("gh pr create -R o/r", claim), 0);
    const link = join(scratch(), "claim.json");
    symlinkSync(claim, link);
    assert.equal(await run("gh pr create -R o/r", link), 2);
  });
});

describe("PR を頼む", () => {
  /** answers: Worker の答えを順に。尽きたら最後のものを返す */
  async function ask(
    answers: [number, string][],
    over: { pushed?: boolean; clone?: boolean; env?: Record<string, string> } = {},
  ) {
    const file = join(scratch(), "body.md");
    writeFileSync(file, "本文");
    const place = over.env ?? env;
    const sent: { url: string; body: unknown }[] = [];
    const result = await openPull(["--title", "題", "--body-file", file], place, {
      git: (...args: string[]) => {
        if (over.clone === false) throw new Error("not a git repository");
        if (args[0] === "symbolic-ref") return "work";
        if (args[0] === "ls-remote") return over.pushed === false ? "" : "sha";
        return "http://proxy/git/o/r.git";
      },
      fetch: (url: string, init: { body: string }) => {
        const [status, text] = answers[Math.min(sent.length, answers.length - 1)] ?? [500, ""];
        sent.push({ url, body: JSON.parse(init.body) });
        return Promise.resolve(new Response(text, { status }));
      },
      sleep: () => Promise.resolve(),
    });
    return { code: result.code, text: result.text, sent };
  }

  it("origin のリポジトリの口に送る", async () => {
    const { code, sent } = await ask([[200, "{}"]]);
    assert.equal(code, 0);
    assert.deepEqual(sent, [
      {
        url: "https://worker.example/r/o/r/pull",
        body: { title: "題", body: "本文", head: "work", session_id: "s-1" },
      },
    ]);
  });

  it("環境の URL にリポジトリの頭まで入っていても、重ねて足さない", async () => {
    const place = { ...env, FACTORY_WORKER_URL: "https://worker.example/r/x/y" };
    const { sent } = await ask([[200, "{}"]], { env: place });
    assert.equal(sent[0]?.url, "https://worker.example/r/o/r/pull");
  });

  it("502 は流し直す", async () => {
    const { code, sent } = await ask([
      [502, "pr-create-failed"],
      [200, "{}"],
    ]);
    assert.deepEqual([code, sent.length], [0, 2]);
  });

  it("gh で作ってよい失敗（3）と、作ってはいけない失敗（1）を分ける", async () => {
    for (const [status, text, code] of [
      [400, "bad-shape", 1],
      [409, "held-by-ai", 1],
      [502, "director-unavailable", 1],
      [401, "", 3],
      [404, "", 4],
      [502, "pr-create-failed", 3],
      [503, "not-live", 4],
      [503, "no-app", 3],
    ] as const)
      assert.equal((await ask([[status, text]])).code, code, `${status} ${text}`);
    assert.equal((await ask([], { env: {} })).code, 3);
  });

  it("push 忘れは、直させる", async () => {
    const { code, text } = await ask([[502, "pr-create-failed"]], { pushed: false });
    assert.equal(code, 1);
    assert.match(text, /push してから/u);
    const later = await ask(
      [
        [502, "director-unavailable"],
        [502, "director-unavailable"],
        [502, "pr-create-failed"],
      ],
      { pushed: false },
    );
    assert.equal(later.code, 1);
    // origin に push できない、台帳に無いリポジトリでは gh で作れる
    const unknown = await ask([[404, ""]], { pushed: false });
    assert.equal(unknown.code, 4);
  });

  it("clone を読めなければ、gh で作れるようにする", async () => {
    assert.equal((await ask([[200, "{}"]], { clone: false })).code, 3);
  });

  it("gh で作ってよいときは、フックを通る形を答える", async () => {
    const { text } = await ask([[401, ""]]);
    assert.ok(text.includes(`${USE_GH_MARK} gh pr create`));
    assert.equal(createsPull(`cd app && ${USE_GH_MARK} gh pr create --fill`), false);
    assert.equal(createsPull(`${USE_GH_MARK} gh api repos/o/r/pulls -f title=x`), false);
    assert.equal((await ask([[409, "held-by-ai"]])).text.includes(USE_GH_MARK), false);
  });

  it("Worker が答えなければ、時間で諦めて gh で作れるようにする", async () => {
    const file = join(scratch(), "body.md");
    writeFileSync(file, "本文");
    let signal: unknown;
    const result = await openPull(["--title", "題", "--body-file", file], env, {
      git: (...args: string[]) => (args[0] === "remote" ? "http://proxy/git/o/r.git" : "work"),
      fetch: (_url: string, init: { signal: unknown }) => {
        signal = init.signal;
        return Promise.reject(new DOMException("timeout", "TimeoutError"));
      },
    });
    assert.ok(signal instanceof AbortSignal);
    assert.equal(result.code, 3);
  });

  it("本文のファイルが無ければ、直させる", async () => {
    const none = join(scratch(), "none.md");
    const args = ["--title", "題", "--body-file", none];
    const result = await openPull(args, env, {});
    assert.equal(result.code, 1);
  });
});
