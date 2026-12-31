/** 400 行を超えた PR に、これ以上分けられない根拠があるかの検査（.github/actions/pr-size/）。偽の GitHub で確かめる */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

// @ts-expect-error: 依存を持たない .mjs（型の宣言は無い）
import * as check from "../../.github/actions/pr-size/check.mjs";

const {
  ENFORCE_FROM,
  HEADING,
  isEnforced,
  isGenerated,
  missingReasons,
  NAMES,
  report,
  run,
  sizeProblem,
} = check;
const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

const REPO = { full_name: "acme/app" };
const file = (filename: string, additions: number, deletions = 0) => ({
  filename,
  additions,
  deletions,
});
type File = ReturnType<typeof file>;

const PULL = {
  number: 7,
  user: { login: "someone" },
  head: { ref: "x", repo: REPO },
  base: { repo: REPO },
  body: "" as string | null,
  created_at: new Date(ENFORCE_FROM).toISOString(),
};
const OLDER = new Date(ENFORCE_FROM - 1000).toISOString();
const pullOf = (files: File[], changes: Partial<typeof PULL> = {}) => ({
  ...PULL,
  ...changes,
  changed_files: files.length,
  additions: files.reduce((sum, { additions }) => sum + additions, 0),
  deletions: files.reduce((sum, { deletions }) => sum + deletions, 0),
});
/** ファイルの一覧を 100 件ずつ返す、偽の GitHub */
const readerOf = (files: File[]) => (path: string) => {
  const page = Number(/&page=(\d+)$/u.exec(path)?.[1]);
  return Promise.resolve(files.slice((page - 1) * 100, page * 100));
};
const problemOf = (files: File[], changes?: Partial<typeof PULL>) =>
  sizeProblem(pullOf(files, changes), readerOf(files));
const reasons = ({ how, why }: Record<"how" | "why", string>) =>
  `## スコープ\n\n### ${HEADING}\n\n考えた分け方: ${how}\n分けない理由: ${why}\n\nCloses #1`;
const GOOD = reasons({ how: "表と読み手を分ける", why: "分けられない。表だけだと読み手が落ちる" });

describe("行数を数える", () => {
  it("400 行は通し、401 行から根拠を求め、行数と足りないものと直し方を言う", async () => {
    assert.equal(await problemOf([file("a.ts", 300, 100)]), undefined);
    assert.match(
      await problemOf([file("a.ts", 300, 101)], { body: null }),
      /401 行.*「考えた分け方:」と「分けない理由:」がありません.*PR に分けるか.*### これ以上分けられない根拠/u,
    );
  });

  it("lock ファイルと *.gen.ts は、どの置き場でも数えない", async () => {
    const generated = ["pnpm-lock.yaml", "a/package-lock.json", "yarn.lock", "src/routes.gen.ts"];
    const files = generated.map((name) => file(name, 5000));
    assert.equal(await problemOf([...files, file("a.ts", 400)]), undefined);
    assert.match(await problemOf([...files, file("a.ts", 401)]), /401 行/u);
    for (const name of ["src/lock.ts", "clock.yaml", "gen.ts", "a.lock.ts"])
      assert.equal(isGenerated(name), false, name);
  });

  it("数えないファイルは、手順書の git diff の除き方と同じ", () => {
    const names = [...read("docs/jobs/implement.md").matchAll(/':\(exclude\)\*([^']+)'/gu)];
    assert.equal(names.length, 4);
    for (const [, end] of names) assert.equal(isGenerated(`x${end}`), true, end);
  });

  it("2 ページめのファイルも数え、読み切れなければ通さない", async () => {
    const files = Array.from({ length: 101 }, (_, at) => file(`${at}.ts`, 4));
    assert.match(await problemOf(files), /404 行/u);
    const short = readerOf(files.slice(0, 100));
    await assert.rejects(sizeProblem(pullOf(files), short), /101 件のうち 100 件/u);
    await assert.rejects(
      sizeProblem(pullOf(files), () => Promise.resolve(null)),
      /ファイルを読めません/u,
    );
  });
});

describe("根拠を読む", () => {
  it("2 行がそろえば、大きくても通す。箇条書き・太字・全角のコロン・CRLF も読む", async () => {
    assert.equal(await problemOf([file("a.ts", 9000)], { body: GOOD }), undefined);
    const listed = `### ${HEADING}\r\n- 考えた分け方：画面と API\r\n- 分けない理由：片方では確かめられない\r\n`;
    assert.deepEqual(missingReasons(listed), []);
    const bold = `### ${HEADING}\n**考えた分け方:** 画面と API\n**分けない理由**: 片方では確かめられない`;
    assert.deepEqual(missingReasons(bold), []);
  });

  it("空・決まり文句・記号・ひな形のままは、無いと数える", () => {
    const stock =
      "|なし|特になし。|特になし！|とくになし|（なし）|「なし」、|特になしです。|該当なし|無|ー|-|N/A|分けられない。|分けられないためです|これ以上は分けられない|特になし（分けられない）|分割不可|同上|不明|特にはありません|分けられないので|ありませんでした|<ここに書く>";
    for (const value of stock.split("|")) {
      assert.deepEqual(missingReasons(reasons({ how: value, why: value })), NAMES, value);
      assert.deepEqual(
        missingReasons(reasons({ how: "層で分ける", why: value })),
        ["分けない理由"],
        value,
      );
    }
    assert.deepEqual(missingReasons(read(".github/pull_request_template.md")), NAMES);
    for (const value of [
      "分割不可。移行と読み手が同時に要る",
      "層: 画面",
      "同上の表を読む側が落ちる",
    ])
      assert.deepEqual(missingReasons(reasons({ how: value, why: value })), [], value);
  });

  it("別の見出しの下・コメントと囲みの中の 2 行は読まない", () => {
    const lines = "考えた分け方: 層で分ける\n分けない理由: 片方では動かない";
    for (const body of [
      lines,
      `## なぜ\n${lines}`,
      `### ${HEADING}\n\n## 次\n${lines}`,
      `### ${HEADING}\n<!--\n${lines}\n-->`,
      `### ${HEADING}\n\`\`\`text\n${lines}\n\`\`\``,
    ])
      assert.deepEqual(missingReasons(body), NAMES, body);
  });
});

describe("除く PR", () => {
  it("版・依存の更新・列の試しは外し、同じ名前のブランチの人の PR は外さない", async () => {
    const files = [file("a.ts", 9000)];
    for (const [login, ref] of [
      ["github-actions[bot]", "release-please--branches--main"],
      ["dependabot[bot]", "x"],
      ["renovate[bot]", "x"],
      ["mergify[bot]", "x"],
    ] as const)
      assert.equal(
        await problemOf(files, { user: { login }, head: { ref, repo: REPO } }),
        undefined,
        login,
      );
    const head = { ref: "release-please--x", repo: REPO };
    assert.match(await problemOf(files, { head }), /9000 行/u);
  });
});

describe("結果を出す", () => {
  it("落とさない PR は注釈を出して成功にし、落とす PR は失敗にする", () => {
    const older = report({ problem: "足りない", enforced: false });
    assert.match(older.line, /^::warning title=pr-size::足りない。直し方: https:/u);
    assert.equal(older.exitCode, 0);
    const newer = report({ problem: "足りない", enforced: true });
    assert.match(newer.line, /^::error title=pr-size::足りない/u);
    assert.equal(newer.exitCode, 1);
    for (const enforced of [true, false]) {
      const passed = report({ problem: undefined, enforced });
      assert.equal(passed.exitCode, 0);
      assert.doesNotMatch(passed.line, /^::/u);
    }
  });

  it("境目より前に作られた PR だけを外し、作られた時刻を読めなければ落とす側にする", () => {
    assert.ok(Number.isFinite(ENFORCE_FROM));
    assert.equal(isEnforced({ created_at: OLDER }), false);
    assert.equal(isEnforced({ created_at: PULL.created_at }), true);
    for (const pull of [{}, { created_at: null }, { created_at: "x" }])
      assert.equal(isEnforced(pull), true, JSON.stringify(pull));
  });

  it("出来事の本文でなく今の PR を読み、GitHub が落ちたら通さない", async () => {
    const event = join(mkdtempSync(join(tmpdir(), "pr-size-")), "event.json");
    writeFileSync(event, JSON.stringify({ pull_request: { number: 7, body: GOOD } }));
    const env = {
      GITHUB_EVENT_PATH: event,
      GITHUB_API_URL: "https://api.test",
      GITHUB_REPOSITORY: "acme/app",
      INPUT_TOKEN: "t",
    };
    const files = [file("a.ts", 401)];
    const github = (body: string, filesStatus: number, created_at?: string) => (url: string) =>
      Promise.resolve(
        url.endsWith("/pulls/7")
          ? new Response(JSON.stringify(pullOf(files, { body, ...(created_at && { created_at }) })))
          : new Response(JSON.stringify(files), { status: filesStatus }),
      );
    const failed = await run(env, github("", 200));
    assert.match(failed.problem, /401 行/u);
    assert.equal(report(failed).exitCode, 1);
    assert.equal(report(await run(env, github(GOOD, 200))).exitCode, 0);
    const older = report(await run(env, github("", 200, OLDER)));
    assert.match(older.line, /^::warning .*401 行/u);
    assert.equal(older.exitCode, 0);
    await assert.rejects(run(env, github("", 500)), /HTTP 500/u);
    await assert.rejects(
      run(env, () => Promise.resolve(new Response("", { status: 404 }))),
      /PR を読めません/u,
    );
  });

  it("シンボリックリンク越しでも確かめ、読めなければ落ちる", () => {
    const link = join(mkdtempSync(join(tmpdir(), "pr-size-")), "check.mjs");
    symlinkSync(join(import.meta.dirname, "../../.github/actions/pr-size/check.mjs"), link);
    const env = { GITHUB_EVENT_PATH: "/nonexistent" };
    assert.equal(spawnSync(process.execPath, [link], { env }).status, 1);
  });
});

describe("pr-size.yml", () => {
  const workflow = read(".github/workflows/pr-size.yml");

  it("ジョブの名前は pr-size で、本文を直したときと、頭の commit ごとに流す", () => {
    assert.match(workflow, /\n {4}name: pr-size\n/u);
    assert.match(workflow, /types: \[opened, synchronize, reopened, edited\]/u);
  });

  it("権限は読むだけ", () => {
    assert.match(workflow, /\npermissions: \{\}\n/u);
    assert.doesNotMatch(workflow, /: write/u);
  });
});
