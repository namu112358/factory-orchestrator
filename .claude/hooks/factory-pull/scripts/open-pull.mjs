// 今のブランチの PR を、オーケストレーターの App に作らせる（本体の Worker の `POST /pull`）。
// リポジトリの外（claude.ai のアカウント）に置かれるので、scripts/ から import しない。

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

import { nameOfRemote, workerRoot } from "./guard.mjs";

const USAGE = "--title <題> --body-file <一時のディレクトリのファイル> [--base <ブランチ>]";
/** 渡した値を直せば通りうる答え（値の誤り・AI が進めている） */
const FINAL = new Set([400, 409]);
/** Bash の時間切れで止められると、次にすることを案内できないので、先に諦める */
const TIMEOUT_MS = 20_000;
const RETRY_WAITS_MS = [3_000, 10_000];

/** 終了コード */
const OK = 0;
const STOP = 1;
/** この環境では作れない。流し直しを繰り返させないため、直せる失敗（1）と分ける */
const UNAVAILABLE = 3;
const NOT_INSTALLED = 4;

/**
 * @typedef {{ status: number, text: string }} Answer status は、届かなければ 0
 * @typedef {{ git: (...args: string[]) => string, fetch: typeof fetch, sleep: (ms: number) => Promise<unknown> }} Ports
 */

/** 渡した値の誤り。直して流し直せるので、ほかの失敗（リポジトリやブランチを読めない）と分ける */
class InputError extends Error {}

/** @param {string[]} args */
function git(...args) {
  const result = spawnSync("/usr/bin/git", args, { encoding: "utf8" });
  if (result.status !== 0)
    throw new Error(
      `git ${args.join(" ")}: ${result.stderr}clone があるなら、その中で流し直す`,
    );
  return result.stdout.trim();
}

/**
 * 本文は公開されることがあるので、一時のディレクトリの外の、思わぬファイルを載せない
 * @param {string} path
 */
function readBody(path) {
  if (!existsSync(path)) throw new InputError(`本文のファイルが無い: ${path}`);
  const file = realpathSync(path);
  if (!file.startsWith(realpathSync(tmpdir()) + sep))
    throw new InputError(`本文は一時のディレクトリ（${tmpdir()}）に置く: ${path}`);
  return readFileSync(file, "utf8");
}

const OPTIONS = /** @type {const} */ ({
  title: { type: "string" },
  "body-file": { type: "string" },
  base: { type: "string" },
});

/** @param {string[]} args */
function readValues(args) {
  try {
    const { title, base, "body-file": file } = parseArgs({ args, options: OPTIONS }).values;
    if (title && file) return { title, base, body: readBody(file) };
  } catch (error) {
    throw error instanceof InputError ? error : new InputError(`${USAGE}（${error}）`);
  }
  throw new InputError(USAGE);
}

/**
 * @param {string[]} args
 * @param {Ports} ports
 */
function readInput(args, ports) {
  const values = readValues(args);
  const head = ports.git("symbolic-ref", "--short", "HEAD");
  const repository = nameOfRemote(ports.git("remote", "get-url", "origin"));
  if (repository === undefined) throw new Error("origin から owner/name を読めない");
  return { repository, pull: { ...values, head } };
}

/** @param {Answer} answer */
const directorDown = ({ status, text }) => status === 502 && text.includes("director-unavailable");

/**
 * 502 は GitHub やオーケストレーターの一時的な失敗のことがあるので、流し直す（同じブランチの PR は重ならない）
 * @param {() => Promise<Answer>} send
 * @param {Ports["sleep"]} wait
 * @param {() => void} checkPushed
 */
async function sendWithRetry(send, wait, checkPushed) {
  let answer = await send();
  for (const ms of RETRY_WAITS_MS) {
    if (answer.status !== 502) return answer;
    if (!directorDown(answer)) checkPushed();
    await wait(ms);
    answer = await send();
  }
  if (answer.status === 502 && !directorDown(answer)) checkPushed();
  return answer;
}

/**
 * オーケストレーターの入っていないリポジトリ（台帳に無い・App を外して止めた）
 * @param {Answer} answer
 */
const notInstalled = ({ status, text }) =>
  status === 404 || (status === 503 && text.includes("not-live"));

const ABSENT = {
  code: NOT_INSTALLED,
  text: "オーケストレーターの動いていないリポジトリなので、いつもどおり gh で作る",
};

const FIX =
  "PR は作られていない。理由を読み、値を直して流し直す。直せないもの（AI がその Issue を進めているなど）は、gh や GitHub のコネクタでも作らず、頼んだ人に伝える";
const TELL =
  "bot の名前で PR を作れなかった。人の名義の PR は頼んだ本人が Approve できないので、gh や GitHub のコネクタでは作らない。ブランチは残し、この理由と、直ったら同じコマンドを流し直せること（PR は重ならない）を、頼んだ人に伝える";

/** @param {Answer} answer */
function verdictOf(answer) {
  if (answer.status === 200) return { code: OK, text: answer.text };
  const text = answer.status === 0 ? answer.text : `HTTP ${answer.status}: ${answer.text}`;
  if (FINAL.has(answer.status)) return { code: STOP, text: `${text}\n${FIX}` };
  if (directorDown(answer))
    return { code: STOP, text: `${text}\nAI が進めているかを確かめられない。gh や GitHub のコネクタでも作らず、ブランチを残して、頼んだ人に伝える。後で同じコマンドを流し直せる` };
  return { code: UNAVAILABLE, text };
}

/**
 * @param {string[]} args
 * @param {Record<string, string | undefined>} env
 * @param {Ports} ports
 * @returns {Promise<{ code: number, text: string }>}
 */
async function ask(args, env, ports) {
  const { repository, pull } = readInput(args, ports);
  const { FACTORY_WORKER_URL: worker, CLAUDE_CODE_SESSION_ID: session } = env;
  if (!worker || !session)
    return { code: UNAVAILABLE, text: "FACTORY_WORKER_URL か CLAUDE_CODE_SESSION_ID が無い" };
  const key = env.FACTORY_PULL_KEY;
  const send = async () => {
    try {
      const response = await ports.fetch(`${workerRoot(worker)}/r/${repository}/pull`, {
        method: "POST",
        // 鍵の環境変数が無くても送るのは、プロキシが鍵をヘッダに足す環境があるため
        headers: {
          "content-type": "application/json",
          ...(key ? { "x-factory-pull-key": key } : {}),
        },
        body: JSON.stringify({ ...pull, session_id: session }),
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      return { status: response.status, text: await response.text() };
    } catch (error) {
      return { status: 0, text: `Worker に届かない（${error}）` };
    }
  };
  // push 忘れも Worker の答えは 502 になる。聞く前に見ないのは、origin に push できない、台帳に無いリポジトリまで止めないため
  const checkPushed = () => {
    if (ports.git("ls-remote", "origin", `refs/heads/${pull.head}`) === "")
      throw new InputError(`${pull.head} が origin に無い。push してから流し直す`);
  };
  const answer = await sendWithRetry(send, ports.sleep, checkPushed);
  return notInstalled(answer) ? ABSENT : verdictOf(answer);
}

/**
 * 頼み、この環境で作れないときは、次にすることを添える
 * @param {string[]} args
 * @param {Record<string, string | undefined>} env
 * @param {Ports} ports
 * @returns {Promise<{ code: number, text: string }>}
 */
export async function openPull(args, env, ports) {
  const result = await ask(args, env, ports).catch((error) => ({
    code: error instanceof InputError ? STOP : UNAVAILABLE,
    text: String(error?.message ?? error),
  }));
  return result.code === UNAVAILABLE ? { ...result, text: `${result.text}\n${TELL}` } : result;
}

if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  const { code, text } = await openPull(process.argv.slice(2), process.env, { git, fetch, sleep });
  (code === OK ? process.stdout : process.stderr).write(`${text}\n`);
  process.exitCode = code;
}
