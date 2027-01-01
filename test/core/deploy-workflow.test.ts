/**
 * 配りのワークフローの守り。Worker の環境は承認なしで動くので、マイグレーションを当てるのは承認のジョブの後だけで、
 * 承認の環境が用意されていなければ止まることを確かめる。
 * 字の形で見る（YAML の読み手を依存に足さないため。段の書き方を変えたら、ここも合わせる）。
 * 名前や印を確かめる段だけは、中のスクリプトを bash で流して確かめる（jq を使う）。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { MARKER } from "../../scripts/deploy-failure.ts";
import { CONSOLE_VALUES } from "../../scripts/render-console-config.ts";
import { renderFile, type WranglerConfig } from "../../scripts/render-wrangler-config.ts";
import { byCodeUnit } from "../../src/flow/core/order.ts";
import { COVERAGE_PROJECT_ID } from "../../src/telemetry/core/coverage.ts";

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const worker = read(".github/workflows/deploy-worker.yml");
const caller = read(".github/workflows/deploy.yml");
const release = read(".github/workflows/release.yml");

/** ジョブ（字下げ 2 の `<名前>:`）ごとの字 */
function jobs(yaml: string): Map<string, string> {
  const body = yaml.slice(yaml.indexOf("\njobs:\n") + "\njobs:\n".length);
  const out = new Map<string, string>();
  for (const part of body.split(/\n(?= {2}[\w-]+:\n)/u)) {
    const name = /^ {2}([\w-]+):/u.exec(part)?.[1];
    if (name !== undefined) out.set(name, part);
  }
  return out;
}

/** 段（`- name:`・`- uses:`・`- run:`）ごとの字 */
const steps = (job: string): string[] => job.split(/\n(?= {6}- (?:name|uses|run): )/u).slice(1);

const ifOf = (text: string): string | undefined => /\n {4,8}if: (.*)/u.exec(`\n${text}`)?.[1];

/** 段の `run: |` の中身（字下げを外す） */
function runOf(step: string): string {
  const lines = step.split("\n");
  const at = lines.findIndex((l) => /^ {8}run: \|$/u.test(l));
  assert.ok(at !== -1, "run: | が無い");
  const body: string[] = [];
  for (const l of lines.slice(at + 1)) {
    if (l.trim() !== "" && !l.startsWith(" ".repeat(10))) break;
    body.push(l.slice(10));
  }
  return body.join("\n");
}

/** GitHub の bash と同じ形（-eo pipefail）で流し、終わりの値・まとめ・出力（GITHUB_OUTPUT）を返す */
function runBash(
  script: string,
  env: Record<string, string>,
  cwd?: string,
): { code: number; stdout: string; summary: string; output: string } {
  const dir = mkdtempSync(join(tmpdir(), "deploy-guard-"));
  const files = { GITHUB_STEP_SUMMARY: join(dir, "summary.md"), GITHUB_OUTPUT: join(dir, "out") };
  const r = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", script], {
    cwd,
    env: { PATH: process.env.PATH ?? "", ...files, ...env },
    encoding: "utf8",
  });
  const readOr = (path: string): string => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return "";
    }
  };
  return {
    code: r.status ?? -1,
    stdout: r.stdout,
    summary: readOr(files.GITHUB_STEP_SUMMARY),
    output: readOr(files.GITHUB_OUTPUT),
  };
}

describe("deploy-worker.yml（1 つの Worker に配る）", () => {
  const j = jobs(worker);
  const all = [...j.values()].flatMap(steps);

  it("マイグレーションを当てる段は 1 つだけで、配るジョブにあり、当てていないものがあるときだけ動く", () => {
    const apply = all.filter((s) => s.includes("d1 migrations apply"));
    assert.equal(apply.length, 1);
    assert.ok(steps(j.get("deploy") ?? "").includes(apply[0] ?? ""));
    assert.equal(ifOf(apply[0] ?? ""), "${{ needs.estimate.outputs.pending != '' }}");
  });

  it("配るジョブは、承認が通ったか、当てるものが無くて承認を飛ばしたときだけ動く", () => {
    const deploy = j.get("deploy") ?? "";
    const header = deploy.slice(0, deploy.indexOf("\n    steps:"));
    assert.match(header, /\n {4}needs: \[estimate, approve\]\n/u);
    assert.equal(
      ifOf(header),
      "${{ !cancelled() && needs.estimate.result == 'success' && (needs.approve.result == 'success' || needs.approve.result == 'skipped') }}",
    );
    assert.ok(deploy.includes("wrangler deploy"));
    const others = [...j.entries()].filter(([name]) => name !== "deploy");
    assert.ok(others.every(([, text]) => !text.includes("wrangler deploy")));
  });

  it("Worker の値は、ダッシュボードの変数を残さず、秘密の値も一緒に配る", () => {
    const commands = worker.split("\n").filter((l) => !l.trim().startsWith("#"));
    assert.ok(!commands.some((l) => l.includes("--keep-vars")));
    assert.ok(all.some((s) => s.includes("--secrets-file")));
    const cleanup = all.find((s) => s.includes("秘密の値のファイルを消す")) ?? "";
    assert.equal(ifOf(cleanup), "always()");
  });

  it("設定のファイルは、環境の Secrets・Variables をまるごと渡して作る（名前を並べない）", () => {
    const renders = all.filter((s) => s.includes("render-wrangler-config.ts"));
    assert.equal(renders.length, 2);
    assert.match(worker, /\n {10}GH_SECRETS: \$\{\{ toJSON\(secrets\) \}\}\n/u);
    assert.match(worker, /\n {10}GH_VARS: \$\{\{ toJSON\(vars\) \}\}\n/u);
    assert.ok(
      renders.every((s) => s.includes("env: &worker-values") || s.includes("env: *worker-values")),
    );
  });

  it("置いた Worker の URL のホストは、Secrets と Variables のどちらに置いても、設定のファイルを作る前に伏せる", () => {
    const reads = worker.match(/WORKER_PUBLIC_URL: \$\{\{.*\}\}/gu) ?? [];
    assert.equal(reads.length, 2);
    for (const r of reads)
      assert.equal(
        r,
        "WORKER_PUBLIC_URL: ${{ secrets.WORKER_VAR_WORKER_PUBLIC_URL || vars.WORKER_VAR_WORKER_PUBLIC_URL }}",
      );
    for (const name of ["estimate", "deploy"]) {
      const names = steps(j.get(name) ?? "").map((s) => /- name: (.*)/u.exec(s)?.[1] ?? "");
      const mask = names.indexOf("Worker の URL のホストをログで伏せる");
      assert.ok(mask !== -1 && mask < names.indexOf("配りの設定のファイルを作る"), name);
    }
  });

  it("配りの出力の束ねの表に、変数の値（長い値の頭も）を出さない", () => {
    const deploy = all.find((s) => s.includes("- name: 配る\n")) ?? "";
    const filter = /\| (sed -E .*)$/mu.exec(runOf(deploy))?.[1];
    assert.ok(filter !== undefined);
    // wrangler 4 の --dry-run の出力の形（値は作り物）
    const table = [
      "Your Worker has access to the following bindings:",
      "Binding                                                      Resource",
      'env.SLACK_USERS ("{"octocat":"U0123ABCD","alice":"U0456...")      Environment Variable',
      'env.SLACK_DIGEST_CHANNEL ("C0123ABCD")                            Environment Variable',
      'env.ROUTINE_FIRE_URL ("https://example.invalid/v1/routines/t...")  Environment Variable',
      'env.NOTE ("a (b) "c")")                                            Environment Variable',
      "env.DB (example-db)                                               D1 Database",
    ].join("\n");
    const r = runBash(`printf '%s\\n' "$TABLE" | ${filter}`, { TABLE: table });
    assert.equal(r.code, 0);
    for (const value of ["octocat", "U0123ABCD", "C0123ABCD", "example.invalid", "a (b)"])
      assert.ok(!r.stdout.includes(value), value);
    for (const name of ["SLACK_USERS", "SLACK_DIGEST_CHANNEL", "ROUTINE_FIRE_URL", "NOTE"])
      assert.match(r.stdout, new RegExp(`^env\\.${name} \\(<…>\\) +Environment Variable$`, "mu"));
    assert.match(r.stdout, /^env\.DB \(example-db\)/mu);
  });

  describe("置き場の一覧（Cloudflare にだけある値を確かめる段）", () => {
    const estimate = steps(j.get("estimate") ?? "");
    const nameOf = (step: string) => /- name: (.*)/u.exec(step)?.[1] ?? "";
    const render = estimate.find((s) => nameOf(s) === "配りの設定のファイルを作る") ?? "";
    const check = estimate.find((s) => nameOf(s) === "Cloudflare にだけある値を確かめる") ?? "";
    const script = runOf(check);

    /** 偽の curl（Cloudflare の答え）と、render が書いた名前のファイルで段を流す */
    const runCheck = (
      renderOutcome: string,
      names: object | undefined,
      env: Record<string, string> = {},
    ) => {
      const dir = mkdtempSync(join(tmpdir(), "deploy-places-"));
      const curl = join(dir, "curl");
      writeFileSync(
        curl,
        [
          "#!/bin/sh",
          'out=""',
          'while [ $# -gt 0 ]; do if [ "$1" = "-o" ]; then out="$2"; shift; fi; shift; done',
          `echo '{"result":{"bindings":[{"name":"FIRE_LIMIT","type":"plain_text"},{"name":"ROUTINE_FIRE_PORTS_example-user","type":"secret_text"}]}}' > "$out"`,
          "printf 200",
        ].join("\n"),
      );
      chmodSync(curl, 0o755);
      if (names !== undefined) writeFileSync(join(dir, "worker-names.json"), JSON.stringify(names));
      return runBash(script, {
        PATH: `${dir}:${process.env.PATH ?? ""}`,
        RUNNER_TEMP: dir,
        RENDER: renderOutcome,
        CLOUDFLARE_API_TOKEN: "t",
        CLOUDFLARE_ACCOUNT_ID: "a",
        WORKER_NAME: "w",
        ...env,
      });
    };
    const names = {
      vars: ["DIRECTOR_MODE", "GIT_SHA"],
      secrets: [],
      fromSecrets: [],
      fromVariables: ["DIRECTOR_MODE"],
      requiredVars: ["DIRECTOR_MODE", "GITHUB_REPOSITORY"],
    };

    it("設定のファイルを作る段の後に、作る段が値の誤りで止まっても動く", () => {
      assert.ok(estimate.indexOf(render) < estimate.indexOf(check));
      assert.match(render, /\n {8}id: render\n/u);
      assert.match(render, /--names-out "\$RUNNER_TEMP\/worker-names\.json"/u);
      assert.equal(
        ifOf(check),
        "${{ !cancelled() && (steps.render.outcome == 'success' || steps.render.outcome == 'failure') }}",
      );
      assert.match(check, /\n {10}RENDER: \$\{\{ steps\.render\.outcome \}\}\n/u);
      // この段より後の段は、ジョブが落ちていれば動かない（既定の success()）
      for (const later of estimate.slice(estimate.indexOf(check) + 1))
        assert.equal(ifOf(later), undefined, nameOf(later));
    });

    it("作る段が止まったときは、一覧をまとめに出して止める（突き合わせの報告は出さない）", () => {
      const r = runCheck("failure", names);
      assert.equal(r.code, 1);
      assert.match(r.summary, /配りの設定を作れなかった。当てずに止めた。/u);
      assert.match(r.summary, /### 置き場の一覧/u);
      assert.match(
        r.summary,
        /\| `WORKER_VAR_GITHUB_REPOSITORY` \| Variables（Secrets でも通る） \| 変数 \| 必ず（配りが要る） \| 無い \|/u,
      );
      assert.match(r.summary, /\| `WORKER_VAR_FIRE_LIMIT` \|.*\| Cloudflare \|/u);
      assert.ok(!r.summary.includes("GitHub の環境から配る:"));
      assert.ok(!r.summary.includes("example-user"));
    });

    it("Cloudflare の口座か Worker の名前が無ければ、Cloudflare を読まずに一覧だけを出して止める", () => {
      for (const missing of ["CLOUDFLARE_ACCOUNT_ID", "WORKER_NAME"]) {
        const r = runCheck("failure", names, { [missing]: "" });
        assert.equal(r.code, 1, missing);
        assert.match(r.summary, /Worker の今の設定は読んでいない/u, missing);
        assert.ok(!r.summary.includes("Worker はまだ無い"), missing);
        assert.match(r.summary, /### 置き場の一覧/u, missing);
        // 偽の curl が呼ばれていれば、Cloudflare にだけある名前が一覧に出る
        assert.ok(!/\| `WORKER_VAR_FIRE_LIMIT` \|.*\| Cloudflare \|/u.test(r.summary), missing);
      }
      // 作る段が通ったと言っても、どちらかが無ければ止める
      assert.equal(runCheck("success", names, { WORKER_NAME: "" }).code, 1);
    });

    it("Worker の名前は、作る段と同じ順（Secrets・Variables・環境の名前）で決める", () => {
      assert.ok(
        check.includes(
          "WORKER_NAME: ${{ secrets.WORKER_NAME || vars.WORKER_NAME || inputs.target }}",
        ),
      );
    });

    it("WORKER_NAME が無いときだけ、Worker の名前が環境の名前だとまとめに出す", () => {
      for (const given of ["true", "false"]) {
        const { summary } = runCheck("success", names, { WORKER_NAME_GIVEN: given });
        assert.equal(/Worker の名前は、環境の名前/u.test(summary), given === "false");
      }
    });

    it("作る段が名前を書けずに止まったときも、止める", () => {
      const r = runCheck("failure", undefined);
      assert.equal(r.code, 1);
      assert.match(r.summary, /配りの設定を作れなかった/u);
    });

    it("作る段が通ったときは、突き合わせの報告の後に一覧を出す", () => {
      const r = runCheck("success", {
        ...names,
        secrets: [
          "GITHUB_WEBHOOK_SECRET",
          "SIGNAL_KEY",
          "STATE_READ_KEY",
          "ROUTINE_CLAIM_KEY",
          "GITHUB_WRITE_TOKEN",
        ],
      });
      assert.equal(r.code, 2); // FIRE_LIMIT が Cloudflare にだけある
      const report = r.summary.indexOf("GitHub の環境から配る:");
      assert.ok(report !== -1 && report < r.summary.indexOf("### 置き場の一覧"));
      assert.ok(r.summary.indexOf("### 置き場の一覧") < r.summary.indexOf("**当てずに止めた。**"));
    });
  });

  it("Cloudflare にだけある値の確かめは、マイグレーションの前に流れる", () => {
    const names = steps(j.get("estimate") ?? "").map((s) => /- name: (.*)/u.exec(s)?.[1] ?? "");
    const check = names.indexOf("Cloudflare にだけある値を確かめる");
    assert.ok(check !== -1);
    assert.ok(check < names.indexOf("当てていないマイグレーションを出す"));
  });
});

describe("deploy-worker.yml（タグを付ける段）", () => {
  const j = jobs(worker);
  const all = [...j.values()].flatMap(steps);
  it("タグは、/health を確かめた後に付ける（配りの成否を変えない順）", () => {
    const names = steps(j.get("deploy") ?? "").map((s) => /- name: (.*)/u.exec(s)?.[1] ?? "");
    assert.equal(names.at(-1), "配った物にタグを付ける");
    assert.equal(all.filter((s) => s.includes("tag-resources.ts")).length, 1);
  });
});

describe("deploy-worker.yml（/health の version を確かめる段）", () => {
  const all = [...jobs(worker).values()].flatMap(steps);
  const step = all.find((s) => s.includes("- name: /health の version を確かめる")) ?? "";
  /** 偽の curl（呼ばれた URL を残し、version を返す）と、作った設定のファイルで段を流す */
  const runHealth = (config: string | undefined) => {
    const dir = mkdtempSync(join(tmpdir(), "deploy-health-"));
    const asked = join(dir, "asked");
    writeFileSync(
      join(dir, "curl"),
      `#!/bin/sh\nfor a in "$@"; do last="$a"; done\necho "$last" >> "${asked}"\necho '{"version":"abc1234","mode":"shadow"}'\n`,
    );
    chmodSync(join(dir, "curl"), 0o755);
    const path = join(dir, "wrangler.deploy.local.jsonc");
    if (config !== undefined) writeFileSync(path, config);
    const r = runBash(runOf(step), {
      PATH: `${dir}:${process.env.PATH ?? ""}`,
      CONFIG: path,
      SHA: "abc1234",
    });
    return { ...r, asked: existsSync(asked) ? readFileSync(asked, "utf8").trim() : "" };
  };

  it("Worker の URL は、配った設定のファイルから読む（置いた値でも、組み立てた値でも）", () => {
    assert.ok(!step.includes("secrets."));
    const config = {
      vars: { WORKER_PUBLIC_URL: "https://factory-example-app.example-sub.workers.dev/" },
    };
    const r = runHealth(renderFile(config as unknown as WranglerConfig));
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.asked, "https://factory-example-app.example-sub.workers.dev/health");
    assert.match(r.summary, /version が合った/u);
  });

  it("設定のファイルに URL が無ければ、読まずに止まる", () => {
    const r = runHealth(renderFile({ vars: {} } as unknown as WranglerConfig));
    assert.equal(r.code, 1);
    assert.equal(r.asked, "");
    assert.equal(runHealth(undefined).code, 1);
  });
});

describe("deploy-worker.yml（実行時カバレッジ）", () => {
  const deploy = steps(jobs(worker).get("deploy") ?? "");
  const names = deploy.map((s) => /- name: (.*)/u.exec(s)?.[1] ?? "");
  const named = (name: string): string => deploy[names.indexOf(name)] ?? "";
  const at = (name: string): number => {
    const i = names.indexOf(name);
    assert.ok(i !== -1, `${name} の段が無い`);
    return i;
  };
  const INVENTORY = "関数の一覧を Fallow Cloud に送る";
  const INSTRUMENT = "src に実行時カバレッジの計数を付ける";
  const RESTORE = "src の計数を外す";
  const SOURCE_MAPS = "source map を Fallow Cloud に送る";
  const REGISTER = "配りを Fallow Cloud に知らせる";
  const ACTIVATION = "実行時カバレッジが届いたかを確かめる";
  const DECIDE = "実行時カバレッジを送るかを決める";

  it("Fallow Cloud のプロジェクトは、beacon の projectId と同じ", () => {
    assert.match(worker, new RegExp(`\\n {6}FALLOW_PROJECT_ID: ${COVERAGE_PROJECT_ID}\\n`, "u"));
  });

  it("Fallow Cloud の段は、2 つの鍵がそろったときだけ動く", () => {
    for (const name of [INVENTORY, INSTRUMENT, RESTORE, SOURCE_MAPS, REGISTER, ACTIVATION])
      assert.equal(ifOf(named(name)), "steps.coverage.outputs.on == 'true'", name);
  });

  it("/health の version・beacon の commit・Fallow Cloud に送るものは、同じ 40 桁の SHA を使う", () => {
    assert.match(named("配る commit を決める"), /echo "sha=\$\(git rev-parse HEAD\)"/u);
    for (const name of [
      "配る",
      "/health の version を確かめる",
      INVENTORY,
      SOURCE_MAPS,
      REGISTER,
      ACTIVATION,
    ])
      assert.match(named(name), /\n {10}SHA: \$\{\{ steps\.commit\.outputs\.sha \}\}\n/u, name);
    assert.match(named("配る"), /--var "GIT_SHA:\$SHA"/u);
    assert.ok(!worker.includes("--short"));
  });

  it("計数はマイグレーションと配りの前に付けて、配った後に外す。一覧（配りも登録される）・登録・確かめは /health の後", () => {
    assert.ok(at(DECIDE) < at(INSTRUMENT));
    assert.ok(at(INSTRUMENT) < at("マイグレーションを当てる（estimate で見積もったものだけ）"));
    assert.ok(at("配る") < at(RESTORE));
    assert.match(named(RESTORE), /run: git checkout -- src\n/u);
    assert.ok(at(RESTORE) < at(SOURCE_MAPS));
    assert.ok(at(SOURCE_MAPS) < at("/health の version を確かめる"));
    assert.ok(at("/health の version を確かめる") < at(INVENTORY));
    assert.ok(at(INVENTORY) < at(REGISTER));
    assert.ok(at(REGISTER) < at(ACTIVATION));
    assert.match(named("配る"), /--outdir dist/u);
    assert.match(named(SOURCE_MAPS), /--dir dist/u);
  });

  it("束ねに入る npm パッケージは、配る前に拾い、拾えたときだけ Worker に渡す。拾えなくても配りは止めない", () => {
    const PACKAGES = "束ねに入る npm パッケージを拾う";
    assert.ok(at(INSTRUMENT) < at(PACKAGES) && at(PACKAGES) < at("配る"));
    assert.equal(ifOf(named(PACKAGES)), "steps.coverage.outputs.on == 'true'");
    assert.match(named(PACKAGES), /\n {8}continue-on-error: true\n/u);
    // wrangler は束ねの表に変数の値を出すので、配らない束ねの出力はログに残さない
    assert.match(named(PACKAGES), /wrangler deploy --dry-run .* > \/dev\/null 2>&1\n/u);
    assert.match(named("配る"), /\n {10}PACKAGES: \$\{\{ steps\.packages\.outputs\.list \}\}\n/u);

    const pass = /\n(packages=\(\)\nif .*\n.*\nfi)\n/u.exec(runOf(named("配る")))?.[1] ?? "";
    const shown = (list: string) =>
      runBash(`${pass}\nprintf '%s\\n' "\${packages[@]}"`, { PACKAGES: list }).stdout.trim();
    assert.equal(shown("a,@b/c"), "--var\nBUNDLED_PACKAGES:a,@b/c");
    assert.equal(shown(""), "");
  });

  it("一覧は計数を付けた src だけ（スクリプト・テストの関数を「呼ばれない」に並べない）", () => {
    assert.match(named(INVENTORY), /--include-paths 'src\/\*\*'\n/u);
  });

  it("一覧に、呼び出し元の辺を付ける（Fallow Cloud がルートの数と突き合わせる）", () => {
    assert.match(named(INVENTORY), / upload-inventory .* --with-callers /u);
  });

  it("Fallow Cloud が落ちていても配りは止めない。計数を付けられないときだけ止める", () => {
    for (const name of [INVENTORY, SOURCE_MAPS, REGISTER])
      assert.match(named(name), /\n {8}continue-on-error: true\n/u, name);
    assert.doesNotMatch(named(INSTRUMENT), /continue-on-error/u);
  });

  it("全部の鍵は、使う段の環境変数にだけ渡す（Worker に配る値には入れない）", () => {
    const users = deploy.filter((s) => s.includes("secrets.FALLOW_API_KEY }}"));
    assert.deepEqual(
      users.map((s) => /- name: (.*)/u.exec(s)?.[1]),
      [SOURCE_MAPS, INVENTORY, REGISTER, ACTIVATION],
    );
  });

  describe("送るかを決める段", () => {
    const decide = (beacon: string, fallow: string) =>
      runBash(runOf(named(DECIDE)), { BEACON_KEY: beacon, FALLOW_KEY: fallow });

    it("2 つの鍵がそろえば送る", () => {
      const r = decide("true", "true");
      assert.equal(r.code, 0);
      assert.equal(r.output, "on=true\n");
      assert.equal(r.summary, "");
    });

    it("片方だけなら、計数を付けずに配り、まとめに出す", () => {
      for (const [beacon, fallow] of [
        ["true", "false"],
        ["false", "true"],
      ] as const) {
        const r = decide(beacon, fallow);
        assert.equal(r.code, 0);
        assert.equal(r.output, "on=false\n");
        assert.match(r.summary, /片方しか無い/u);
      }
    });

    it("どちらも無ければ、何も出さずに送らない", () => {
      const r = decide("false", "false");
      assert.equal(r.code, 0);
      assert.equal(r.output, "on=false\n");
      assert.equal(r.summary, "");
    });
  });

  describe("届いたかを確かめる段", () => {
    /** 偽の curl（呼ばれた URL を残し、答えを返す）と、待たない sleep で段を流す */
    const check = (answer: string | null) => {
      const dir = mkdtempSync(join(tmpdir(), "deploy-activation-"));
      const asked = join(dir, "asked");
      const reply = answer === null ? "exit 22" : `cat <<'JSON'\n${answer}\nJSON`;
      writeFileSync(
        join(dir, "curl"),
        `#!/bin/sh\nfor a in "$@"; do last="$a"; done\necho "$last" >> "${asked}"\n${reply}\n`,
      );
      writeFileSync(join(dir, "sleep"), "#!/bin/sh\nexit 0\n");
      chmodSync(join(dir, "curl"), 0o755);
      chmodSync(join(dir, "sleep"), 0o755);
      const r = runBash(runOf(named(ACTIVATION)), {
        PATH: `${dir}:${process.env.PATH ?? ""}`,
        FALLOW_API_KEY: "test-fallow-key",
        FALLOW_PROJECT_ID: "example-owner/example-app",
        SHA: "0123456789abcdef0123456789abcdef01234567",
      });
      return { ...r, asked: readFileSync(asked, "utf8").trim().split("\n") };
    };

    it("complete なら 1 回で終わり、揃ったとまとめに出す。プロジェクトは URL の形に直して聞く", () => {
      const r = check('{"complete":true}');
      assert.equal(r.code, 0);
      assert.deepEqual(r.asked, [
        "https://api.fallow.cloud/v1/repos/example-owner%2Fexample-app/activation?sha=0123456789abcdef0123456789abcdef01234567",
      ]);
      assert.match(r.summary, /揃った（complete）/u);
    });

    it("揃わなければ 6 回まで読み、残りの答えをまとめに出して 0 で終わる", () => {
      const r = check('{"complete":false,"steps":{"runtime":false}}');
      assert.equal(r.code, 0);
      assert.equal(r.asked.length, 6);
      assert.match(r.summary, /まだ揃っていない/u);
      assert.match(r.summary, /"runtime": false/u);
      assert.match(r.stdout, /::warning::/u);
    });

    it("確かめの口に届かなくても、0 で終わる", () => {
      const r = check(null);
      assert.equal(r.code, 0);
      assert.match(r.summary, /答えを読めなかった/u);
    });
  });
});

describe("deploy-worker.yml（承認のジョブ）", () => {
  const approve = jobs(worker).get("approve") ?? "";
  const script = runOf(steps(approve)[0] ?? "");

  it("当てていないマイグレーションがあるときだけ、値を持たない承認の環境で待つ", () => {
    const header = approve.slice(0, approve.indexOf("\n    steps:"));
    assert.equal(ifOf(header), "needs.estimate.outputs.pending != ''");
    assert.match(header, /\n {4}environment: deploy-approval$/u);
    assert.ok(!approve.includes("secrets."));
  });

  it("印の無い承認の環境（GitHub が保護なしで作ったものなど）では止まる", () => {
    const r = runBash(script, { MARK: "", PENDING: "0026_x.sql" });
    assert.equal(r.code, 1);
    assert.match(r.summary, /印[^印]*が無いので、当てずに止めた/u);
    assert.equal(runBash(script, { MARK: "1", PENDING: "0026_x.sql" }).code, 1);
    assert.equal(runBash(script, { MARK: "true", PENDING: "0026_x.sql" }).code, 0);
  });
});

describe("deploy-worker.yml（当てていないマイグレーションを出す段）", () => {
  const script = runOf(
    steps(jobs(worker).get("estimate") ?? "").find((s) => s.includes("\n        id: pending\n")) ??
      "",
  );
  const known = readdirSync(new URL("../../migrations/", import.meta.url))
    .filter((f) => f.endsWith(".sql"))
    .sort(byCodeUnit)
    .slice(-2);
  /** wrangler の代わりに、決めた答えと終わりの値を返す */
  const run = (answer: string, code = 0, cwd?: string) => {
    const dir = mkdtempSync(join(tmpdir(), "deploy-pending-"));
    writeFileSync(join(dir, "answer"), answer);
    writeFileSync(join(dir, "pnpm"), `#!/bin/sh\ncat "${dir}/answer"\nexit ${code}\n`);
    chmodSync(join(dir, "pnpm"), 0o755);
    return runBash(
      script,
      { PATH: `${dir}:${process.env.PATH ?? ""}`, CONFIG: "wrangler.deploy.local.jsonc" },
      cwd,
    );
  };

  it("4 桁と 14 桁が混ざっても、どの名前も欠けずに、当たる順に渡す", () => {
    const files = [
      "0088_a.sql",
      "0089_b.sql",
      "20270101084500_c.sql",
      "20270101084501_a.sql",
      "20270102000000_b_2.sql",
    ];
    const cwd = mkdtempSync(join(tmpdir(), "deploy-mixed-"));
    mkdirSync(join(cwd, "migrations"));
    for (const f of files) writeFileSync(join(cwd, "migrations", f), "");
    const table = files.toReversed().map((f) => `│ ${f} │`);
    const r = run(`Migrations to be applied:\n${table.join("\n")}\n`, 0, cwd);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.output, `pending=${files.join(" ")}\n`);
  });

  it("当てていないものがあれば名前を渡し（承認のジョブが動く）、無いと答えたときだけ空にする", () => {
    const listed = run(`Migrations to be applied:\n${known.map((f) => `│ ${f} │`).join("\n")}\n`);
    assert.equal(listed.code, 0, listed.stdout);
    assert.equal(listed.output, `pending=${known.join(" ")}\n`);
    assert.equal(run("✅ No migrations to apply!\n").output, "pending=\n");
  });

  it("一覧を取れない・答えの形が違う・名前を拾えないときは、空とせずに止まる", () => {
    for (const r of [
      run("No migrations to apply", 1),
      run("知らない答え"),
      run("Migrations to be applied:\n│ 9999_unknown.sql │\n"),
    ]) {
      assert.equal(r.code, 1, r.stdout);
      assert.equal(r.output, "");
    }
  });
});

describe("deploy-worker.yml（書き込みの行数を見積もる段）", () => {
  const script = runOf(
    steps(jobs(worker).get("estimate") ?? "").find((s) => s.includes("書き込みの行数を見積もる")) ??
      "",
  );
  /** wrangler の代わり。呼ばれた印を残し、行の無い答えを返す */
  const run = (pending: string) => {
    const dir = mkdtempSync(join(tmpdir(), "deploy-estimate-"));
    const called = join(dir, "called");
    writeFileSync(join(dir, "pnpm"), `#!/bin/sh\necho x >> "${called}"\necho '[]'\n`);
    chmodSync(join(dir, "pnpm"), 0o755);
    const r = runBash(script, {
      PATH: `${dir}:${process.env.PATH ?? ""}`,
      RUNNER_TEMP: dir,
      CONFIG: "wrangler.deploy.local.jsonc",
      PENDING: pending,
      REMAINING: "",
    });
    return { ...r, asked: existsSync(called) };
  };
  const files = readdirSync(new URL("../../migrations/", import.meta.url)).sort(byCodeUnit);

  it("空の D1（最初のマイグレーションから当てる）では、まだ無い表の行数を問い合わせずに見積もる", () => {
    const r = run(files.join(" "));
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.asked, false);
    assert.match(r.summary, /空の D1/u);
    assert.match(r.summary, /見積もりは残りに収まる/u);
  });

  it("当てたものがある D1 では、表の行数を問い合わせる", () => {
    const r = run(files.at(-1) ?? "");
    assert.equal(r.asked, true);
    assert.doesNotMatch(r.summary, /空の D1/u);
  });
});

describe("deploy.yml（起動のしかた）", () => {
  const j = jobs(caller);
  const pick = runOf(steps(j.get("targets") ?? "")[0] ?? "");
  const run = (env: Record<string, string>) => runBash(pick, { ONLY: "", ...env });
  const listOf = (output: string) => /^list=(.*)$/mu.exec(output)?.[1];

  it("並べた全 Worker に配る。手の起動では、並んだ名前の 1 つに絞れる", () => {
    const all = '["w-main", "w-second"]';
    assert.equal(listOf(run({ ALL: all, EVENT: "push" }).output), '["w-main","w-second"]');
    assert.equal(
      listOf(run({ ALL: all, EVENT: "workflow_dispatch", ONLY: "w-second" }).output),
      '["w-second"]',
    );
  });

  it("並んでいない名前・形の違う変数では止まる", () => {
    const r = run({ ALL: '["w-main"]', EVENT: "workflow_dispatch", ONLY: "w-other" });
    assert.equal(r.code, 1);
    assert.match(r.summary, /DEPLOY_ENVIRONMENTS に無い/u);
    for (const all of ["not json", '"w-main"', "[1]", '["a b"]'])
      assert.equal(run({ ALL: all, EVENT: "push" }).code, 1, all);
  });

  // 呼ばれたときの github.event_name は、呼んだ実行の出来事（push）になる
  it("変数が無ければ、版の実行からの呼び出しでは何も配らずに終わり、手の起動では止まる", () => {
    for (const all of ["", "[]"]) {
      const push = run({ ALL: all, EVENT: "push" });
      assert.equal(push.code, 0);
      assert.equal(listOf(push.output), "[]");
      assert.equal(run({ ALL: all, EVENT: "workflow_dispatch" }).code, 1);
    }
  });

  it("配るジョブは、選んだ環境を 1 つずつ順に、止まっても続けて配る", () => {
    const deploy = j.get("deploy") ?? "";
    // 渡さないと、Worker の環境の Secrets が呼ばれる側に届かない
    assert.match(deploy, /\n {4}secrets: inherit\n/u);
    assert.equal(ifOf(deploy), "needs.targets.outputs.list != '[]'");
    assert.match(deploy, /\n {6}fail-fast: false\n/u);
    assert.match(deploy, /\n {6}max-parallel: 1\n/u);
    assert.match(deploy, /\n {8}target: \$\{\{ fromJSON\(needs\.targets\.outputs\.list\) \}\}\n/u);
  });

  it("配りは 1 列に並ぶ（取り消さない）。何も配らない呼び出しは列に入れない", () => {
    const group = /\nconcurrency:\n {2}group: (.*)\n {2}cancel-in-progress: false\n/u.exec(
      caller,
    )?.[1];
    assert.equal(
      group,
      "${{ github.event_name != 'workflow_dispatch' && (vars.DEPLOY_ENVIRONMENTS == '' || vars.DEPLOY_ENVIRONMENTS == '[]') && format('deploy-noop-{0}', github.run_id) || 'deploy' }}",
    );
  });

  it("push では動かない。版の実行からの呼び出しと手の起動で動く", () => {
    const on = caller.slice(caller.indexOf("\non:\n"), caller.indexOf("\npermissions:\n"));
    assert.deepEqual(
      [...on.matchAll(/^ {2}([\w-]+):/gmu)].map((m) => m[1]),
      ["workflow_call", "workflow_dispatch"],
    );
  });
});

describe("deploy.yml（管理画面の Worker）", () => {
  const consoleJob = jobs(caller).get("console") ?? "";
  const called = read(".github/workflows/deploy-console.yml");

  it("本体の Worker の後に、環境の名前を置いたときだけ配る。本体の Worker の配りが止まった・1 つに絞った起動では配らない", () => {
    assert.match(consoleJob, /\n {4}needs: deploy\n/u);
    assert.equal(
      ifOf(consoleJob),
      "${{ !cancelled() && needs.deploy.result == 'success' && vars.CONSOLE_ENVIRONMENT != '' && inputs.only == '' }}",
    );
    assert.match(consoleJob, /\n {4}secrets: inherit\n/u);
    assert.match(consoleJob, /\n {4}uses: \.\/\.github\/workflows\/deploy-console\.yml\n/u);
  });

  it("管理画面の配りは、マイグレーションを当てず、値を秘密の値のファイルで渡して消す", () => {
    const commands = called.split("\n").filter((l) => !l.trim().startsWith("#"));
    assert.ok(!commands.some((l) => l.includes("migrations apply")));
    assert.ok(
      commands.some((l) => l.includes('--secrets-file "$RUNNER_TEMP/console-secrets.json"')),
    );
    const built = called.indexOf("run: pnpm run build:console");
    assert.ok(built !== -1, "組み立ての段がある");
    assert.ok(
      built < called.indexOf("wrangler deploy -c console/"),
      "値を差し込んだ設定で組み立ててから配る",
    );
    assert.match(called, /if: always\(\)\n {8}run: rm -f "\$RUNNER_TEMP\/console-secrets\.json"/u);
    assert.deepEqual(
      [...called.matchAll(/^ {2}([\w-]+):$/gmu)].map((m) => m[1]).filter((n) => n !== "run"),
      ["workflow_call", "console"],
    );
  });

  it("管理画面の配りは、Secrets をまるごと渡さず、管理画面の値の名前だけを、同じ名前の Secret から渡す", () => {
    assert.ok(!called.includes("toJSON(secrets)"));
    const passed = [...called.matchAll(/^ {10}(\w+): \$\{\{ secrets\.(\w+) \}\}$/gmu)];
    assert.ok(passed.every((m) => m[1] === m[2]));
    assert.deepEqual(
      passed.map((m) => m[1] ?? "").filter((n) => n.startsWith("CONSOLE_SECRET_")),
      [...CONSOLE_VALUES.required, ...CONSOLE_VALUES.optional].map((n) => `CONSOLE_SECRET_${n}`),
    );
  });
});

describe("配りが落ちたとき（deploy.yml の report と deploy-fixed.yml）", () => {
  const fixed = read(".github/workflows/deploy-fixed.yml");

  it("どのジョブが落ちても Issue を作り、Issue を書けるのはそのジョブだけ。環境の値は読まない", () => {
    const report = jobs(caller).get("report") ?? "";
    assert.equal(ifOf(report), "failure()");
    const others = [...jobs(caller).keys()].filter((name) => name !== "report");
    assert.ok(report.includes(`\n    needs: [${others.join(", ")}]\n`));
    assert.ok(!report.includes("environment:"));
    assert.equal([caller, worker].join("\n").match(/issues: write/gu)?.length, 1);
  });

  it("直って閉じた、配りの Issue だけに、持ち主への頼みを 1 つ書く", () => {
    assert.ok(fixed.includes("github.event.issue.state_reason == 'completed'"));
    assert.ok(fixed.includes("github.event.issue.user.login == 'github-actions[bot]'"));
    assert.ok(fixed.includes(`contains(github.event.issue.body, '${MARKER}')`));
    const dir = mkdtempSync(join(tmpdir(), "deploy-fixed-"));
    writeFileSync(join(dir, "gh"), '#!/bin/sh\nprintf "%s\\n" "$@"\n');
    chmodSync(join(dir, "gh"), 0o755);
    const ask = runBash(runOf(steps(jobs(fixed).get("ask") ?? "")[0] ?? ""), {
      PATH: `${dir}:${process.env.PATH ?? ""}`,
      GITHUB_SERVER_URL: "https://github.com",
      GITHUB_REPOSITORY: "o/r",
      ISSUE: "7",
      OWNER: "o",
    });
    assert.equal(ask.code, 0);
    assert.match(ask.stdout, /\nrepos\/o\/r\/issues\/7\/comments\n/u);
    assert.match(ask.stdout, /\nbody=@o この Issue が閉じました/u);
    assert.ok(ask.stdout.includes("`@mergifyio queue`"));
  });
});

describe("release.yml（版を作ったときに配る）", () => {
  const j = jobs(release);

  it("main への push で release-please を、固定した版で動かす", () => {
    assert.match(release, /\non:\n {2}push:\n {4}branches: \[main\]\n\n/u);
    const job = j.get("release-please") ?? "";
    assert.match(
      job,
      /\n {6}- uses: googleapis\/release-please-action@[0-9a-f]{40} # v\d+\.\d+\.\d+\n/u,
    );
    assert.match(job, /\n {6}contents: write\n {6}issues: write\n {6}pull-requests: write\n/u);
    assert.match(
      job,
      /\n {6}release_created: \$\{\{ steps\.release\.outputs\.release_created \}\}\n/u,
    );
  });

  it("release-please-action は、版の PR の本文に `closes` と書かない v5.0.3 以上にする", () => {
    const version = /release-please-action@[0-9a-f]{40} # v(\d+)\.(\d+)\.(\d+)\n/u.exec(release);
    const [major = 0, minor = 0, patch = 0] = (version ?? []).slice(1).map(Number);
    assert.ok(
      major > 5 || (major === 5 && (minor > 0 || patch >= 3)),
      `v${major}.${minor}.${patch} は、版の PR のマージで、仕事の残っている Issue を閉じる`,
    );
  });

  it("Release ができたときだけ、deploy.yml を Secrets ごと呼ぶ", () => {
    const deploy = j.get("deploy") ?? "";
    assert.equal(ifOf(deploy), "needs.release-please.outputs.release_created == 'true'");
    assert.match(deploy, /\n {4}uses: \.\/\.github\/workflows\/deploy\.yml\n/u);
    // 渡さないと、Worker の環境の Secrets が deploy-worker.yml に届かない
    assert.match(deploy, /\n {4}secrets: inherit\n/u);
    // 足りないと、落ちた配りの Issue を作れないだけでなく、deploy.yml の呼び出しごと始まらない
    assert.match(
      deploy,
      /\n {4}permissions:\n {6}actions: read\n {6}contents: read\n {6}issues: write\n {4}uses:/u,
    );
    // 呼ぶのはこのジョブだけ
    assert.equal(release.match(/workflows\/deploy\.yml/gu)?.length, 1);
  });

  it("配る前に見る一覧は、版を作らなかった push でだけ書き、配りはそれを待たない", () => {
    const list = j.get("review-list") ?? "";
    assert.equal(ifOf(list), "needs.release-please.outputs.release_created != 'true'");
    assert.match(
      list,
      /\n {4}permissions:\n(?: {6}#.*\n)* {6}checks: read\n {6}contents: read\n {6}issues: write\n {6}pull-requests: write\n/u,
    );
    // チェックを読めるのは、一覧のジョブだけ
    assert.equal(release.match(/checks: /gu)?.length, 1);
    assert.match(j.get("deploy") ?? "", /\n {4}needs: release-please\n/u);
  });

  it("配る前に見る一覧は、取り消せるかを試せるように、履歴を全部取る", () => {
    const checkout = steps(j.get("review-list") ?? "")[0] ?? "";
    assert.match(checkout, /uses: actions\/checkout@/u);
    assert.match(checkout, /\n {10}fetch-depth: 0\n/u);
  });

  it("版を作ったときだけ、Release の本文を機能ごとに括り直す。失敗しても配りを止めない", () => {
    const job = j.get("release-please") ?? "";
    const added = steps(job).slice(1);
    assert.equal(added.length, 3);
    for (const step of added) {
      assert.equal(ifOf(step), "steps.release.outputs.release_created == 'true'");
      assert.match(step, /\n {8}continue-on-error: true\n/u);
    }
    assert.match(added[0]!, /\n {10}persist-credentials: false$/u);
    const rewrite = added[2]!;
    assert.match(rewrite, /\n {10}TAG_NAME: \$\{\{ steps\.release\.outputs\.tag_name \}\}\n/u);
    assert.match(rewrite, /\n {10}RELEASE_BODY: \$\{\{ steps\.release\.outputs\.body \}\}\n/u);
    const script = runOf(rewrite);
    // 式の値は env で渡し、run の字に埋め込まない
    assert.ok(!script.includes("${{"));
    assert.match(script, /scripts\/release-notes\.ts > "\$RUNNER_TEMP\/release-notes\.md"\n/u);
    assert.match(
      script,
      /gh release edit "\$TAG_NAME" .*--notes-file "\$RUNNER_TEMP\/release-notes\.md"/u,
    );
  });

  it("配りの列（deploy）は、呼ばれる deploy.yml の側だけに置く（同じ group を両方に置くと行き詰まる）", () => {
    assert.ok(!/group: .*deploy/u.test(release));
    assert.ok(!/\nconcurrency:/u.test(release));
  });
});
