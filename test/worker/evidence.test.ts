/**
 * 証拠を置いた後に commit が足されたら、証拠の先頭に印を出す。受け口から写しのキュー・受け手・偽の GitHub まで通して確かめる。
 * 値はすべて作り物。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { EVIDENCE_CHECK_DELAY_SECONDS } from "../../src/github/core/evidence-check.ts";
import { Factory, type Mode } from "./support/factory.ts";
import { clearRecords } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const PR = 41;
const BASE = "c3".repeat(20);
const OLD = "a1".repeat(20);
const HEAD = "b2".repeat(20);
const HTML = `<!doctype html><html><body><p>確かめた commit: ${OLD}</p></body></html>`;

type Changes = Record<string, string>;

/** PR と証拠だけの偽の GitHub。ほかの口は、もとの偽の GitHub に渡す */
class EvidenceGithub {
  body = HTML;
  /** 図解の解説。null なら置いていない */
  explainer: string | null = null;
  state = "open";
  head = HEAD;
  commits = [OLD, HEAD];
  /** commit ごとの、木の中のファイルの中身。無い commit は、足した変更をそのまま中身とみなす */
  readonly trees: Record<string, Changes> = {};
  /** commit ごとの、土台に足した変更（ファイル → 差分の行） */
  readonly changes: Record<string, Changes> = {
    [OLD]: { "src/a.ts": "+1" },
    [HEAD]: { "src/a.ts": "+1" },
  };
  readonly patches: { number: string; body: string }[] = [];
  /** 比べている間に、セッションが証拠を置き直す */
  replaceWhileComparing: string | null = null;
  failCompare = 0;

  async answer(method: string, path: string, request: Request): Promise<Response | null> {
    if (path === `/pulls/${PR}`)
      return Response.json({
        number: PR,
        state: this.state,
        head: { sha: this.head },
        base: { ref: "main" },
      });
    if (path === `/pulls/${PR}/commits`)
      return Response.json(this.commits.map((sha) => ({ sha, parents: [{}] })));
    if (path === `/pulls/${PR}/artifacts`) return Response.json(this.artifacts());
    const patched = new RegExp(`^/pulls/${PR}/artifacts/(\\d+)$`, "u").exec(path);
    if (method === "PATCH" && patched) {
      const { body } = await request.json<{ body: string }>();
      this.patch(patched[1], body);
      return Response.json({});
    }
    const tree = /^\/git\/trees\/([0-9a-f]{40})$/u.exec(path);
    if (tree) {
      const files = Object.entries(this.trees[tree[1]] ?? this.changes[tree[1]] ?? {});
      return Response.json({
        truncated: false,
        tree: files.map(([name, sha]) => ({ path: name, sha })),
      });
    }
    const compared = /^\/compare\/main\.\.\.([0-9a-f]+)$/u.exec(path);
    return compared ? this.compare(compared[1]) : null;
  }

  private artifacts() {
    const evidence = { number: 3, name: "evidence", type: "embedded_html", body: this.body };
    return this.explainer === null
      ? [evidence]
      : [evidence, { number: 4, name: "解説", type: "embedded_html", body: this.explainer }];
  }

  private patch(number: string, body: string): void {
    this.patches.push({ number, body });
    if (number === "4") this.explainer = body;
    else this.body = body;
  }

  private compare(sha: string): Response {
    if (this.failCompare > 0) {
      this.failCompare--;
      return new Response(null, { status: 502 });
    }
    if (this.changes[sha] === undefined) return new Response(null, { status: 404 });
    if (this.replaceWhileComparing !== null) this.body = this.replaceWhileComparing;
    return Response.json({
      files: Object.entries(this.changes[sha]).map(([filename, patch]) => ({
        filename,
        status: "modified",
        patch,
      })),
    });
  }
}

async function setUp(mode: Mode = "live") {
  const f = await Factory.create(mode);
  const github = new EvidenceGithub();
  const rest = f.github.fetch;
  f.github.fetch = async (input, init) => {
    const request = new Request(input, init);
    const path = decodeURIComponent(new URL(request.url).pathname).replace(
      /^\/repos\/[^/]+\/[^/]+/u,
      "",
    );
    return (await github.answer(request.method, path, request.clone())) ?? rest(request);
  };
  return { f, github };
}

async function push(f: Factory, action = "synchronize"): Promise<void> {
  const response = await f.webhook({
    event: "pull_request",
    payload: {
      action,
      pull_request: {
        number: PR,
        state: "open",
        head: { ref: "topic", sha: HEAD },
        base: { ref: "main" },
      },
      sender: { login: "someone" },
    },
  });
  expect(response.status).toBe(200);
}

async function pushAndCheck(f: Factory): Promise<void> {
  await push(f);
  await f.advance(EVIDENCE_CHECK_DELAY_SECONDS * 1000);
  await f.pump();
}

describe("証拠を置いた後に commit が足されたとき", () => {
  it("動きが変わっていれば、直す回が置き直す間を待ってから、証拠の先頭に古いと出す", async () => {
    const { f, github } = await setUp();
    github.changes[HEAD] = { "src/a.ts": "+2", "docs/a.md": "+x" };
    await push(f);
    await f.pump();
    expect(github.patches).toEqual([]);

    await f.advance(EVIDENCE_CHECK_DELAY_SECONDS * 1000);
    await f.pump();
    expect(github.patches).toEqual([{ number: "3", body: expect.any(String) }]);
    expect(github.body).toContain("この証拠は、今のコードのものではありません");
    expect(github.body).toContain("<code>src/a.ts</code>");
    expect(github.body).not.toContain("docs/a.md");
    expect(github.body).toContain(`確かめた commit: ${OLD}`);

    await pushAndCheck(f);
    expect(github.patches).toHaveLength(1);
  });

  it("文書とテストだけの変更では、証拠を書き替えない", async () => {
    const { f, github } = await setUp();
    github.changes[HEAD] = { "src/a.ts": "+1", "docs/a.md": "+x", "test/a.test.ts": "+x" };
    await pushAndCheck(f);
    expect(github.patches).toEqual([]);
  });

  it("rebase で証拠の commit が PR から外れても、中身が同じなら印を出さず、変わっていれば古いと出す", async () => {
    const { f, github } = await setUp();
    github.commits = [HEAD];
    github.body = `<p>変更前 ${BASE}・変更後 ${OLD}・関係ない数字 12345678</p>`;
    github.changes[BASE] = {};
    await pushAndCheck(f);
    expect(github.patches).toEqual([]);

    github.changes[HEAD] = { "src/a.ts": "+2" };
    await pushAndCheck(f);
    expect(github.body).toContain("今のコードのものではありません");
    expect(github.body).toContain(`<code>${OLD.slice(0, 7)}</code>`);
  });

  it("積む PR の下の層がマージされて土台に移っただけなら、印を出さない", async () => {
    const { f, github } = await setUp();
    github.changes[OLD] = { "src/a.ts": "+1", "src/lower.ts": "+下の層" };
    github.trees[HEAD] = { "src/a.ts": "+1", "src/lower.ts": "+下の層" };
    await pushAndCheck(f);
    expect(github.patches).toEqual([]);
  });

  it("動きが証拠のときに戻れば、印を外す", async () => {
    const { f, github } = await setUp();
    github.changes[HEAD] = { "src/a.ts": "+2" };
    await pushAndCheck(f);
    github.changes[HEAD] = { "src/a.ts": "+1" };
    await pushAndCheck(f);
    expect(github.patches).toHaveLength(2);
    expect(github.body).toBe(HTML);
  });

  it("解説にも、同じ決まりで解説に合う文の印を出し、今の commit で置き直すと消えたままになる", async () => {
    const { f, github } = await setUp();
    github.explainer = HTML;
    github.changes[HEAD] = { "src/a.ts": "+2" };
    await pushAndCheck(f);
    expect(github.patches.map((p) => p.number)).toEqual(["3", "4"]);
    expect(github.explainer).toContain("この解説は、今のコードのものではありません");
    expect(github.explainer).not.toContain("この証拠");
    expect(github.body).toContain("この証拠は、今のコードのものではありません");

    const replaced = `<p>${HEAD}</p>`;
    github.explainer = replaced;
    await pushAndCheck(f);
    expect(github.patches).toHaveLength(2);
    expect(github.explainer).toBe(replaced);
  });

  it("比べている間に置き直された証拠は、上書きしない", async () => {
    const { f, github } = await setUp();
    github.changes[HEAD] = { "src/a.ts": "+2" };
    github.replaceWhileComparing = `<p>${HEAD}</p>`;
    await pushAndCheck(f);
    expect(github.patches).toEqual([]);
    expect(github.body).toBe(`<p>${HEAD}</p>`);
  });

  it("GitHub が一時的に失敗したら、後で確かめ直す", async () => {
    const { f, github } = await setUp();
    github.changes[HEAD] = { "src/a.ts": "+2" };
    github.failCompare = 1;
    await pushAndCheck(f);
    expect(github.patches).toEqual([]);
    await f.advance(15 * 60_000);
    await f.pump();
    expect(github.patches).toHaveLength(1);
  });

  it("影のときと、閉じた PR では書かない", async () => {
    const shadow = await setUp("shadow");
    shadow.github.changes[HEAD] = { "src/a.ts": "+2" };
    await pushAndCheck(shadow.f);
    expect(shadow.github.patches).toEqual([]);

    const closed = await setUp();
    closed.github.changes[HEAD] = { "src/a.ts": "+2" };
    closed.github.state = "closed";
    await pushAndCheck(closed.f);
    expect(closed.github.patches).toEqual([]);
  });
});

describe("PR が Ready になったとき", () => {
  it("commit の SHA が書かれていない証拠に、どの commit のものか分からないと出す", async () => {
    const { f, github } = await setUp();
    github.body = "<p>証拠</p>";
    await push(f, "ready_for_review");
    await f.advance(EVIDENCE_CHECK_DELAY_SECONDS * 1000);
    await f.pump();
    expect(github.body).toContain("どの commit のものか分かりません");
  });
});
