// 会話へ PR の承認を頼む文かカードを出す前に、持ち主が聞き返さずに決められるだけの説明があるかを見る。
// 機械で見られるのは見出しか語があるかまでで、中身が伝わるかは見ない。誤って止めると会話が止まるので、読み切れない形は通す。
// 道具の欄の名前は決め打ちにしない（公開の文書に定義が無く、変わっても気付けないため）。

import { realpathSync } from "node:fs";

import { isInstalled, nameOfRemote, readOrigin, runHook } from "./guard.mjs";

const PULL_URL = /github\.com\/(?<name>[\w.-]+\/[\w.-]+)\/pull\/\d+/giu;
/** 番号だけの `#12` は Issue と区別できないので当てない。`PR 3 件` は数 */
const PULL_NUMBER =
  /(?<![a-z])(?:PRs?|pull requests?|プルリクエスト|プルリク) ?(?:番号 ?)?[#＃]? ?\d+(?!\d| ?[件本つ個])/iu;

/** 書き方の違いを先にそろえ、見分けの正規表現を短くする。上から順に当てる */
const SPELLINGS = /** @type {const} */ ([
  [/\bapprove\b|アプルーブ/giu, "承認"],
  [/下さ/gu, "くださ"],
  [/頂/gu, "いただ"],
  [/欲し/gu, "ほし"],
  [/致し/gu, "いたし"],
  [/宜し/gu, "よろし"],
  [/良い/gu, "よい"],
]);
/** 節に分ける前に、承認の語の周りだけをつなげる（空白を除いた文に当てる） */
const JOINS = /** @type {const} */ ([
  // 「承認（Approve）」のような併記
  [/承認[（(]承認[）)]/gu, "承認"],
  [/承認(?:する)?ボタン/gu, "承認"],
  [/承認[と・]マージ/gu, "承認"],
  [/承認を?(?:押し|付け|つけ)て/gu, "承認して"],
  [/承認して(?:から)?、?マージして/gu, "承認して"],
  [/(?<=承認(?:だけ|のほど)?[をのがは]?|承認するか(?:どうか)?)、/gu, ""],
]);

/**
 * 節の終わりが、はっきりした頼みか、承認待ちだと言い切る形のときだけ当てる。
 * ほかの言い方（「承認待ちの PR は…」「承認待ちになります」など）は通す。頼むものの無い報告を止めると、書き直しようがないため
 */
const ASKS = [
  // 承認してください・承認をよろしくお願いします
  /承認(?:だけ|のほど)?[をのがは]?(?:して)?(?:おいて)?(?:ください(?:ませ)?|(?:よろしく)?お?願い(?:(?:いた)?します|ます|です)?)$/u,
  // 承認していただけますか・承認をもらえませんか
  /承認[をのがは]?(?:して)?(?:いただけ|もらえ|くれ|ください|お願いでき)(?:ます|ません|る|ない)?(?:(?:でしょう)?か[?？]?|[?？])$/u,
  // 承認してほしいです・承認をお願いしたいのです
  /承認[をのがは]?(?:して)?(?:いただきたい|もらいたい|ほしい|お願いしたい)(?:と思います|[のん]?です)?$/u,
  // 承認していただけると助かります
  /承認[をのがは]?(?:して)?(?:いただけ|もらえ)(?:る|ます|れば|たら)?と?(?:助か|幸い|うれし|嬉し|ありがた)/u,
  // 承認してよいですか・承認してもいい？
  /承認して(?:もらって)?も?(?:(?:よ|い|よろし)い|大丈夫)(?:(?:です|でしょう)か[?？]?|[?？])$/u,
  /承認しても?(?:構|かま)いませんか[?？]?$/u,
  /承認(?:し|でき)(?:ます|ません)か[?？]?$/u,
  /承認(?:する|しても?[よい]い)か(?:どうか)?を?ご?(?:決めて|選んで|教えて|判断(?:して)?)ください$/u,
  // PR #12 は承認待ちです・PR #12 の承認を待っています
  /承認待ち(?:の状態)?です$|[はがも]承認待ち$/u,
  /承認を?お?待(?:って|ちして)(?:い|おり)ます$/u,
  // 「この種類の PR は承認が必要です」のような決まりの説明と分けるため、番号の付いた PR の話だけに限る
  /(?:(?:PR|プルリク)[^はがも]*\d|^)[はがも](?:あなたの|持ち主の)?承認が必要です$/iu,
  /(?:please|canyou|couldyou)(?:reviewand)?承認/iu,
  /(?<!longer)(?:needs|requires|isawaiting|iswaitingfor)(?:your)?approval$/iu,
];
/** カードの選択肢。「Approve」「A（承認）」のような名前だけで、承認を頼んでいると分かる */
const APPROVE_OPTION =
  /^(?:はい[、,]?|[A-Z\d]案?[.．:：)）(（]*)?(?:PR[#＃]?\d+を)?承認(?:する|します)?(?:[^\p{L}\p{N}]|$)/iu;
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

/**
 * @param {string} text
 * @param {readonly (readonly [RegExp, string])[]} rules
 */
const rewrite = (text, rules) =>
  rules.reduce((rest, [from, to]) => rest.replaceAll(from, to), text);

/** かぎ括弧で囲んだ、ボタンの名前と見出しの語。断る文がかぎ括弧で見せるので、そのまま写しても数える */
const QUOTED_LABEL =
  /[「『]((?:承認(?:する|ボタン)?|何が(?:どう)?変わるか|決め(?:る|てほしい)こと|(?:AI\s*の\s*)?(?:おすすめ|お勧め|推奨))[:：]?)[」』]/gu;

/**
 * 語の途中に入って見分けを外す飾り（太字・コード・リンク）を外す。かぎ括弧の中は、PR の題などの引用なので消す
 * @param {string} body
 */
const plainOf = (body) =>
  rewrite(body, SPELLINGS)
    .replaceAll(/\[([^[\]\n]*)\]\([^()\s]*\)/gu, "$1")
    .replaceAll(/[*_`~]/gu, "")
    .replaceAll(QUOTED_LABEL, "$1")
    .replaceAll(/「[^「」\n]*」|『[^『』\n]*』/gu, "");

/**
 * 記号と改行で区切った節。空白は除く（日本語と英字の間の空白は、人によって有る無しが違うため）
 * @param {string} plain
 */
function clausesOf(plain) {
  const packed = plain
    .replaceAll(/https?:\/\/[!-~]+/gu, " PR#0 ")
    // 「承認してください PR #12」のように、句点を置かずに続ける書き方
    .replaceAll(/(?<=ください|です|ます)[^\S\n]+/gu, "。")
    .replaceAll(/[^\S\n]+/gu, "");
  const clauses = rewrite(packed, JOINS).match(/[\p{L}\p{N}#＃]+[?？]?/gu) ?? [];
  return clauses.map((clause) => clause.replace(/(?<=です|ます|ください|たい|ほしい)(?:が|けど|けれど)?[ねよ]?$/u, ""));
}

/** @param {string} plain */
const asksApproval = (plain) =>
  clausesOf(plain).some((clause) => ASKS.some((ask) => ask.test(clause)));

/** @param {string} name */
const isApproveOption = (name) =>
  APPROVE_OPTION.test(rewrite(bare(plainOf(name)).replaceAll(/\s/gu, ""), JOINS));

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
  const named = choices.flat().some(([name = ""]) => isApproveOption(name));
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
