import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { type KeyboardEvent, useState } from "react";

import { Badge } from "@/components/ui/badge";

import type { Span } from "../lib/trace-api.ts";
import { formatDuration, isFailed, moveOf, rangeOf, type Row, rowsOf } from "../lib/trace-tree.ts";
import { formatTime, JOB_WORDS } from "../lib/words.ts";

type Kind = Row["node"]["kind"];
/** 名前だけで分かるものは null */
const KIND_WORDS: Record<Exclude<Kind, "agent">, string | null> = {
  run: "自動の回",
  calls: null,
  ai_call: "AI の呼び出し",
  tool: "道具",
  local_check: "ローカルの検査",
  push: "push",
  check: "GitHub のチェック",
  queue: "マージの列",
};
const RESULT_WORDS = { success: "成功", failure: "失敗", rejected: "突き返し" } as const;

const MAIN_TONE = "text-trace-main";
const KIND_TONES: Partial<Record<Kind, string>> = {
  agent: MAIN_TONE,
  calls: MAIN_TONE,
  ai_call: MAIN_TONE,
  tool: MAIN_TONE,
  local_check: "text-trace-local",
  check: "text-trace-check",
  queue: "text-trace-queue",
};
/** 数が決まらないので繰り返す。見分けは、名前の番号でもつく */
const SUBAGENT_TONES = ["text-trace-sub-1", "text-trace-sub-2", "text-trace-sub-3"] as const;

function toneOf({ node: { kind }, subagent }: Row): string {
  if (subagent !== null) return SUBAGENT_TONES[subagent % SUBAGENT_TONES.length] ?? "";
  return KIND_TONES[kind] ?? "text-muted-foreground";
}

type Words = readonly [name: string, kind: string | null];

function agentWords({ name, role }: Extract<Span, { kind: "agent" }>, subagent: number): Words {
  if (role === "main") return ["本体", null];
  if (name === "unknown-subagent") return ["サブエージェント（どれかは記録なし）", null];
  return [`サブエージェント ${subagent + 1}`, role === "review" ? "レビュー" : "役目は記録なし"];
}

function runWords({ name, cost_basis: basis }: Extract<Span, { kind: "run" }>): Words {
  // 人と進めた分の名前は、セッションの ID
  return basis === null
    ? [JOB_WORDS[name] ?? name, KIND_WORDS.run]
    : ["人と進めたセッション", null];
}

function wordsOf({ node, subagent }: Row): Words {
  if (node.kind === "agent") return agentWords(node, subagent ?? 0);
  if (node.kind === "run") return runWords(node);
  // push の名前は commit の SHA
  return [node.kind === "push" ? node.name.slice(0, 7) : node.name, KIND_WORDS[node.kind]];
}

function lengthOf({ kind, start, end }: Row["node"]): string {
  if (kind === "push") return "時刻だけ";
  if (start === null) return "始まりの記録なし";
  return end === null ? "終わりの記録なし" : formatDuration(end - start);
}

/** いちばん深い、サブエージェントの下の AI の呼び出しまで字下げする */
const INDENTS = ["pl-0", "pl-3", "pl-6", "pl-9", "pl-12"] as const;

const without = (ids: ReadonlySet<string>, id: string): ReadonlySet<string> =>
  new Set([...ids].filter((one) => one !== id));

/** 開け閉めと、キーボードで今いる行 */
function useTree(spans: readonly Span[]) {
  const [toggled, setToggled] = useState<ReadonlySet<string>>(new Set());
  const [active, setActive] = useState<string | null>(null);
  const rows = rowsOf(spans, toggled);
  const found = rows.findIndex(({ node }) => node.id === active);
  const toggle = ({ node, open }: Row) => {
    if (open === null) return;
    setToggled((ids) => (ids.has(node.id) ? without(ids, node.id) : new Set([...ids, node.id])));
  };
  return { rows, at: Math.max(found, 0), toggle, setActive };
}

export function TraceTree({ spans }: Readonly<{ spans: readonly Span[] }>) {
  const { rows, at, toggle, setActive } = useTree(spans);
  const range = rangeOf(spans) ?? { from: 0, to: 0 };
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const move = moveOf(rows, at, event.key);
    if (move === null) return;
    event.preventDefault();
    if ("toggle" in move) toggle(move.toggle);
    else event.currentTarget.querySelectorAll<HTMLElement>("tr")[move.to]?.focus();
  };
  return (
    <table role="treegrid" aria-label="スパン" className="w-full table-fixed">
      <Heading length={range.to - range.from} />
      <tbody onKeyDown={onKeyDown}>
        {rows.map((row, i) => (
          <tr
            key={row.node.id}
            aria-level={row.level}
            aria-expanded={row.open ?? undefined}
            tabIndex={i === at ? 0 : -1}
            onFocus={() => setActive(row.node.id)}
            onClick={() => toggle(row)}
            className="border-t -outline-offset-2 hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-ring [&[aria-expanded]]:cursor-pointer"
          >
            <Name row={row} />
            <Bar row={row} range={range} />
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Heading({ length }: Readonly<{ length: number }>) {
  return (
    <thead className="text-left text-xs text-muted-foreground">
      <tr>
        <th scope="col" className="w-3/5 px-(--card-spacing) py-2 font-normal @2xl/main:w-2/5">
          名前と結果
        </th>
        <th scope="col" className="py-2 pr-(--card-spacing) font-normal tabular-nums">
          <span className="flex justify-between">
            <span>0</span>
            <span>{formatDuration(length)}</span>
          </span>
        </th>
      </tr>
    </thead>
  );
}

function Name({ row }: Readonly<{ row: Row }>) {
  const [name, kind] = wordsOf(row);
  const { result } = row.node;
  const Chevron = row.open === true ? ChevronDownIcon : ChevronRightIcon;
  return (
    <td className="px-(--card-spacing) py-2">
      <div className={`flex gap-1.5 ${INDENTS[Math.min(row.level, INDENTS.length) - 1]}`}>
        <Chevron className={`mt-0.5 size-4 shrink-0 ${row.open === null ? "invisible" : ""}`} />
        <span className={`mt-1.5 size-2 shrink-0 rounded-full bg-current ${toneOf(row)}`} />
        <div className="min-w-0">
          <p className="wrap-anywhere">{name}</p>
          <p className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
            {kind}
            {result !== null && (
              <Badge variant={isFailed(row.node) ? "destructive" : "success"}>
                {RESULT_WORDS[result]}
              </Badge>
            )}
          </p>
        </div>
      </div>
    </td>
  );
}

type BarProps = Readonly<{ row: Row; range: { from: number; to: number } }>;

/** 短いスパンも見えるだけの幅（%） */
const THIN = 1;

/** 位置は SVG の属性で決める（CSP の style-src で、style 属性は使えない） */
function Bar({ row, range: { from, to } }: BarProps) {
  const { node } = row;
  const { start, end } = node;
  const percent = (at: number) => ((at - from) / Math.max(to - from, 1)) * 100;
  // 終わっていない（か、記録の無い）ものは、右の端まで伸ばす
  const [left, right] = [percent(start ?? end ?? from), percent(end ?? to)];
  const width = Math.max(right - left, THIN);
  const hasTime = start !== null || end !== null;
  return (
    <td className="py-2 pr-(--card-spacing)">
      <svg
        aria-hidden="true"
        className={`h-3 w-full ${isFailed(node) ? "text-destructive" : toneOf(row)}`}
      >
        <rect width="100%" height="1" y="5.5" className="fill-border" />
        {hasTime && (
          <rect
            x={`${Math.min(left, 100 - width)}%`}
            width={`${width}%`}
            height="100%"
            rx="2"
            fill="currentColor"
          >
            <title>{[start, end].map((at) => at && formatTime(at)).join(" 〜 ")}</title>
          </rect>
        )}
      </svg>
      <p className="text-xs text-muted-foreground tabular-nums">{lengthOf(node)}</p>
    </td>
  );
}
