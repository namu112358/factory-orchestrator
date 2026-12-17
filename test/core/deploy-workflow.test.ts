/**
 * 配りのワークフローの守り。自動の配りは承認の無い環境で動くので、マイグレーションを当てる段と、
 * 当てていないものがあるときの配りが、自動では動かないことを確かめる。
 * 字の形で見る（YAML の読み手を依存に足さないため。段の書き方を変えたら、ここも合わせる）。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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

  it("手の配りは、最初の段で自動の配りの環境を断る", () => {
    const first = steps(j.get("estimate") ?? "")[0] ?? "";
    assert.equal(ifOf(first), "${{ !inputs.auto }}");
    assert.ok(first.includes("vars.AUTO_DEPLOY_ENVIRONMENTS"));
    assert.ok(first.includes("exit 1"));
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

  it("push は main だけ", () => {
    assert.match(caller, /\n {2}push:\n {4}branches: \[main\]\n/);
  });
});
