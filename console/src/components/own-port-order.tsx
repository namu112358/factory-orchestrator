import { ErrorNote } from "@/components/error-note";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";

import {
  type OwnPortOrderRequest,
  type OwnPortOrders,
  ownPortOrdersQuery,
  type PortOrderChoices,
  portOrdersQuery,
  type RepositoryPortOrder,
  saveOwnPortOrder,
} from "../lib/port-order-api.ts";
import { PORT_USES, portUseWord } from "../lib/port-order.ts";
import { useSave } from "../lib/use-save.ts";

const withOwnOrder =
  (me: string) =>
  (all: OwnPortOrders, { repository, order }: OwnPortOrderRequest): OwnPortOrders => ({
    ...all,
    repositories: all.repositories.map((r) => {
      if (r.repository !== repository) return r;
      const others = r.choices.filter(({ login }) => login !== me);
      return { ...r, choices: order === null ? others : [...others, { login: me, order }] };
    }),
  });

type Props = Readonly<{
  account: string;
  row: RepositoryPortOrder;
  me: string;
  choices: PortOrderChoices;
}>;

/** ログインした人が、自分の分だけ選ぶ使い方。使う量の合計は増えず、すぐ戻せるので、確かめずに効かせる */
export function OwnPortOrder({ account, row: { repository, order: shared }, me, choices }: Props) {
  const own = choices.find(({ login }) => login === me)?.order ?? null;
  const save = useSave({
    queryKey: ownPortOrdersQuery(account).queryKey,
    save: (asked: OwnPortOrderRequest) => saveOwnPortOrder(account, asked),
    apply: withOwnOrder(me),
    related: portOrdersQuery(account).queryKey,
    onDone: () => {},
  });
  const choose = (value: string) => {
    const order = PORT_USES.find((use) => use.order === value)?.order ?? null;
    save.mutate({ repository, order, shown: { own, shared } });
  };
  return (
    <>
      <label className="flex w-fit items-center gap-1.5 text-sm">
        自分
        <NativeSelect
          aria-label={`${repository} の起動用 API の自分の使い方`}
          disabled={save.isPending}
          value={own ?? ""}
          onChange={({ target }) => choose(target.value)}
        >
          <NativeSelectOption value="">
            既定と同じ（{shared === null ? "不明" : portUseWord(shared)}）
          </NativeSelectOption>
          {PORT_USES.map(({ order, label }) => (
            <NativeSelectOption key={order} value={order}>
              {label}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </label>
      <ErrorNote error={save.error} />
      <p className="text-xs text-muted-foreground">
        「自分」は、あなたの起動用 API で動く回だけに効きます。使える起動用 API が 1
        つだけなら、選んでも動きは変わりません。
      </p>
    </>
  );
}
