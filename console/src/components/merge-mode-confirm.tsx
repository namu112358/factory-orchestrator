import { useState } from "react";

import { ConfirmDialog } from "@/components/confirm-dialog";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";

import type { ReviewTargetRequest } from "../lib/api.ts";

const CHECKS = [
  "Claude Console で、月の上限を付けた",
  "Claude の契約の usage credits を切ってあるか、上限を付けた（入っていると、枠を超えても従量で続きます）",
  "レビューなど、ほかの有料のサービスにも、上限がある",
] as const;

const LIMITS =
  "費用が増える PR も待たせません。オーケストレーターは額を見ないので、使いすぎは支払い先の上限だけが止めます。後で上限を外すときは、先に「振る舞いの変更」か「すべて」へ戻してください（すぐ戻ります）。";

const STARTS = [
  [
    "聞かずに進むもの",
    "合図の無い Issue を拾う・計画・分割・実装（risk:severe・effort:high まで）。たまっている Issue も、保存の後すぐに見直して拾います。",
  ],
  [
    "変わらず人を待つもの",
    "答えの要る問い・risk:critical・effort:huge・.github/workflows/ と .claude/ の変更・書き込みの権限が無い人の書いた重い Issue・マージの前の承認・マイグレーション。",
  ],
  ["増えるもの", "Claude の使用量・Issue・PR。"],
  [
    "止め方",
    "「振る舞いの変更」か「すべて」に戻す（もう実装に回ったものは進みます）。急ぐなら、動かし方を「stop」にする。1 つだけなら、その Issue に next:human を付ける。",
  ],
] as const;

/** 前に入れた上限が無いときに、初めに出す数 */
const FIRST_PER_DAY = 20;

/** 確かめを開いたときに、画面に出ていた値と、選ぶ段 */
export type Asking = Omit<ReviewTargetRequest, "limits_checked" | "per_day">;

function wordsOf({ repository, target, shown }: Asking) {
  const irreversible = target === "irreversible";
  const name = irreversible ? "不可逆のみ" : "高危険度のみ";
  if (shown === target) {
    return {
      title: `${repository} で、1 日に自動で始める数の上限を決めますか？`,
      description: `「${name}」のまま、上限だけを変えます。`,
      action: "この上限にする",
    };
  }
  const merged = irreversible
    ? "取り消しの PR で元に戻る変更は、守りを弱める PR やリスクの高い PR でも、人が見ないままマージされるようになります。"
    : "守りを弱める PR とリスクの高い PR のほかは、人が見ないままマージされるようになります。";
  return {
    title: `${repository} を「${name}」にしますか？`,
    description: `${merged}${LIMITS}`,
    action: `「${name}」にする`,
  };
}

/** 1 以上の整数だけを読む（サーバーも同じものだけを受ける） */
function perDayOf(text: string): number | null {
  const number = Number(text);
  return /^\d+$/u.test(text) && number >= 1 && Number.isSafeInteger(number) ? number : null;
}

function Starts() {
  return (
    <dl className="grid gap-2 text-sm">
      {STARTS.map(([name, words]) => (
        <div key={name}>
          <dt className="font-medium">{name}</dt>
          <dd className="text-muted-foreground wrap-anywhere">{words}</dd>
        </div>
      ))}
    </dl>
  );
}

type Props = Readonly<{
  asking: Asking;
  pending: boolean;
  onConfirm: (answer: { per_day: number; limits_checked: boolean }) => void;
  onClose: () => void;
}>;

/** 支払い先の上限が本当にあるかは画面から確かめられないので、支払い先ごとに人が印を付けるまで送らせない */
export function MergeModeConfirm({ asking, onConfirm, ...props }: Props) {
  const [checked, setChecked] = useState<readonly string[]>([]);
  const [text, setText] = useState(String(asking.shown_per_day ?? FIRST_PER_DAY));
  const toggle = (check: string) =>
    setChecked((now) =>
      now.includes(check) ? now.filter((one) => one !== check) : [...now, check],
    );
  const perDay = perDayOf(text);
  // 上限を減らすだけなら、確かめを待たせない（費用を抑えるのを遅らせない）
  const lowers =
    asking.shown === asking.target && perDay !== null && perDay <= (asking.shown_per_day ?? 0);
  const limitsChecked = checked.length === CHECKS.length;
  return (
    <ConfirmDialog
      {...wordsOf(asking)}
      blocked={perDay === null || !(lowers || limitsChecked)}
      onConfirm={() =>
        perDay !== null && onConfirm({ per_day: perDay, limits_checked: limitsChecked })
      }
      {...props}
    >
      <Starts />
      <label className="grid gap-1 text-sm">
        <span className="font-medium">1 日に自動で始める数の上限（1 以上の整数）</span>
        <Input
          type="number"
          inputMode="numeric"
          min={1}
          step={1}
          aria-invalid={perDay === null}
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
        <span className="text-muted-foreground">
          人が頼んだものは数えません。priority:p0 は、上限に届いても始めます。
        </span>
      </label>
      {!lowers && (
        <fieldset className="grid gap-3 text-sm">
          <legend className="mb-2 font-medium">確かめたものに、印を付けてください</legend>
          {CHECKS.map((check) => (
            <label key={check} className="flex items-start gap-2">
              <Checkbox
                className="mt-0.5"
                checked={checked.includes(check)}
                onCheckedChange={() => toggle(check)}
              />
              {check}
            </label>
          ))}
        </fieldset>
      )}
    </ConfirmDialog>
  );
}
