#!/usr/bin/env node
// 古い回のセッションに、外へ送る前に自分で降りさせる（Issue #65）。PreToolUse の Bash で動く。
// 入力（session_id・tool_name・tool_input.command）と、断り方（hookSpecificOutput.permissionDecision の "deny" と終了コード 2）は
// https://code.claude.com/docs/en/hooks.md による。終了コード 2 なら、JSON が読めなくても標準エラーを理由にして断られる。
//
// 外へ送るコマンド（git push・PR を作る・変える gh・書き込みの gh api・送りとマージの gh stack）のときだけ、Worker の `POST /owner` に聞く。
// stale なら断る。current・unknown・環境変数が無い・Worker に届かない・答えが遅い（2 秒）なら通す（自動で起動していないセッションを止めない）。
// PR にレビューを頼む決まった文のコメントだけは、stale でも通す（isReviewRequest）。
// 聞くときは、`/claim` の答え（/tmp/claim.json）の回ごとの札と Issue・回を送る。無ければ、共有の合言葉（FACTORY_CLAIM_KEY。移す間だけ）。

import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const TIMEOUT_MS = 2_000;
/** 指示文が `/claim` の答えを置く場所（クラウドの環境では /tmp/claim.json。試験は FACTORY_CLAIM_FILE で替える） */
const CLAIM_FILE_NAME = "claim.json";
const SESSION_ID = /^[A-Za-z0-9_.:-]{1,200}$/;
const MAX_DEPTH = 3;

export const DENY_REASON =
  "この回は古い（新しい回に進んだ）。何も送らずに終える。push・PR の作成と変更・/done をしない。";

/** PR を作る・変える `gh pr` の動作 */
const PR_WRITES = new Set(["create", "edit", "merge", "ready", "close", "reopen", "comment", "review"]);
/** push・PR の作成・マージ・GitHub の Stack の変更をする `gh stack`（gh-stack）の動作。unstack は --local のときだけ手元で済む */
const STACK_WRITES = new Set(["push", "submit", "sync", "link", "merge"]);
/** 前に付いても、後ろのコマンドをそのまま動かす語（後ろを見る） */
const WRAPPERS = new Set([
  "command",
  "builtin",
  "exec",
  "nohup",
  "time",
  "timeout",
  "env",
  "sudo",
  "nice",
]);
/** 値を 1 つ取る git の全体の選択肢 */
const GIT_VALUE_OPTIONS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"]);
/** 値を 1 つ取る gh の全体の選択肢 */
const GH_VALUE_OPTIONS = new Set(["-R", "--repo", "--hostname"]);
/** 本文を付ける gh api の選択肢（-X が無ければ POST になる） */
const GH_API_BODY = /^(-f|-F|--field|--raw-field|--input)(=|$)|^-[fF]./;

/** splitCommands の読みかけ。read… は、読んだ字の数を返す */
class CommandReader {
  commands = [];
  words = [];
  word = "";
  inWord = false;
  // 引用符の外では ""
  quote = "";
  // 開いている $( … )・` … `・( … ) と、開く前の引用符（閉じたら戻す）
  open = [];

  add(text) {
    this.word += text;
    this.inWord = true;
  }

  endWord() {
    if (this.inWord) this.words.push(this.word);
    this.word = "";
    this.inWord = false;
  }

  endCommand() {
    this.endWord();
    if (this.words.length > 0) this.commands.push(this.words);
    this.words = [];
  }

  enter(close) {
    this.endCommand();
    this.open.push({ close, quote: this.quote });
    this.quote = "";
  }

  leave() {
    this.endCommand();
    this.quote = this.open.pop()?.quote ?? "";
    this.inWord = this.quote !== "";
  }

  isOpen(close) {
    return this.open.at(-1)?.close === close;
  }

  /** 見る順に意味がある。置き換えは、"…" の中でも区切り、'…' の中では区切らない */
  read(c, next) {
    if (this.quote === "'") return this.readQuoted(c);
    return this.readSubstitution(c, next) || this.readText(c, next);
  }

  /** 置き換えの始まりでも、` の終わりでもなければ、読まずに 0 を返す */
  readSubstitution(c, next) {
    if (c === "$" && next === "(") {
      this.enter(")");
      return 2;
    }
    if (c !== "`") return 0;
    if (this.isOpen("`")) this.leave();
    else this.enter("`");
    return 1;
  }

  readText(c, next) {
    if (c === "\\" && next !== undefined) return this.readEscaped(next);
    return this.quote === "" ? this.readBare(c) : this.readQuoted(c);
  }

  readQuoted(c) {
    if (c === this.quote) this.quote = "";
    else this.word += c;
    return 1;
  }

  readEscaped(next) {
    // 引用符の外の \ と改行は、行をつなぐだけで、語に入らない
    if (this.quote !== "" || next !== "\n") this.add(next);
    return 2;
  }

  readBare(c) {
    if (c === "'" || c === '"') {
      this.quote = c;
      this.inWord = true;
    } else if (c === "(") this.enter(")");
    else if (c === ")" && this.isOpen(")")) this.leave();
    else if (");&|\n".includes(c)) this.endCommand();
    else if (c === " " || c === "\t") this.endWord();
    else this.add(c);
    return 1;
  }
}

/**
 * シェルのコマンドを、単純なコマンドの語の並びに分ける。ヒアドキュメントの中身も、行ごとのコマンドとして見る
 * （多めに見つけても、Worker に 1 回聞くだけで、断るのは stale のときだけ。見落とすほうを避ける）。引用符（' と "）・\ の逃がしを解く。
 * ; & | 改行 ( ) と、"…" の中でも動く $( と ` は区切りにする（置き換えの中のコマンドも 1 つのコマンドとして見る）。
 * '…' の中は区切らない（シェルは動かさない）。シェルの完全な読み手ではない（外へ送る語を見つけるための目安）。
 * @param {string} text
 * @returns {string[][]}
 */
export function splitCommands(text) {
  const reader = new CommandReader();
  let i = 0;
  while (i < text.length) i += reader.read(text[i], text[i + 1]);
  reader.endCommand();
  return reader.commands;
}

/** コマンドの頭に来る、シェルの予約語（後ろのコマンドを見る） */
const RESERVED = new Set(["if", "then", "else", "elif", "while", "until", "do", "{", "!"]);
/** 包む語ごとの、値を 1 つ取る選択肢 */
const WRAPPER_VALUE_OPTIONS = {
  env: new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]),
  timeout: new Set(["-s", "--signal", "-k", "--kill-after"]),
  nice: new Set(["-n", "--adjustment"]),
  sudo: new Set(["-u", "--user", "-g", "--group", "-C", "-D", "--chdir"]),
};

/** 前に付く変数の代入（X=1）・予約語（then・do など）・包む語（env・nohup など。その選択肢と値も）を外す */
function unwrap(words) {
  let i = 0;
  while (i < words.length) {
    const w = words[i];
    const name = w.replace(/^.*\//, "");
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || RESERVED.has(w)) i++;
    else if (WRAPPERS.has(name)) {
      const valued = WRAPPER_VALUE_OPTIONS[name] ?? new Set();
      i++;
      while (i < words.length && words[i].startsWith("-")) i += valued.has(words[i]) ? 2 : 1;
      // timeout は、選択肢の後に時間を 1 つ取る
      if (name === "timeout") i++;
    } else break;
  }
  return words.slice(i);
}

/** 値を取る選択肢を飛ばして、最初の選択肢でない語の位置を返す（無ければ -1） */
export function firstArg(words, from, valueOptions) {
  for (let i = from; i < words.length; i++) {
    const w = words[i];
    if (valueOptions.has(w)) i++;
    else if (!w.startsWith("-")) return i;
  }
  return -1;
}

function isGhApiWrite(args) {
  let method = null;
  let body = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-X" || a === "--method") method = (args[++i] ?? "").toUpperCase();
    else if (a.startsWith("--method=")) method = a.slice(9).toUpperCase();
    else if (a.startsWith("-X")) method = a.slice(2).toUpperCase();
    else if (GH_API_BODY.test(a)) body = true;
  }
  if (method !== null) return method !== "GET" && method !== "HEAD";
  const endpoint = args.find((a) => !a.startsWith("-"));
  return body || endpoint === "graphql";
}

/**
 * @param {string[]} words
 * @param {number} from
 */
function isGhStackWrite(words, from) {
  const j = firstArg(words, from, GH_VALUE_OPTIONS);
  if (j < 0) return false;
  if (words[j] === "unstack") return !words.slice(j + 1).includes("--local");
  return STACK_WRITES.has(words[j]);
}

/** @param {string[]} words */
function isGhWrite(words) {
  const i = firstArg(words, 1, GH_VALUE_OPTIONS);
  if (i < 0) return false;
  if (words[i] === "api") return isGhApiWrite(words.slice(i + 1));
  if (words[i] === "stack") return isGhStackWrite(words, i + 1);
  if (words[i] !== "pr") return false;
  const j = firstArg(words, i + 1, GH_VALUE_OPTIONS);
  return j >= 0 && PR_WRITES.has(words[j]);
}

/**
 * 1 つの単純なコマンドが、コマンドの名前ごとの見分け（byName）に当たるか。bash -c・sh -c・eval の中も見る。
 * @param {string[]} raw
 * @param {Map<string, (words: string[]) => boolean>} byName
 * @param {number} depth
 */
function matchesCommand(raw, byName, depth) {
  const words = unwrap(raw);
  if (words.length === 0) return false;
  const name = words[0].replace(/^.*\//, "");
  const match = byName.get(name);
  return match ? match(words) : matchesInShell(name, words, byName, depth);
}

/**
 * 外へ送るコマンド。git push・gh pr の create/edit/merge/ready/close/reopen/comment/review・書き込みの gh api
 * （-X が GET 以外、-X 無しで -f/-F/--field/--raw-field/--input がある、graphql）・gh stack の push/submit/sync/link/merge/unstack。
 * @type {Map<string, (words: string[]) => boolean>}
 */
const OUTWARD_BY_NAME = new Map([
  ["git", isGitPush],
  ["gh", isGhWrite],
  // gh の拡張は、本体（gh-stack）を名指しでも動く
  ["gh-stack", (words) => isGhStackWrite(words, 1)],
]);

/** commit を送る `gh stack` の動作 */
const STACK_PUSHES = new Set(["push", "submit", "sync"]);

/**
 * @param {string[]} words
 * @param {number} from
 */
function isGhStackPush(words, from) {
  const j = firstArg(words, from, GH_VALUE_OPTIONS);
  return j >= 0 && STACK_PUSHES.has(words[j]);
}

/**
 * commit を送るコマンド。git push・gh stack の push/submit/sync。
 * @type {Map<string, (words: string[]) => boolean>}
 */
const COMMITS_BY_NAME = new Map([
  ["git", isGitPush],
  [
    "gh",
    (words) => {
      const i = firstArg(words, 1, GH_VALUE_OPTIONS);
      return i >= 0 && words[i] === "stack" && isGhStackPush(words, i + 1);
    },
  ],
  ["gh-stack", (words) => isGhStackPush(words, 1)],
]);

const SHELLS = new Set(["bash", "sh", "zsh", "dash"]);
/** 値を 1 つ取るシェルの長い選択肢 */
const SHELL_VALUE_OPTIONS = new Set(["--rcfile", "--init-file"]);
/** 短い選択肢のまとまり（-lc・+x など） */
const SHORT_OPTIONS = /^[-+][A-Za-z]+$/;

/** @param {string[]} words */
function isGitPush(words) {
  const i = firstArg(words, 1, GIT_VALUE_OPTIONS);
  return i >= 0 && words[i] === "push";
}

/** @param {string | undefined} word */
function isShellOption(word) {
  return word !== undefined && (word.startsWith("-") || word.startsWith("+"));
}

/**
 * -c か、c を含むまとまり（-lc・-ce など）
 * @param {string} word
 */
function isCommandOption(word) {
  return word.startsWith("-") && word.includes("c") && SHORT_OPTIONS.test(word);
}

/**
 * シェルの選択肢が、後ろの語から取る値の数。まとまりの中の o・O は、どこにあっても 1 つずつ取る（-oc pipefail "…"）
 * @param {string} option
 */
function shellValueCount(option) {
  if (SHELL_VALUE_OPTIONS.has(option)) return 1;
  return SHORT_OPTIONS.test(option) ? option.replaceAll(/[^oO]/g, "").length : 0;
}

/**
 * シェルの -c（-lc・-ce のようなまとまりも）が動かすコマンドの文字列の候補。
 * -c のすぐ後とは限らない。シェルは、残りの選択肢とその値を読み終えた後の、最初の語を動かす（bash -c -e "…"）。
 * -c に見える語が、前の選択肢の値や名前のことがある（--rcfile -coo -c "…"・zsh の -ocorrect -c "…"）ので、最初の 1 つに決めず、どれも起点にする
 * @param {string[]} words
 */
function shellScripts(words) {
  return words.flatMap((word, at) => {
    if (!isCommandOption(word)) return [];
    let i = at;
    while (isShellOption(words[i])) i += 1 + shellValueCount(words[i]);
    return words.slice(i, i + 1);
  });
}

/**
 * bash -c・sh -c・eval の中で動くコマンド
 * @param {string} name
 * @param {string[]} words
 * @param {Map<string, (words: string[]) => boolean>} byName
 * @param {number} depth
 */
function matchesInShell(name, words, byName, depth) {
  if (depth >= MAX_DEPTH) return false;
  if (SHELLS.has(name)) return shellScripts(words).some((script) => runs(script, byName, depth + 1));
  return name === "eval" && runs(words.slice(1).join(" "), byName, depth + 1);
}

/**
 * コマンドの文字列が、見分けに当たるコマンドを含むか。語が引数や文字列の中にあるだけ（echo "git push"、
 * git commit -m "git push する"、grep 'gh pr create'）は含まない。$(…)・`…`・bash -c "…" の中で動くものは含む。
 * @param {string} command
 * @param {Map<string, (words: string[]) => boolean>} byName
 * @param {number} depth
 */
export function runs(command, byName, depth) {
  if (typeof command !== "string" || command.length === 0) return false;
  return splitCommands(command).some((words) => matchesCommand(words, byName, depth));
}

/**
 * コマンドの文字列が、外へ送るコマンドを含むか
 * @param {string} command
 */
export function isOutward(command, depth = 0) {
  return runs(command, OUTWARD_BY_NAME, depth);
}

/**
 * コマンドの文字列が、commit を送るコマンドを含むか（push-check.mjs が、送る前の検査に使う）
 * @param {string} command
 */
export function sendsCommits(command) {
  return runs(command, COMMITS_BY_NAME, 0);
}

/**
 * splitCommands で分けた 1 つのコマンドが、commit を送るか
 * @param {string[]} words
 */
export const isCommitPush = (words) => matchesCommand(words, COMMITS_BY_NAME, 0);

/**
 * Worker に聞くセッションの ID（フックの入力の session_id と、環境変数 CLAUDE_CODE_SESSION_ID）。形が合わないものは使わない
 * @param {any} input
 * @param {Record<string, string | undefined>} env
 */
export function ownerBody(input, env) {
  const fromInput = SESSION_ID.test(input?.session_id ?? "") ? input.session_id : undefined;
  const fromEnv = SESSION_ID.test(env.CLAUDE_CODE_SESSION_ID ?? "")
    ? env.CLAUDE_CODE_SESSION_ID
    : undefined;
  const first = fromInput ?? fromEnv;
  if (!first) return null;
  return fromEnv && fromEnv !== first
    ? { session_id: first, env_session_id: fromEnv }
    : { session_id: first };
}

/**
 * `/claim` の答えから、回ごとの札と Issue・回を取る（取れた回でなければ null）
 * @param {any} claim
 */
export function runCredential(claim) {
  const { token, issue, run, claimed } = claim ?? {};
  if (claimed !== true || typeof token !== "string" || token.length === 0) return null;
  if (!Number.isInteger(issue) || !Number.isInteger(run) || issue < 1 || run < 1) return null;
  return { token, issue, run };
}

/**
 * `/claim` の答え（読めなければ null）
 * @param {Record<string, string | undefined>} env
 */
export function readClaim(env) {
  const file = env.FACTORY_CLAIM_FILE || join(tmpdir(), CLAIM_FILE_NAME);
  try {
    // だれでも書ける場所なので、ほかの利用者が置いたファイル・シンボリックリンクは読まない
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.uid !== process.getuid?.()) return null;
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

const trimSlashes = (url) => url.replace(/(?<!\/)\/+$/, "");

/** 作業ツリー（worktree）の `.git` はファイルで、設定は元のリポジトリの `.git` にある */
function gitConfigFile(dir) {
  const dotGit = join(dir, ".git");
  if (lstatSync(dotGit).isDirectory()) return join(dotGit, "config");
  const gitDir = resolve(dir, readFileSync(dotGit, "utf8").replace(/^gitdir:\s*/, "").trim());
  const common = readFileSync(join(gitDir, "commondir"), "utf8").trim();
  return join(resolve(gitDir, common), "config");
}

/** git の設定の、`[remote "origin"]` の節の `url` */
function originUrl(config) {
  let inOrigin = false;
  for (const line of config.split("\n").map((l) => l.trim())) {
    if (line.startsWith("[")) inOrigin = line === '[remote "origin"]';
    else if (inOrigin && /^url\s*=/.test(line)) return line.slice(line.indexOf("=") + 1).trim();
  }
  return "";
}

/**
 * 作業中のリポジトリ（`origin` の `owner/name`。読めなければ null）。`git` を起こさずに、設定のファイルを読む
 * （フックは道具を使うたびに動く。PATH の上の `git` を起こさない）
 * @param {string} [dir]
 * @returns {string | null}
 */
export function originRepository(dir = process.cwd()) {
  try {
    const url = originUrl(readFileSync(gitConfigFile(dir), "utf8"));
    const m = /[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(url);
    return m ? `${m[1]}/${m[2]}` : null;
  } catch {
    return null;
  }
}

/**
 * Worker の受け口の土台の URL。環境変数の URL（base）がリポジトリの頭（`/r/<owner>/<repo>`）を持たない環境では、作業中の
 * リポジトリの頭を足す（環境を Worker ごとに 1 つにしても、回を取ったリポジトリの受け口に聞く）。
 * 頭を足すのは、`/claim` の答えの `done_url` が、その頭の `/done` と一致するときだけ（環境変数のリポジトリの回は、
 * 頭の無い受け口のまま）。送り先は base と `origin` から組み立て、`/claim` の答えのファイル（札が入っている）の中身を
 * URL に入れない
 * @param {string} base
 * @param {any} claim `/claim` の答え
 * @param {() => string | null} origin
 */
export function scopedBase(base, claim, origin = () => originRepository()) {
  const own = trimSlashes(base);
  const done = typeof claim?.done_url === "string" ? claim.done_url : "";
  if (!done.startsWith(`${own}/r/`)) return own;
  const repository = origin();
  if (!repository || !/^[\w.-]+\/[\w.-]+$/.test(repository)) return own;
  const scoped = `${own}/r/${repository}`;
  return done.toLowerCase() === `${scoped}/done`.toLowerCase() ? scoped : own;
}

/**
 * 鍵は口ごとのヘッダで送る（同じホストへの Authorization には、プロキシが別の鍵を差し込むことがある）
 * 札と合言葉の両方があれば両方を送る（札を知らない前の版の Worker は、合言葉と session_id で答える。新しい版は札を先に見る）
 * @param {{ token?: string, key?: string }} auth
 */
const authHeader = ({ token, key }) => ({
  ...(token ? { "x-factory-done-token": token } : {}),
  ...(key ? { "x-factory-claim-key": key } : {}),
});

async function ask(send, url, auth, body) {
  try {
    const res = await send(`${url}/owner`, {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeader(auth) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: "error",
    });
    if (!res?.ok) return { error: `Worker が ${res?.status ?? "?"} で答えました` };
    const owner = (await res.json())?.owner;
    return ["current", "stale", "unknown"].includes(owner)
      ? { owner }
      : { error: "Worker の答えの形が合いません" };
  } catch (error) {
    const timedOut = error?.name === "TimeoutError" || error?.name === "AbortError";
    return { error: timedOut ? "Worker の答えが遅いです" : "Worker に届きません" };
  }
}

const MENTION_WORD = /^[A-Za-z0-9-]+$/;
/** レビューを頼む文の形（`@` の後に、1 つの空白で区切った語）か。シェルが二重引用符の中でも動かす字（$・`・\・!）と、引用符を通さない */
const isMention = (text) =>
  typeof text === "string" && text.startsWith("@") && text.slice(1).split(" ").every((word) => MENTION_WORD.test(word));

/** docs/jobs/implement.md の「レビューを頼む」の形。コマンドの全体がこの形のときだけ当たる */
const REVIEW_REQUEST =
  /^gh api -X POST "repos\/\{owner\}\/\{repo\}\/issues\/([1-9][0-9]*)\/comments" -f body="([^"]*)"$/;

/**
 * PR にレビューを頼むコメント 1 つだけのコマンドか。PR は `/done` の中でできるので、頼めるのは回が終わった（stale の）後になる。
 * 文は `/claim` の答えの `mention` と同じものだけ、先は作業中のリポジトリの、回の Issue でない番号だけにする
 * @param {unknown} command
 * @param {any} claim `/claim` の答え
 */
export function isReviewRequest(command, claim) {
  const mention = claim?.tools?.review?.mention;
  if (typeof command !== "string" || !isMention(mention)) return false;
  const [, number, body] = REVIEW_REQUEST.exec(command.trim()) ?? [];
  return body === mention && Number(number) !== claim.issue;
}

/** 取れた回の `/claim` の答え（取れていない・読めないなら null） */
function claimedAnswer(env, deps) {
  const claim = deps.claim ? deps.claim() : readClaim(env);
  return runCredential(claim) ? claim : null;
}

/** @param {any} input フックの標準入力の JSON */
const sendsOutward = (input) => input?.tool_name === "Bash" && isOutward(input.tool_input?.command);

/**
 * フックの判定。外へ送らないコマンド・送り先が無い・札も合言葉も無いときは、Worker に聞かない。
 * @param {any} input フックの標準入力の JSON
 * @param {{ env?: Record<string, string | undefined>, send?: (url: string, init: any) => Promise<any>, claim?: () => any, origin?: () => string | null }} deps
 * @returns {Promise<{ decision: "pass" | "deny", asked: boolean, note?: string }>}
 */
export async function decide(input, deps = {}) {
  const env = deps.env ?? process.env;
  const send = deps.send ?? fetch;
  if (!sendsOutward(input)) return { decision: "pass", asked: false };
  const { FACTORY_WORKER_URL: base, FACTORY_CLAIM_KEY: key } = env;
  const claim = base ? claimedAnswer(env, deps) : null;
  const run = runCredential(claim);
  const askable = Boolean(base && (run || key));
  if (!askable || isReviewRequest(input.tool_input.command, claim)) return { decision: "pass", asked: false };
  const url = scopedBase(base, claim, deps.origin);
  const body = ownerBody(input, env);
  if (!body) return { decision: "pass", asked: false, note: "セッションの ID が無いので、Worker に聞かずに通します" };
  const answer = run
    ? await ask(send, url, { token: run.token, key }, { ...body, issue: run.issue, run: run.run })
    : await ask(send, url, { key }, body);
  const note = answer.error ? { note: `${answer.error}。通します` } : {};
  return { decision: answer.owner === "stale" ? "deny" : "pass", asked: true, ...note };
}

/** 断るときの標準出力（PreToolUse の決まりの JSON） */
export function denyOutput() {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: DENY_REASON,
    },
  };
}

/** フックの標準入力の JSON（読めなければ null） */
export async function readInput() {
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function main() {
  const result = await decide(await readInput());
  if (result.note) process.stderr.write(`owner-guard: ${result.note}\n`);
  if (result.decision !== "deny") return 0;
  process.stdout.write(`${JSON.stringify(denyOutput())}\n`);
  process.stderr.write(`${DENY_REASON}\n`);
  return 2;
}

/**
 * moduleUrl のモジュールが、node で直に動かされたか（シンボリックリンク・符号化の要る文字のあるパスでも合うよう、実体のパスの URL で比べる）
 * @param {string} moduleUrl
 */
export function isMain(moduleUrl) {
  try {
    return moduleUrl === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isMain(import.meta.url)) {
  const code = await main().catch(() => 0);
  process.exit(code);
}
