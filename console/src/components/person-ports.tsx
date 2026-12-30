import type { ReactNode } from "react";

import { PortRow } from "@/components/port-row";

import type { Port } from "../lib/api.ts";

type Props = {
  account: string;
  login: string;
  /** この人の起動用 API の全部。1 つ以上 */
  own: readonly Port[];
  /** 名前を変えられるか。本人のまとまりだけ */
  renamable: boolean;
  /** 見出しと登録の間に出す、この人についての知らせ */
  children?: ReactNode;
};

/** 登録した 1 人の起動用 API。名前とログイン名は見出しに 1 回だけ出し、下に登録を 1 件 1 行で並べる */
export function PersonPorts({ account, login, own, renamable, children }: Readonly<Props>) {
  const [label = "", ...others] = new Set(own.map((port) => port.label));
  // 名前が登録ごとに違えば、どの登録がどのアカウントのものかが消えないように、行に残す
  const shared = others.length === 0 ? label : "";
  return (
    <li className="border-t">
      <div className="flex flex-wrap items-baseline gap-x-2 px-(--card-spacing) pt-3">
        <h4 className="text-sm font-medium wrap-anywhere">{shared === "" ? login : shared}</h4>
        {shared !== "" && <span className="text-xs text-muted-foreground">{login}</span>}
      </div>
      {children}
      {/* 線は人の境目だけに引く。行の間にも引くと、どこまでが 1 人のものかが見えない */}
      <ul className="*:border-t-0" aria-label={`${login} の起動用 API`}>
        {own.map((port) => (
          <PortRow
            key={`${port.kind} ${port.slot}`}
            account={account}
            port={port}
            ports={own}
            renamable={renamable}
            ownLabel={shared === "" ? port.label : ""}
          />
        ))}
      </ul>
    </li>
  );
}
