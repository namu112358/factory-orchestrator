import type { ReactNode } from "react";

import { QueryErrorNote } from "@/components/error-note";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

type Props = Readonly<{
  title: string;
  description: string;
  /** いつも読まなくてよい決まり。畳んでおく */
  more?: ReactNode;
  /** 読み直しの失敗（読めている中身は残す） */
  error: Error | null;
  children: ReactNode;
}>;

export function SettingsCard({ title, description, more, error, children }: Props) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2>{title}</h2>
        </CardTitle>
        <CardDescription className="grid gap-1">
          <p>{description}</p>
          {more !== undefined && (
            <details>
              <summary className="w-fit cursor-pointer text-xs">詳しく</summary>
              <p className="pt-1">{more}</p>
            </details>
          )}
        </CardDescription>
      </CardHeader>
      <CardContent>
        <QueryErrorNote error={error} />
        {children}
      </CardContent>
    </Card>
  );
}
