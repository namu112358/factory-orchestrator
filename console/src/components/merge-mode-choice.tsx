import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { ErrorNote, QueryErrorNote } from "@/components/error-note";
import { MergeModeConfirm } from "@/components/merge-mode-confirm";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";

import {
  type RepositoryReviewTarget,
  type ReviewTarget,
  type ReviewTargets,
  reviewTargetsQuery,
  saveReviewTarget,
} from "../lib/api.ts";
import { useSave } from "../lib/use-save.ts";
import { formatShortTime } from "../lib/words.ts";

/** 人の確認が多い順。limits は、選ぶ前に支払い先の上限の確かめが要る段 */
const TARGETS = [
  {
    target: "all",
    label: "すべて",
    limits: false,
    sees: "下の段の全部と、動きの変わらない PR（整理・テスト・文書）。",
  },
  {
    target: "behavior",
    label: "振る舞いの変更",
    limits: false,
    sees: "下の段の全部と、動きが変わる PR・費用が増える PR。",
  },
  {
    target: "high-risk",
    label: "高危険度のみ",
    limits: true,
    sees: "下の段の全部と、守りを弱める PR・リスクの高い PR のうち、取り消しの PR で元に戻るもの。",
  },
  {
    target: "irreversible",
    label: "不可逆のみ",
    limits: true,
    sees: "取り消しの PR では元に戻らない PR と、戻ると言い切れない PR。",
  },
] as const satisfies readonly {
  target: ReviewTarget;
  label: string;
  limits: boolean;
  sees: string;
}[];

type Asked = {
  repository: string;
  target: ReviewTarget;
  shown: string | null;
  limits_checked: boolean;
};

const withTarget = (all: ReviewTargets, { repository, target }: Asked): ReviewTargets => ({
  ...all,
  repositories: all.repositories.map((r) =>
    r.repository === repository
      ? {
          ...r,
          value: target,
          target,
          costs_wait: false,
          unread: false,
          changed_by: null,
          changed_at: null,
        }
      : r,
  ),
});

type Props = Readonly<{ account: string; repository: string }>;

/** マージの前に人が見る PR と、AI が迷ったときに決める人を、1 つの設定で選ぶ */
export function MergeModeChoice({ account, repository }: Props) {
  const { data, error } = useQuery(reviewTargetsQuery(account));
  const row = data?.repositories.find((r) => r.repository === repository);
  // 台帳に行の無いリポジトリには、変える先が無い
  if (data !== undefined && row === undefined) return null;
  return (
    <section className="grid gap-2" aria-label="レビューする対象">
      <h3 className="text-sm font-medium">レビューする対象</h3>
      <p className="text-sm text-muted-foreground">
        マージの前に、人が見る PR を選びます。上の段は、下の段の確認内容をすべて含みます。
      </p>
      <QueryErrorNote error={error} />
      {row !== undefined && (
        <>
          {/* 前に読めた値が残っていても、読み直しに失敗したら、今の値とは言えない */}
          <Choice account={account} row={row} unread={row.unread || error !== null} />
          <Differences />
          <Notes row={row} />
        </>
      )}
    </section>
  );
}

type ChoiceProps = Readonly<{ account: string; row: RepositoryReviewTarget; unread: boolean }>;

/** 今の新しい値より確認が多い段へは、確かめずにすぐ戻せる（サーバーの needsLimitsCheck と同じ） */
function needsConfirm(value: string | null, to: ReviewTarget): boolean {
  const place = (target: string | null) => TARGETS.findIndex((one) => one.target === target);
  return TARGETS[place(to)]?.limits === true && place(value) <= place(to);
}

function Choice({ account, row, unread }: ChoiceProps) {
  // shown は、確かめを開いたときの値。開いている間の読み直しで替えると、ほかの人の変更を、断られずに上書きする
  const [asking, setAsking] = useState<Omit<Asked, "repository" | "limits_checked"> | null>(null);
  const save = useSave({
    queryKey: reviewTargetsQuery(account).queryKey,
    save: (asked: Asked) => saveReviewTarget(account, asked),
    apply: withTarget,
    onDone: () => setAsking(null),
  });
  const { repository, value } = row;
  const choose = (target: ReviewTarget) => {
    const asked = { target, shown: value };
    if (needsConfirm(value, target)) setAsking(asked);
    else save.mutate({ repository, ...asked, limits_checked: false });
  };
  return (
    <>
      <TargetToggle
        label={`${repository} のレビューする対象`}
        now={unread ? null : row.target}
        value={value}
        disabled={!row.admin || save.isPending}
        onChoose={choose}
      />
      <ErrorNote error={save.error} />
      <NowNote row={row} unread={unread} />
      {asking !== null && (
        <MergeModeConfirm
          target={asking.target}
          repository={repository}
          pending={save.isPending}
          onConfirm={() => save.mutate({ repository, ...asking, limits_checked: true })}
          onClose={() => setAsking(null)}
        />
      )}
    </>
  );
}

type ToggleProps = Readonly<{
  label: string;
  now: ReviewTarget | null;
  value: string | null;
  disabled: boolean;
  onChoose: (to: ReviewTarget) => void;
}>;

function TargetToggle({ label, now, value, disabled, onChoose }: ToggleProps) {
  return (
    <ToggleGroup
      aria-label={label}
      orientation="vertical"
      className="grid w-full grid-cols-1 rounded-lg bg-muted p-1"
      disabled={disabled}
      value={now === null ? [] : [now]}
      onValueChange={([chosen]) => {
        // 選ばれている段を押すと空で届く。前の値のままなら、同じ段の新しい値へ選び直せるようにする
        const to = TARGETS.find(({ target }) => target === (chosen ?? now))?.target;
        if (to !== undefined && to !== value) onChoose(to);
      }}
    >
      {TARGETS.map(({ target, label: name }) => (
        <ToggleGroupItem
          key={target}
          value={target}
          className="h-10 text-muted-foreground aria-pressed:bg-primary aria-pressed:text-primary-foreground aria-pressed:shadow-sm sm:h-8"
        >
          {name}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}

function NowNote({ row, unread }: Omit<ChoiceProps, "account">) {
  if (unread) {
    return (
      <p className="text-sm text-warning-text">
        今の設定を読めないので、どの段で動いているかは分かりません。
      </p>
    );
  }
  if (row.target === null) {
    return (
      <p className="text-sm text-muted-foreground">
        まだ選んでいません。選ぶまで、「振る舞いの変更」として動きます。
      </p>
    );
  }
  if (!row.costs_wait) return null;
  return (
    <p className="text-sm text-warning-text">
      支払い先の上限をまだ確かめていないので、費用が増える PR
      は、今も人を待ちます。「高危険度のみ」を選び直して確かめると、待たなくなります。
    </p>
  );
}

function Differences() {
  return (
    <dl className="grid gap-3 rounded-lg border px-4 py-3 text-sm">
      {TARGETS.map(({ target, label, sees }) => (
        <div key={target}>
          <dt className="font-medium">{label}</dt>
          <dd className="text-muted-foreground">{sees}</dd>
        </div>
      ))}
    </dl>
  );
}

function Notes({ row }: Readonly<{ row: RepositoryReviewTarget }>) {
  return (
    <>
      <p className="text-xs text-muted-foreground">
        AI が迷ったときは、「すべて」「振る舞いの変更」では Issue で人に聞き、ほかの 2 つでは AI
        が決めて Issue と PR
        に残します（目的・守り・お金・好みに関わることと、取り消せないことは、どの段でも人に聞きます）。次に始まる
        AI から変わります。
      </p>
      <p className="text-xs text-muted-foreground">
        マージの止め方は、チェック merge-approval に、開いている PR では 1
        時間以内に出ます。止まるのは、マージの条件にこのチェックを入れたリポジトリだけです。
        {!row.admin && "変えられるのは、GitHub でそのリポジトリの Admin の権限を持つ人だけです。"}
      </p>
      {row.changed_at !== null && (
        <p className="text-xs text-muted-foreground">
          最後に変えた: {formatShortTime(row.changed_at)}　{row.changed_by}
        </p>
      )}
    </>
  );
}
