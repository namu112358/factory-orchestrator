import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { checkChangeClass, listReason } from "../../scripts/check-change-class.ts";

const target = {
  repository: "acme/app",
  number: 7,
  sha: "a".repeat(40),
  token: "t",
  mode: "hotl" as const,
};
const SMALL = "区分: 小さい — 文言だけ";
const WEAKER = "区分: 守りを弱める — 検査を外す";

/** GraphQL には answer を返し、作ったチェックを貯める */
const github = (answer: unknown, status = 200) => {
  const runs: {
    name: string;
    head_sha: string;
    conclusion: string;
    output: { title: string };
  }[] = [];
  const fetcher = ((url: string, init: { body: string }) => {
    if (url === "https://api.github.com/graphql") {
      return Promise.resolve(Response.json(answer, { status }));
    }
    assert.equal(url, "https://api.github.com/repos/acme/app/check-runs");
    runs.push(JSON.parse(init.body));
    return Promise.resolve(Response.json({}, { status: 201 }));
  }) as unknown as typeof fetch;
  return { fetcher, runs };
};

const pullOf = (number: number, body: string, versions: (string | null)[], total?: number) => ({
  number,
  headRefOid: target.sha,
  body,
  userContentEdits: {
    totalCount: total ?? versions.length,
    nodes: versions.map((diff) => ({ diff })),
  },
});

const answerOf = (own: unknown, others: unknown[] = [], total = others.length + 1) => ({
  data: {
    repository: {
      pullRequest: own,
      object: { associatedPullRequests: { totalCount: total, nodes: [own, ...others] } },
    },
  },
});

const pull = (body: string, versions: (string | null)[], total?: number) =>
  answerOf(pullOf(7, body, versions, total));

describe("checkChangeClass", () => {
  const cases: [string, unknown, string][] = [
    ["軽い区分で、書き換えが無い", pull(SMALL, []), "success"],
    ["軽い区分で、前の版も軽い", pull(SMALL, [SMALL, "区分:"]), "success"],
    ["守りを弱める", pull(WEAKER, []), "neutral"],
    ["守りを弱めるから軽く書き換えた", pull(SMALL, [SMALL, WEAKER]), "neutral"],
    ["区分の行を消した", pull("本文", [SMALL]), "neutral"],
    ["読めない版がある", pull(SMALL, [null]), "neutral"],
    ["版が多くて全部は読めない", pull(SMALL, [SMALL], 101), "neutral"],
    [
      "同じ頭の commit の別の PR が守りを弱める",
      answerOf(pullOf(7, SMALL, []), [pullOf(6, WEAKER, [])]),
      "neutral",
    ],
    [
      "同じ commit を途中に含むだけの PR は数えない",
      answerOf(pullOf(7, SMALL, []), [{ ...pullOf(6, WEAKER, []), headRefOid: "b" }]),
      "success",
    ],
    ["同じ commit の PR を全部は読めない", answerOf(pullOf(7, SMALL, []), [], 51), "neutral"],
  ];
  for (const [name, answer, conclusion] of cases) {
    it(`${name}: ${conclusion}`, async () => {
      const { fetcher, runs } = github(answer);
      await checkChangeClass(target, fetcher, () => undefined);
      assert.deepEqual(
        runs.map((r) => [r.name, r.head_sha, r.conclusion]),
        [["change-class", target.sha, conclusion]],
      );
    });
  }

  it("題は、区分で分かることだけを言う（番人のパスは別の規則が待たせるので、マージできるとは言い切らない）", async () => {
    const { fetcher, runs } = github(pull(SMALL, []));
    await checkChangeClass(target, fetcher, () => undefined);
    const waiting = github(pull(WEAKER, []));
    await checkChangeClass(target, waiting.fetcher, () => undefined);
    assert.deepEqual(
      [...runs, ...waiting.runs].map((r) => r.output.title),
      ["この区分では、人の承認を求めない", "持ち主の答えを待つ"],
    );
  });

  it("慎重型では、見える変更も待たせる", async () => {
    const { fetcher, runs } = github(pull(SMALL, []));
    await checkChangeClass({ ...target, mode: "hitl" }, fetcher, () => undefined);
    assert.deepEqual(
      runs.map((r) => r.conclusion),
      ["neutral"],
    );
  });

  it("区分が軽くても、複雑度の例外が増えていれば neutral", async () => {
    const { fetcher, runs } = github(pull(SMALL, []));
    assert.equal(await checkChangeClass(target, fetcher, () => "増えた"), "増えた");
    assert.deepEqual(
      runs.map((r) => r.conclusion),
      ["neutral"],
    );
  });

  it("GitHub から読めなければ、neutral を書いてから落ちる（前の success を残さない）", async () => {
    const broken: [unknown, number][] = [
      [{}, 500],
      [{ errors: [{ message: "x" }] }, 200],
      [{ data: { repository: null } }, 200],
      [{ data: { repository: { pullRequest: pullOf(7, SMALL, []), object: null } } }, 200],
    ];
    for (const [answer, status] of broken) {
      const { fetcher, runs } = github(answer, status);
      await assert.rejects(checkChangeClass(target, fetcher, () => undefined));
      assert.deepEqual(
        runs.map((r) => r.conclusion),
        ["neutral"],
      );
    }
  });
});

describe("複雑度の例外の一覧（listReason）", () => {
  const LIST = ".oxlint-complexity.json";
  const listOf = (path: string, max: number): string =>
    JSON.stringify({ overrides: [{ files: [path], rules: { complexity: ["error", { max }] } }] });
  const put = (name: string, text: string) => (dir: string) => writeFileSync(join(dir, name), text);
  const code = put("old.ts", "export const a = 1;\n".repeat(5));

  type Repository = {
    git: (...args: string[]) => string;
    commit: (step: (dir: string) => void) => string;
    reasonFor: (base: string) => string | undefined;
  };

  const inRepository = <T>(use: (repository: Repository) => T): T => {
    const dir = mkdtempSync(join(tmpdir(), "class-git-"));
    const git = (...args: string[]): string => {
      const settings = ["user.name=t", "user.email=t@example.com", "core.hooksPath=/dev/null"];
      const options = settings.flatMap((setting) => ["-c", setting]);
      const result = spawnSync("/usr/bin/git", [...options, ...args], {
        cwd: dir,
        encoding: "utf8",
      });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    const commit = (step: (dir: string) => void): string => {
      step(dir);
      git("add", "-A");
      git("commit", "-qm", "t");
      return git("rev-parse", "HEAD");
    };
    try {
      git("init", "-q", "-b", "main");
      return use({ git, commit, reasonFor: (base) => listReason(dir, base) });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  const setMain = ({ git }: Repository, sha: string): string =>
    git("update-ref", "refs/remotes/origin/main", sha);

  /** 1 段を 1 つの commit にし、1 つめを origin/main とする */
  const read = (steps: readonly ((dir: string) => void)[]): string | undefined =>
    inRepository((repository) => {
      const [main = ""] = steps.map(repository.commit);
      setMain(repository, main);
      return repository.reasonFor("main");
    });

  it("main でない枝に向けた PR は、増えていなくても待たせる", () => {
    inRepository((repository) => {
      setMain(repository, repository.commit(put(LIST, listOf("a.ts", 20))));
      assert.equal(repository.reasonFor("main"), undefined);
      assert.ok(repository.reasonFor("side"));
    });
  });

  it("main に向けた PR は、main で減った分を合わせてから比べる", () => {
    inRepository((repository) => {
      const { git, commit, reasonFor } = repository;
      const old = commit(put(LIST, listOf("a.ts", 20)));
      setMain(repository, commit(put(LIST, listOf("a.ts", 18))));
      git("checkout", "-q", "-b", "work", old);
      const sha = commit(put("b.ts", "1;\n"));
      git("checkout", "-q", "main");
      git("merge", "-q", "--no-edit", sha);
      assert.equal(reasonFor("main"), undefined);
    });
  });

  it("同じか減っていれば待たせない。main に一覧がまだ無いときも", () => {
    const start = put(LIST, listOf("a.ts", 20));
    assert.equal(read([start, put("b.ts", "1;\n")]), undefined);
    assert.equal(read([start, put(LIST, listOf("a.ts", 19))]), undefined);
    assert.equal(read([start, put(LIST, JSON.stringify({ overrides: [] }))]), undefined);
    assert.equal(read([code, start]), undefined);
  });

  it("値を上げた・ファイルを足した・一覧を消した・読めない形にしたら待たせる。頭の 1 つ前の commit で変えていても", () => {
    const start = put(LIST, listOf("a.ts", 20));
    const more = put("b.ts", "1;\n");
    assert.match(read([start, put(LIST, listOf("a.ts", 21)), more]) ?? "", /a\.ts: 21/u);
    assert.match(read([start, put(LIST, listOf("b.ts", 16)), more]) ?? "", /b\.ts: 16/u);
    assert.ok(read([start, (dir) => rmSync(join(dir, LIST)), more]));
    assert.ok(read([start, put(LIST, "{}"), more]));
    assert.ok(read([start, put(LIST, '{ "overrides": [{ "files": ["a.ts", "b.ts"] }] }'), more]));
  });

  it("名前を変えたファイルは、元の名前の例外を引き継ぐ。値を上げれば待たせる", () => {
    const start = (dir: string): void => {
      code(dir);
      put(LIST, listOf("old.ts", 20))(dir);
    };
    const moveWith = (max: number) => (dir: string) => {
      renameSync(join(dir, "old.ts"), join(dir, "new.ts"));
      put(LIST, listOf("new.ts", max))(dir);
    };
    assert.equal(read([start, moveWith(20)]), undefined);
    assert.ok(read([start, moveWith(21)]));
  });
});
