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

const KEY = /^([A-Za-z_][\w-]*):(?:\s+(.*))?$/u;

/** lines[at] から、字下げ indent の塊を読む。返すのは値と、次に読む位置 */
function block(ls: Line[], at: number, indent: number): [Yaml, number] {
  const first = ls[at];
  if (first === undefined || first.indent !== indent) throw new Error("空の塊");
  if (first.text.startsWith("- ")) {
    const list: Yaml[] = [];
    let i = at;
    while (i < ls.length && ls[i].indent === indent) {
      const line = ls[i];
      if (!line.text.startsWith("- ")) throw new Error(`${line.no} 行: 並びの中に並びでない行`);
      const item = line.text.slice(2);
      if (KEY.test(item)) {
        // 「- key: value」で始まる対応。続きの鍵は、「- 」の後ろの位置にそろう
        const inner = indent + 2;
        const rest: Line[] = [{ indent: inner, text: item, no: line.no }];
        let j = i + 1;
        while (j < ls.length && ls[j].indent >= inner) rest.push(ls[j++]);
        const [map, used] = block(rest, 0, inner);
        if (used !== rest.length) throw new Error(`${line.no} 行: 読み残し`);
        list.push(map);
        i = j;
      } else {
        list.push(scalar(item, line.no));
        i++;
      }
    }
    return [list, i];
  }
  const map: Record<string, Yaml> = {};
  let i = at;
  while (i < ls.length && ls[i].indent === indent) {
    const line = ls[i];
    const m = KEY.exec(line.text);
    if (m === null) throw new Error(`${line.no} 行: 鍵の行でない ${line.text}`);
    const key = m[1];
    if (key in map) throw new Error(`${line.no} 行: 同じ鍵 ${key}`);
    if (m[2] !== undefined && m[2] !== "") {
      map[key] = scalar(m[2], line.no);
      i++;
      continue;
    }
    const next = ls[i + 1];
    if (next === undefined || next.indent <= indent) throw new Error(`${line.no} 行: ${key} が空`);
    const [value, after] = block(ls, i + 1, next.indent);
    map[key] = value;
    i = after;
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
  /** merge_protections の規則のうち、係の PR に当たるもの */
  protection: { if: string[]; success: string[] };
  protectionCount: number;
  /** merge_protections_settings.auto_merge_conditions */
  autoMerge: string[];
  /** queue_rules の default */
  queue: { name: string; mergeMethod: string; keys: string[]; queue: string[]; merge: string[] };
  queueCount: number;
  /** pull_request_rules（衝突を知らせる規則だけ。無ければ null） */
  rules: { name: string; conditions: string[]; actions: string[]; message: string }[] | null;
};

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
  const rule = rules.find((r) => isMap(r) && r.name === "default");
  if (!isMap(rule)) throw new Error("queue_rules に default が無い");
  const prRules = root.pull_request_rules;
  if (prRules !== undefined && !Array.isArray(prRules))
    throw new Error("pull_request_rules が並びでない");
  return {
    top: Object.keys(root),
    protection: {
      if: strings(protection.if, "merge_protections[0].if"),
      success: strings(protection.success_conditions, "merge_protections[0].success_conditions"),
    },
    protectionCount: protections.length,
    autoMerge: strings(settings.auto_merge_conditions, "auto_merge_conditions"),
    queue: {
      name: String(rule.name),
      mergeMethod: String(rule.merge_method),
      keys: Object.keys(rule),
      queue: strings(rule.queue_conditions, "queue_conditions"),
      merge: strings(rule.merge_conditions, "merge_conditions"),
    },
    queueCount: rules.length,
    rules:
      prRules === undefined
        ? null
        : prRules.map((r, i) => {
            if (!isMap(r) || !isMap(r.actions)) throw new Error(`pull_request_rules[${i}] の形`);
            const comment = r.actions.comment;
            return {
              name: String(r.name),
              conditions: strings(r.conditions, `pull_request_rules[${i}].conditions`),
              actions: Object.keys(r.actions),
              message: isMap(comment) && typeof comment.message === "string" ? comment.message : "",
            };
          }),
  };
}

export const mergifyConfig = (): MergifyConfig =>
  readMergify(readFileSync(new URL("../../.mergify.yml", import.meta.url), "utf8"));
