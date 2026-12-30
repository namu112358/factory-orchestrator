// node:test のコマンドが --import で読む見張り。テストの動かすフックが、流した人の FACTORY_ の値で本物の Worker に聞くのを止める。
// フックは通信の失敗を飲み込んで通すので、断るだけではテストが落ちない。断った問い合わせをファイルに書き、最初のプロセスの終わりに落とす。
// `node --test` の親は --import を読まずにテストへ渡すので、最初のプロセスは、テストのファイルごとのプロセスになる。
// 子のプロセスの全部で動くので、型を外す手間と警告の要らない .mjs で書く。

import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

/** 最初のプロセスが作り、子が引き継ぐ、断った問い合わせの記録 */
const LOG = "TEST_FETCH_GUARD_LOG";
/** 子が引き継ぐ、ここまでに動いたファイルの並び */
const TRAIL = "TEST_FETCH_GUARD_TRAIL";
const ROOT = fileURLToPath(new URL("../../", import.meta.url));

const isLocal = (hostname) =>
  hostname === "localhost" || hostname === "[::1]" || /^127(?:\.\d+){3}$/u.test(hostname);

const isOutside = (url) => /^https?:$/u.test(url.protocol) && !isLocal(url.hostname);

/** 値を消すだけだと、本物の値が無い CI で漏れるテストを見つけられないので、届かない宛先の作り物を入れる */
function replaceFactoryValues(dir) {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith("FACTORY_")) delete process.env[name];
  }
  Object.assign(process.env, {
    FACTORY_WORKER_URL: "http://factory.invalid",
    FACTORY_SIGNAL_URL: "http://factory.invalid/signal",
    FACTORY_CLAIM_KEY: "fetch-guard",
    FACTORY_PULL_KEY: "fetch-guard",
    FACTORY_SIGNAL_KEY: "fetch-guard",
    FACTORY_CLAIM_FILE: join(dir, "no-claim.json"),
    // owner-guard は、セッションの ID が無いと聞かずに通す
    CLAUDE_CODE_SESSION_ID: "fetch-guard",
  });
}

/** 記録を読み、空にする（同じ漏れを 2 回出さない）。漏れが無ければ null */
function takeLeaks(log) {
  const leaks = new Set(readFileSync(log, "utf8").split("\n").filter(Boolean));
  writeFileSync(log, "");
  if (leaks.size === 0) return null;
  const lines = [...leaks].map((leak) => `\n  ${leak}`).join("");
  return `テストが手元の外に問い合わせた（出さずに断った）:${lines}`;
}

async function failOnLeak(dir, log) {
  // CI の報告（dot）は子の標準エラーを出さないので、落ちたテストとして届ける
  const { after } = await import("node:test");
  after(() => {
    const message = takeLeaks(log);
    if (message) throw new Error(message);
  });
  // 上の after より後に漏れたもの
  process.on("exit", () => {
    const message = takeLeaks(log);
    rmSync(dir, { recursive: true, force: true });
    if (!message) return;
    process.exitCode = 1;
    writeSync(2, `${message}\n`);
  });
}

async function startRoot() {
  const dir = mkdtempSync(join(tmpdir(), "fetch-guard-"));
  const log = join(dir, "leaks.txt");
  writeFileSync(log, "");
  replaceFactoryValues(dir);
  process.env[LOG] = log;
  process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ""} --import=${import.meta.url}`.trim();
  await failOnLeak(dir, log);
}

function watchFetch(log, trail) {
  const send = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    // 読めない宛先は、本物の fetch に断らせる
    const url = URL.parse(input instanceof Request ? input.url : String(input));
    if (!url || !isOutside(url)) return send(input, init);
    // 道・問い合わせの値・利用者名には鍵が入りうるので、宛先だけを残す
    appendFileSync(log, `${url.origin} ← ${trail}\n`);
    return Promise.reject(new TypeError(`テストから手元の外には問い合わせない: ${url.origin}`));
  };
}

function trailOf(before) {
  const file = process.argv[1];
  if (!file) return before;
  const path = file.startsWith(ROOT) ? relative(ROOT, file) : file;
  return before ? `${before} → ${path}` : path;
}

if (!process.env[LOG]) await startRoot();
const trail = trailOf(process.env[TRAIL] ?? "");
process.env[TRAIL] = trail;
watchFetch(process.env[LOG], trail);
