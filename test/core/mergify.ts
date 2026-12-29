/**
 * `.mergify.yml` を読む。テスト（fix.test.ts・harden.test.ts）が使い回す。
 * 設定で使う YAML の一部（入れ子の対応・文字列の並び・対応の並び・"..." の文字列）だけを読み、
 * それ以外の書き方（流れの形 `[...]`・`{...}`・複数行の文字列・タブの字下げ・並びの外の値など）は投げる。
 * YAML の読み手を依存に足さないため（設定の形が変わったら、ここも合わせる）。
 */
import { readFileSync } from "node:fs";

export type Yaml = string | Yaml[] | { [key: string]: Yaml };

type Line = { indent: number; text: string; no: number };

function scalar(raw: string, no: number): string {
  const text = raw.trim();
  if (text.startsWith('"')) {
    if (!/^"[^"\\]*"$/u.test(text)) throw new Error(`${no} 行: 読めない文字列 ${text}`);
    return text.slice(1, -1);
  }
  if (text === "" || /^[[{|>&*!'%@`]/u.test(text) || /\s#/u.test(text)) {
    throw new Error(`${no} 行: この読み手では読まない値 ${text}`);
  }
  return text;
}

function lines(source: string): Line[] {
  const out: Line[] = [];
  source.split("\n").forEach((raw, i) => {
    const no = i + 1;
    if (raw.includes("\t")) throw new Error(`${no} 行: タブ`);
    const text = raw.trimEnd();
    const body = text.trimStart();
    if (body === "" || body.startsWith("#")) return;
    out.push({ indent: text.length - body.length, text: body, no });
  });
  return out;
}

const KEY = /^([A-Za-z_][\w-]*):(?:\s(.*))?$/u;

/** 「key: value」の value（無ければ空） */
const inlineValue = (m: RegExpExecArray): string => (m[2] ?? "").trimStart();

/** lines[at] から、字下げ indent の塊を読む。返すのは値と、次に読む位置 */
function block(ls: Line[], at: number, indent: number): [Yaml, number] {
  const first = ls[at];
  if (first === undefined || first.indent !== indent) throw new Error("空の塊");
  return first.text.startsWith("- ") ? listBlock(ls, at, indent) : mapBlock(ls, at, indent);
}

/** 「- key: value」で始まる対応を読む。続きの鍵は、「- 」の後ろの位置にそろう */
function itemMap(ls: Line[], at: number, indent: number): [Yaml, number] {
  const { text, no } = ls[at];
  const inner = indent + 2;
  const rest: Line[] = [{ indent: inner, text: text.slice(2), no }];
  let i = at + 1;
  while (i < ls.length && ls[i].indent >= inner) rest.push(ls[i++]);
  const [map, used] = block(rest, 0, inner);
  if (used !== rest.length) throw new Error(`${no} 行: 読み残し`);
  return [map, i];
}

function listBlock(ls: Line[], at: number, indent: number): [Yaml[], number] {
  const list: Yaml[] = [];
  let i = at;
  while (i < ls.length && ls[i].indent === indent) {
    const line = ls[i];
    if (!line.text.startsWith("- ")) throw new Error(`${line.no} 行: 並びの中に並びでない行`);
    const item = line.text.slice(2);
    if (KEY.test(item)) {
      const [map, after] = itemMap(ls, i, indent);
      list.push(map);
      i = after;
    } else {
      list.push(scalar(item, line.no));
      i++;
    }
  }
  return [list, i];
}

/** 値が次の行から始まる鍵 ls[at] の、値の塊を読む */
function nestedValue(ls: Line[], at: number, key: string): [Yaml, number] {
  const { indent, no } = ls[at];
  const next = ls[at + 1];
  if (next === undefined || next.indent <= indent) throw new Error(`${no} 行: ${key} が空`);
  return block(ls, at + 1, next.indent);
}

function mapBlock(ls: Line[], at: number, indent: number): [Record<string, Yaml>, number] {
  const map: Record<string, Yaml> = {};
  let i = at;
  while (i < ls.length && ls[i].indent === indent) {
    const line = ls[i];
    const m = KEY.exec(line.text);
    if (m === null) throw new Error(`${line.no} 行: 鍵の行でない ${line.text}`);
    const key = m[1];
    if (key in map) throw new Error(`${line.no} 行: 同じ鍵 ${key}`);
    const inline = inlineValue(m);
    [map[key], i] = inline === "" ? nestedValue(ls, i, key) : [scalar(inline, line.no), i + 1];
  }
  return [map, i];
}

export function parseYaml(source: string): Yaml {
  const ls = lines(source);
  const [value, used] = block(ls, 0, 0);
  if (used !== ls.length) throw new Error(`${ls[used].no} 行: 字下げがそろわない`);
  return value;
}

const isMap = (v: Yaml | undefined): v is Record<string, Yaml> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function strings(v: Yaml | undefined, what: string): string[] {
  if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) {
    throw new Error(`${what} が文字列の並びでない`);
  }
  return v as string[];
}

export type MergifyConfig = {
  top: string[];
  /** merge_protections の規則のうち、AI が作った PR に当たるもの */
  protection: { if: string[]; success: string[] };
  protectionCount: number;
  /** merge_protections の 2 つ目からの規則（main の必須チェック） */
  mainProtections: { name: string; if: string[]; success: string[] }[];
  /** merge_protections_settings.auto_merge_conditions のうち、`or` の外の条件 */
  autoMerge: string[];
  /** auto_merge_conditions の `or` ごとの、中の条件 */
  autoMergeAny: string[][];
  /** queue_rules の default */
  queue: QueueRule;
  /** queue_rules の release（版の PR。`@mergifyio queue` のコメントでだけ入る） */
  releaseQueue: QueueRule;
  /** queue_rules の owner（持ち主の PR） */
  ownerQueue: QueueRule;
  queueCount: number;
  priorityRules: Record<string, Yaml>[];
  /** merge_queue（列の全体の設定） */
  mergeQueue: Yaml | undefined;
  /** commands_restrictions.queue.conditions */
  queueCommand: string[];
};

type QueueRule = {
  name: string;
  mergeMethod: string;
  checksTimeout: Yaml | undefined;
  batchSize: Yaml | undefined;
  /** queue_conditions のうち、`or` の外の条件 */
  queue: string[];
  /** queue_conditions の `or` ごとの、中の条件 */
  queueAny: string[][];
  merge: string[];
};

function queueRule(rules: Yaml[], name: string): QueueRule {
  const rule = rules.find((r) => isMap(r) && r.name === name);
  if (!isMap(rule)) throw new Error(`queue_rules に ${name} が無い`);
  const queue = splitOr(rule.queue_conditions, `${name}.queue_conditions`);
  return {
    name: String(rule.name),
    mergeMethod: String(rule.merge_method),
    checksTimeout: rule.checks_timeout,
    batchSize: rule.batch_size,
    queue: queue.all,
    queueAny: queue.any,
    merge: strings(rule.merge_conditions, `${name}.merge_conditions`),
  };
}

/** 条件の並びを、`or` の外の条件と、`or` ごとの中の条件に分ける。`or` のほかの入れ子があれば投げる */
function splitOr(v: Yaml | undefined, what: string): { all: string[]; any: string[][] } {
  if (!Array.isArray(v)) throw new Error(`${what} が並びでない`);
  const all: string[] = [];
  const any: string[][] = [];
  for (const x of v) {
    if (typeof x === "string") all.push(x);
    else if (isMap(x) && Object.keys(x).join(",") === "or") any.push(strings(x.or, `${what}.or`));
    else throw new Error(`${what} の入れ子が or でない`);
  }
  return { all, any };
}

/** 形が違えば投げる */
export function readMergify(source: string): MergifyConfig {
  const root = parseYaml(source);
  if (!isMap(root)) throw new Error("一番上が対応でない");
  const settings = root.merge_protections_settings;
  if (!isMap(settings)) throw new Error("merge_protections_settings が無い");
  const protections = root.merge_protections;
  if (!Array.isArray(protections) || protections.length === 0 || !isMap(protections[0])) {
    throw new Error("merge_protections の規則が無い");
  }
  const protection = protections[0];
  const rules = root.queue_rules;
  if (!Array.isArray(rules)) throw new Error("queue_rules が並びでない");
  const commands = root.commands_restrictions;
  const queueCommand = isMap(commands) ? commands.queue : undefined;
  if (!isMap(queueCommand)) throw new Error("commands_restrictions.queue が無い");
  const autoMerge = splitOr(settings.auto_merge_conditions, "auto_merge_conditions");
  return {
    top: Object.keys(root),
    protection: {
      if: strings(protection.if, "merge_protections[0].if"),
      success: strings(protection.success_conditions, "merge_protections[0].success_conditions"),
    },
    protectionCount: protections.length,
    mainProtections: protections.slice(1).map((p, i) => {
      if (!isMap(p)) throw new Error(`merge_protections[${i + 1}] が対応でない`);
      return {
        name: String(p.name),
        if: strings(p.if, `merge_protections[${i + 1}].if`),
        success: strings(p.success_conditions, `merge_protections[${i + 1}].success_conditions`),
      };
    }),
    autoMerge: autoMerge.all,
    autoMergeAny: autoMerge.any,
    queue: queueRule(rules, "default"),
    releaseQueue: queueRule(rules, "release"),
    ownerQueue: queueRule(rules, "owner"),
    queueCount: rules.length,
    priorityRules: Array.isArray(root.priority_rules) ? root.priority_rules.filter(isMap) : [],
    mergeQueue: root.merge_queue,
    queueCommand: strings(queueCommand.conditions, "commands_restrictions.queue.conditions"),
  };
}

export const mergifyConfig = (): MergifyConfig =>
  readMergify(readFileSync(new URL("../../.mergify.yml", import.meta.url), "utf8"));
