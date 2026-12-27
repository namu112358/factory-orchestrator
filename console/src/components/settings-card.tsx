import type { ReactNode } from "react";

import { QueryErrorNote } from "@/components/error-note";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

type Props = Readonly<{
  title: string;
  description: ReactNode;
  /** 読み直しの失敗（読めている中身は残す） */
  error: Error | null;
  children: ReactNode;
}>;

export function SettingsCard({ title, description, error, children }: Props) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2>{title}</h2>
        </CardTitle>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      <CardContent>
        <QueryErrorNote error={error} />
        {children}
      </CardContent>
    </Card>
  );
}
