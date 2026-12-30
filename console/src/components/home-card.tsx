import { Link, type LinkProps } from "@tanstack/react-router";
import type { ReactNode } from "react";

import { Card, CardTitle } from "@/components/ui/card";

type Props = Readonly<{
  title: string;
  /** 見出しに添える、範囲か件数 */
  note?: ReactNode;
  /** 見出しの右に置くもの */
  action?: ReactNode;
  children: ReactNode;
}>;

/** ホームの枠。中の区切りは、枠の端まで線を引く */
export function HomeCard({ title, note, action, children }: Props) {
  return (
    <Card className="gap-0 py-0 [--card-spacing:--spacing(5)]">
      <section aria-label={title}>
        <div className="flex min-h-14 flex-wrap items-center gap-x-3 gap-y-2 border-b px-(--card-spacing) py-2.5">
          <CardTitle>
            <h2>{title}</h2>
          </CardTitle>
          {note !== undefined && <div className="text-xs text-muted-foreground">{note}</div>}
          {action !== undefined && <div className="ml-auto">{action}</div>}
        </div>
        {children}
      </section>
    </Card>
  );
}

type LinkOutProps = Readonly<{ to: Exclude<LinkProps["to"], undefined>; children: ReactNode }>;

export function HomeLink({ to, children }: LinkOutProps) {
  return (
    <Link
      to={to}
      search={({ account, repository }) => ({ account, repository })}
      className="inline-flex min-h-10 items-center underline underline-offset-4 sm:min-h-8"
    >
      {children}
    </Link>
  );
}
