/**
 * 配りのワークフローの守り。自動の配りは承認の無い環境で動くので、マイグレーションを当てる段と、
 * 当てていないものがあるときの配りが、自動では動かないことを確かめる。
 * 字の形で見る（YAML の読み手を依存に足さないため。段の書き方を変えたら、ここも合わせる）。
 * 環境を確かめる段だけは、中のスクリプトを bash で流して確かめる（jq を使う）。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const worker = read(".github/workflows/deploy-worker.yml");
const caller = read(".github/workflows/deploy.yml");

/** ジョブ（字下げ 2 の `<名前>:`）ごとの字 */
function jobs(yaml: string): Map<string, string> {
  const body = yaml.slice(yaml.indexOf("\njobs:\n") + "\njobs:\n".length);
  const out = new Map<string, string>();
  for (const part of body.split(/\n(?= {2}[\w-]+:\n)/)) {
    const name = /^ {2}([\w-]+):/.exec(part)?.[1];
    if (name !== undefined) out.set(name, part);
  }
  return out;
}

/** 段（`- name:`・`- uses:`・`- run:`）ごとの字 */
const steps = (job: string): string[] => job.split(/\n(?= {6}- (?:name|uses|run): )/).slice(1);

const ifOf = (text: string): string | undefined => /\n {4,8}if: (.*)/.exec(`\n${text}`)?.[1];

/** 段の `run: |` の中身（字下げを外す） */
function runOf(step: string): string {
  const lines = step.split("\n");
  const at = lines.findIndex((l) => /^ {8}run: \|$/.test(l));
  assert.ok(at >= 0, "run: | が無い");
  const body: string[] = [];
  for (const l of lines.slice(at + 1)) {
    if (l.trim() !== "" && !l.startsWith(" ".repeat(10))) break;
    body.push(l.slice(10));
  }
  return body.join("\n");
}

/** GitHub の bash と同じ形（-eo pipefail）で流し、終わりの値とまとめを返す */
function runBash(script: string, env: Record<string, string>): { code: number; summary: string } {
  const summaryFile = join(mkdtempSync(join(tmpdir(), "deploy-guard-")), "summary.md");
  const r = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", script], {
    env: { PATH: process.env.PATH ?? "", GITHUB_STEP_SUMMARY: summaryFile, ...env },
    encoding: "utf8",
  });
  let summary = "";
  try {
    summary = readFileSync(summaryFile, "utf8");
  } catch {
    // 書かなかった
  }
  return { code: r.status ?? -1, summary };
}

describe("deploy-worker.yml（1 つの Worker に配る）", () => {
  const j = jobs(worker);

  it("マイグレーションを当てる段は 1 つだけで、自動の配りでは動かない", () => {
    const apply = [...j.values()].flatMap(steps).filter((s) => s.includes("d1 migrations apply"));
    assert.equal(apply.length, 1);
    assert.match(ifOf(apply[0]) ?? "", /^\$\{\{ !inputs\.auto && /);
  });

  it("配るジョブは、自動の配りでは当てていないマイグレーションが無いときだけ動く", () => {
    const deploy = j.get("deploy") ?? "";
    assert.ok(deploy.includes("wrangler deploy"));
    const header = deploy.slice(0, deploy.indexOf("\n    steps:"));
    assert.equal(ifOf(header), "${{ !inputs.auto || needs.estimate.outputs.pending == '' }}");
    const others = [...j.entries()].filter(([name]) => name !== "deploy");
    assert.ok(others.every(([, text]) => !text.includes("wrangler deploy")));
  });

  describe("最初の段で、配る対象の環境が配り方に合うかを確かめる", () => {
    const first = steps(j.get("estimate") ?? "")[0] ?? "";
    const script = runOf(first);
    const guard = (auto: boolean, mark: string, envs: string) =>
      runBash(script, { AUTO: String(auto), MARK: mark, AUTO_ENVS: envs, TARGET: "w-auto" });

    it("どちらの配りでも、チェックアウトより前に流れる", () => {
      assert.equal(ifOf(first), undefined);
      assert.ok(first.includes("${{ vars.AUTO_DEPLOY }}"));
      assert.ok(first.includes("${{ vars.AUTO_DEPLOY_ENVIRONMENTS }}"));
    });

    it("手の配りは、印のある環境を断る（リポジトリの変数を消した後も）", () => {
      const r = guard(false, "true", "");
      assert.equal(r.code, 1);
      assert.match(r.summary, /手では配らない/);
    });

    it("手の配りは、リポジトリの変数に並んだ環境を断る（印が無くても）", () => {
      assert.equal(guard(false, "", '["w-auto"]').code, 1);
    });

    it("手の配りは、印も無く並んでもいない環境なら通す（変数が壊れていても）", () => {
      assert.equal(guard(false, "", "").code, 0);
      assert.equal(guard(false, "", '["other"]').code, 0);
      assert.equal(guard(false, "", "not json").code, 0);
    });

    it("自動の配りは、印のある環境だけに配る", () => {
      assert.equal(guard(true, "true", '["w-auto"]').code, 0);
      const r = guard(true, "", '["w-auto"]');
      assert.equal(r.code, 1);
      assert.match(r.summary, /自動では配らない/);
    });
  });

  it("見積もりは手の配りだけ", () => {
    const estimate = steps(j.get("estimate") ?? "").find((s) =>
      s.includes("書き込みの行数を見積もる"),
    );
    assert.equal(ifOf(estimate ?? ""), "${{ !inputs.auto }}");
  });
});

describe("deploy.yml（起動のしかた）", () => {
  const j = jobs(caller);

  it("手の配りは workflow_dispatch だけで、auto を渡さない", () => {
    const manual = j.get("manual") ?? "";
    assert.equal(ifOf(manual), "github.event_name == 'workflow_dispatch'");
    assert.ok(!/\bauto:/.test(manual));
  });

  it("自動の配りは push だけで、変数に環境が無ければ動かない", () => {
    const auto = j.get("auto") ?? "";
    assert.equal(
      ifOf(auto),
      "github.event_name == 'push' && vars.AUTO_DEPLOY_ENVIRONMENTS != '' && vars.AUTO_DEPLOY_ENVIRONMENTS != '[]'",
    );
    assert.match(auto, /\n {6}auto: true\n?/);
  });

  it("手と自動の配りは 1 列に並ぶ（取り消さない）。何も配らない push は列に入れない", () => {
    const group = /\nconcurrency:\n {2}group: (.*)\n {2}cancel-in-progress: false\n/.exec(
      caller,
    )?.[1];
    assert.equal(
      group,
      "${{ github.event_name == 'push' && (vars.AUTO_DEPLOY_ENVIRONMENTS == '' || vars.AUTO_DEPLOY_ENVIRONMENTS == '[]') && format('deploy-noop-{0}', github.run_id) || 'deploy' }}",
    );
  });

  it("push は main だけ", () => {
    assert.match(caller, /\n {2}push:\n {4}branches: \[main\]\n/);
  });
});
