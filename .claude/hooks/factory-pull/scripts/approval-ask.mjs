// 会話へ PR の承認を頼む文かカードを出す前に、持ち主が聞き返さずに決められるだけの説明があるかを見る。
// 機械で見られるのは見出しか語があるかまでで、中身が伝わるかは見ない。誤って止めると会話が止まるので、読み切れない形は通す。
// 道具の欄の名前は決め打ちにしない（公開の文書に定義が無く、変わっても気付けないため）。

import { realpathSync } from "node:fs";

import { isInstalled, nameOfRemote, readOrigin, runHook } from "./guard.mjs";

const PULL_URL = /github\.com\/(?<name>[\w.-]+\/[\w.-]+)\/pull\/\d+/giu;
/** 番号だけの `#12` は Issue と区別できないので当てない。`PR 3 件` は数 */
const PULL_NUMBER =
  /(?<![a-z])(?:PRs?|pull requests?|プルリクエスト|プルリク) ?(?:番号 ?)?[#＃]? ?\d+(?!\d| ?[件本つ個])/iu;

const APPROVE = "(?:承認|approve|アプルーブ)";
/** @param {string[]} sources 空白を除いた文に当てる（日本語と英字の間の空白は、人によって有る無しが違うため） */
const patterns = (...sources) => sources.map((source) => new RegExp(source, "iu"));
/** 相手に動いてもらう言い方。文のほかの所が報告でも、頼みと数える */
const ASKS = patterns(
  // 承認してください・Approve を押してもらえますか
  `${APPROVE}(?:ボタン)?を?(?:して|押して|付けて|つけて)(?:、?(?:から)?マージして)?(?:(?:くださ|下さ)(?:い(?!まし)|れ)|(?:いただ|頂)(?:け(?!ました|た)|きた[いく])|もら(?:え(?!ました|た)|いたい)|(?:ほし|欲し)い|お(?:いて)?(?:くださ|下さ)い)`,
  // 承認してよいですか・承認してもいい？
  `${APPROVE}を?しても?(?:(?:よ|良|い)い|よろしい|大丈夫|構いません|かまいません)(?:です|でしょう)?[か?？]`,
  `${APPROVE}するか(?:どうか)?を?(?:決めて|選んで|教えて|判断して)(?!いただきました|もらいました)`,
  `${APPROVE}(?:しますか|できますか|しませんか)`,
  `${APPROVE}(?:(?:と|・)マージ)?(?:だけ)?[をの、]?(?:お願い(?:し(?:ます|たい)|いたします|致します|できます|です|$)|(?:くださ|下さ)い|(?:いただ|頂)(?:け(?!ました|た)|きたい)|もら(?:え(?!ました|た)|いたい)|(?:ほし|欲し)い)`,
  `${APPROVE}[がは]?(?:待ち|必要)に(?:なり|入り)`,
  "(?:please|canyou|couldyou)(?:reviewand)?approve",
);
/** 待っていると言うだけの言い方。「承認待ちの PR がマージされました」のように、文の終わりが報告なら数えない */
const WAITS = patterns(
  `${APPROVE}[をのはが]?(?:お願い|おねがい|待ち|待って|必要|要り(?!ません)|要る)`,
  "(?:needs?|requires?|awaiting|waitingfor)(?:your)?approval",
  "approval(?:is)?(?:needed|required)",
);
const REPORTED = /(?:た|んだ)(?:です|よ|ね)?[^\p{L}\p{N}]*$/u;
/** 「承認待ちは無くなりました」「承認の必要はありません」「承認待ちでした」など、頼みが残っていない言い方 */
const SETTLED = new RegExp(
  `${APPROVE}(?:を|の|は|が)?(?:お願い|待ち|必要|要る)(?:[^、はがも]{0,8}(?:は|も|が(?<!ですが|ますが))、?[^、（(]{0,8})?(?:無[いくし]|な(?:い|く|し|かった)|(?:あり)?ません|でした|だった|解消|ゼロ|[0０]件)|${APPROVE}を?待ってい(?:ました|た)`,
  "iu",
);
/** カードの選択肢。「Approve」「A（承認）」のような名前だけで、承認を頼んでいると分かる */
const APPROVE_OPTION = new RegExp(`^(?:はい[、,]?|[A-Z\\d][\\s.．:：)）(（]*)?${APPROVE}(?!しない|済)`, "iu");
/** 「Approve（おすすめ）」のような選択肢の名前 */
const ADVISED_OPTION = /(?:おすすめ|お勧め|推奨)(?!し(?:ない|ません))/u;

/** 「何が変わるかは PR を見てください」を数えないため、これだけは後ろに続く語を限る */
const CHANGE = /^何が(?:どう)?変わるか(?![はもを])/u;
const DECISION = /^決め(?:る|てほしい|て欲しい|ていただきたい)こと/u;
const ADVICE = /^(?:AI\s*の\s*)?(?:おすすめ|お勧め|オススメ|推奨)/iu;

const isObject = (/** @type {unknown} */ value) => typeof value === "object" && value !== null;

/**
 * 入力の中の文を、入れ子もたどって全部集める
 * @param {unknown} value
 * @returns {string[]}
 */
function textsOf(value) {
  if (typeof value === "string") return [value];
  return isObject(value) ? Object.values(/** @type {object} */ (value)).flatMap(textsOf) : [];
}

/** 機械が読む欄。説明と数えない */
const MACHINE_KEY = /^(?:id|key|value|type|kind|url|style|icon)$|_id$/iu;
/**
 * @param {unknown} option
 * @returns {string[]} 名前と説明
 */
function wordsOf(option) {
  if (typeof option === "string") return [option];
  if (!isObject(option)) return [];
  return Object.entries(/** @type {object} */ (option))
    .filter(([key, word]) => !MACHINE_KEY.test(key) && typeof word === "string" && word.trim())
    .map(([, word]) => String(word));
}

/**
 * 選択肢かもしれない、2 つ以上の並びを全部集める（どの欄が選択肢かは決め打ちにしない）
 * @param {unknown} value
 * @returns {string[][][]} 並びごと・選択肢ごとの、名前と説明
 */
function choicesOf(value) {
  if (!isObject(value)) return [];
  const here = Array.isArray(value) && value.length >= 2 ? [value.map(wordsOf)] : [];
  return [...here, ...Object.values(/** @type {object} */ (value)).flatMap(choicesOf)];
}

/** 行の頭の飾り（見出し・箇条書き・太字・表の罫線・絵文字・番号）を外す */
const bare = (/** @type {string} */ line) =>
  line.replace(/^[^\p{L}\p{Nd}]*(?:\d+\s*[.．)）、][^\p{L}\p{Nd}]*)?/u, "");

/** 表の見出しの下の罫線か */
const isRule = (line = "") => line.includes("-") && /^[\s|:-]+$/u.test(line);

/**
 * 行の頭の語と、表の見出し
 * @param {string} body
 */
function headsOf(body) {
  const lines = body.split(/\r?\n/u);
  return lines
    .flatMap((line, at) =>
      isRule(lines[at + 1]) ? line.split("|") : [line],
    )
    .map(bare);
}

/** @param {string} sentence */
function isAsk(sentence) {
  const settled = SETTLED.test(sentence) || REPORTED.test(sentence);
  const asking = settled ? ASKS : [...ASKS, ...WAITS];
  return asking.some((ask) => ask.test(sentence));
}

/**
 * 語の途中に入って見分けを外す飾り（太字・コード・リンク）を外す。
 * かぎ括弧の中は、PR の題などの引用なので消す。ただし「Approve」のように承認の語だけなら、ボタンの名前なので残す
 * @param {string} body
 */
const plainOf = (body) =>
  body
    .replaceAll(/\[([^[\]\n]*)\]\([^()\s]*\)/gu, "$1")
    .replaceAll(/[*_`~]/gu, "")
    .replaceAll(new RegExp(`[「『](${APPROVE}(?:する|ボタン)?)[」』]`, "giu"), "$1")
    .replaceAll(/「[^「」\n]*」|『[^『』\n]*』/gu, "");

/** @param {string} plain */
const asksApproval = (plain) =>
  plain
    .split(/(?<=[。！？!?])|\n/u)
    .some((sentence) => isAsk(sentence.replaceAll(/\s/gu, "")));

/**
 * @param {string} plain
 * @param {string[][][]} choices
 * @returns {string[]} 足りないもの
 */
function missingOf(plain, choices) {
  const heads = headsOf(plain);
  const has = (/** @type {RegExp} */ label) => heads.some((head) => label.test(head));
  const explained = choices.some((options) => options.every((words) => words.length >= 2));
  const advised = choices.flat().some(([name = ""]) => ADVISED_OPTION.test(name));
  /** @type {[string, boolean][]} */
  const parts = [
    ["何が変わるか（使う人から見て）", has(CHANGE)],
    ["決めること（選ぶことと、選ぶと起きること）", explained || has(DECISION)],
    ["おすすめ（と、その理由）", advised || has(ADVICE)],
  ];
  return parts.filter(([, found]) => !found).map(([part]) => part);
}

/**
 * @param {any} input フックの標準入力の JSON
 * @returns {{ repositories: string[], missing: string[] } | null} PR の承認を頼んでいなければ null
 */
export function readAsk(input) {
  const body = textsOf(input.tool_input).join("\n");
  const plain = plainOf(body);
  const repositories = [...body.matchAll(PULL_URL)].map((found) => String(found.groups?.name));
  if (repositories.length === 0 && !PULL_NUMBER.test(plain.replaceAll(/\s+/gu, " "))) return null;
  const isCard = String(input.tool_name).endsWith("request_decision");
  const choices = isCard ? choicesOf(input.tool_input) : [];
  const named = choices.flat().some(([name = ""]) => APPROVE_OPTION.test(name.trim()));
  if (!named && !asksApproval(plain)) return null;
  return { repositories: [...new Set(repositories)], missing: missingOf(plain, choices) };
}

/**
 * どれか 1 つにでもオーケストレーターが入っているか。1 つも入っていると言えず、確かめられないものがあれば投げる
 * @param {string} worker
 * @param {string[]} repositories
 * @param {typeof fetch} send
 */
async function isAnyInstalled(worker, repositories, send) {
  const answers = await Promise.allSettled(
    repositories.map((repository) => isInstalled(worker, repository, send)),
  );
  if (answers.some((answer) => answer.status === "fulfilled" && answer.value)) return true;
  const failed = answers.find((answer) => answer.status === "rejected");
  if (failed) throw failed.reason;
  return false;
}

/**
 * @param {any} input フックの標準入力の JSON
 * @param {{ env: Record<string, string | undefined>, claimed: boolean, originOf?: (dir: string) => string, fetch?: typeof fetch }} place
 * @returns {Promise<string | null>} 断る理由
 */
export async function askRefusal(
  input,
  { env, claimed, originOf = readOrigin, fetch: send = fetch },
) {
  if (!env.FACTORY_WORKER_URL || claimed) return null;
  const ask = readAsk(input);
  if (ask === null || ask.missing.length === 0) return null;
  const here = () => nameOfRemote(originOf(input.cwd ?? process.cwd()));
  const repositories =
    ask.repositories.length > 0 ? ask.repositories : [here()].filter((name) => name !== undefined);
  if (!(await isAnyInstalled(env.FACTORY_WORKER_URL, repositories, send))) return null;
  return `PR の承認を頼むのに、次が足りない（番号と題だけでは、頼まれた人が「この PR は何か」を聞き返すことになる）:
${ask.missing.map((part) => `- ${part}`).join("\n")}
PR の本文の「決めてほしいこと」と「変更前と変更後」から写し、経緯もコードも知らない人に通じる言葉で書いて、出し直す。
「何が変わるか:」「決めること:」「おすすめ:」を、行の頭か表の見出しに置く（文の途中の語は数えない）。カードでは、問い・選択肢の説明・理由の欄の頭に置く。「決めること」は、2 つ以上の選択肢のそれぞれに説明があればよい。`;
}

if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename)
  await runHook(askRefusal);
