import { ErrorNote } from "@/components/error-note";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";

import {
  type PortOrderRequest,
  type PortOrders,
  portOrdersQuery,
  type PortUse,
  type RepositoryPortOrder,
  savePortOrder,
} from "../lib/port-order-api.ts";
import { useSave } from "../lib/use-save.ts";

const CHOICES = [
  {
    order: "first",
    label: "上から順",
    note: "いつも 1 番めから使い、使えないときや残りが少ないときに、次を使います。",
  },
  {
    order: "rotate",
    label: "交互",
    note: "最後に使ったのがいちばん古い Claude のアカウントから使います。アカウントの名前を登録していない起動用 API は、1 つずつ別のアカウントとして数えます。",
  },
] as const satisfies readonly Record<"order" | "label" | "note", string>[];

const wordOf = (order: PortUse | null): string => {
  if (order === null) return "分かりません（本体の Worker から、まだ伝わっていません）";
  return CHOICES.find((choice) => choice.order === order)?.label ?? "残りの多い順";
};

const withOrder = (all: PortOrders, { repository, order }: PortOrderRequest): PortOrders => ({
  ...all,
  repositories: all.repositories.map((r) => (r.repository === repository ? { ...r, order } : r)),
});

type Props = Readonly<{ account: string; row: RepositoryPortOrder }>;

/** どの起動用 API から使うか。全員の起動に効くので、管理しない人には、今の使い方だけを見せる */
export function PortOrderChoice({ account, row }: Props) {
  const { admin, order } = row;
  const listed = CHOICES.some((choice) => choice.order === order);
  const notes = CHOICES.filter((choice) => admin || choice.order === order);
  return (
    <section className="grid gap-2 pt-2" aria-label="起動用 API の使い方">
      <h4 className="text-sm font-medium">使い方</h4>
      {admin && <Choice account={account} row={row} />}
      {/* 選ぶ欄に無い使い方は、どれも選んでいない姿になるので、文で補う */}
      {!(admin && listed) && <p className="text-sm">今の使い方: {wordOf(order)}</p>}
      {admin && order === "most-room" && (
        <p className="text-sm text-warning-text">
          ほかの使い方を選ぶと、この画面からは「残りの多い順」に戻せません。
        </p>
      )}
      {notes.length > 0 && (
        <dl className="grid gap-1 text-xs text-muted-foreground">
          {notes.map(({ label, note }) => (
            <div key={label}>
              <dt className="inline font-medium">{label}: </dt>
              <dd className="inline">{note}</dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );
}

function Choice({ account, row: { repository, order } }: Props) {
  const save = useSave({
    queryKey: portOrdersQuery(account).queryKey,
    save: (asked: PortOrderRequest) => savePortOrder(account, asked),
    apply: withOrder,
    onDone: () => {},
  });
  return (
    <>
      <ToggleGroup
        aria-label={`${repository} の起動用 API の使い方`}
        className="grid w-full grid-cols-2 rounded-lg bg-muted p-1 sm:w-fit"
        disabled={save.isPending}
        value={order === null ? [] : [order]}
        onValueChange={([chosen]) => {
          const to = CHOICES.find((choice) => choice.order === chosen);
          if (to !== undefined) save.mutate({ repository, order: to.order, shown: order });
        }}
      >
        {CHOICES.map((choice) => (
          <ToggleGroupItem
            key={choice.order}
            value={choice.order}
            className="h-10 text-muted-foreground aria-pressed:bg-primary aria-pressed:text-primary-foreground aria-pressed:shadow-sm sm:h-8"
          >
            {choice.label}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      <ErrorNote error={save.error} />
    </>
  );
}
