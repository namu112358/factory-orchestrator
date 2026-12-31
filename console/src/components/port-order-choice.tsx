import type { ReactNode } from "react";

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
import { PORT_USES, portUseWord } from "../lib/port-order.ts";
import { useSave } from "../lib/use-save.ts";

const wordOf = (order: PortUse | null): string =>
  order === null ? "分かりません（本体の Worker から、まだ伝わっていません）" : portUseWord(order);

const withOrder = (all: PortOrders, { repository, order }: PortOrderRequest): PortOrders => ({
  ...all,
  repositories: all.repositories.map((r) => (r.repository === repository ? { ...r, order } : r)),
});

type Props = Readonly<{ account: string; row: RepositoryPortOrder }>;

/**
 * どの起動用 API から使うか。既定は、自分で選んでいない全員の起動に効くので、管理しない人には値だけを見せる。
 * children は、自分の分だけ選ぶ欄
 */
export function PortOrderChoice({ account, row, children }: Props & { children: ReactNode }) {
  const { admin, order } = row;
  const choosable = admin && PORT_USES.some((choice) => choice.order === order);
  return (
    <section className="grid gap-2 pt-2" aria-label="起動用 API の使い方">
      <h4 className="text-sm font-medium">使い方</h4>
      {/* 選ぶ欄に無い使い方は、どれも選んでいない姿になるので、文で補う */}
      {!choosable && <p className="text-sm">既定の使い方: {wordOf(order)}</p>}
      {admin && <Choice account={account} row={row} />}
      {children}
      <dl className="grid gap-1 text-xs text-muted-foreground">
        {PORT_USES.map(({ label, note }) => (
          <div key={label}>
            <dt className="inline font-medium">{label}: </dt>
            <dd className="inline">{note}</dd>
          </div>
        ))}
      </dl>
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
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <span className="text-sm">既定</span>
        <ToggleGroup
          aria-label={`${repository} の起動用 API の既定の使い方`}
          className="grid w-full grid-cols-2 rounded-lg bg-muted p-1 sm:w-fit"
          disabled={save.isPending}
          value={order === null ? [] : [order]}
          onValueChange={([chosen]) => {
            const to = PORT_USES.find((choice) => choice.order === chosen);
            if (to !== undefined) save.mutate({ repository, order: to.order, shown: order });
          }}
        >
          {PORT_USES.map((choice) => (
            <ToggleGroupItem
              key={choice.order}
              value={choice.order}
              className="h-10 text-muted-foreground aria-pressed:bg-primary aria-pressed:text-primary-foreground aria-pressed:shadow-sm sm:h-8"
            >
              {choice.label}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </div>
      <ErrorNote error={save.error} />
      {order === "most-room" && (
        <p className="text-sm text-warning-text">
          ほかの使い方を選ぶと、この画面からは「残りの多い順」に戻せません。
        </p>
      )}
    </>
  );
}
