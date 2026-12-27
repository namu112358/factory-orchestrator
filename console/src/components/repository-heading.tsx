import { Badge } from "@/components/ui/badge";
import { CardTitle } from "@/components/ui/card";

import type { Mode } from "../lib/api.ts";
import { MODE_LOOK } from "../lib/mode.ts";
import { MODE_WORDS } from "../lib/words.ts";

type Props = {
  name: string;
  /** まだ読めていないか、動かし方に関わらない画面なら undefined */
  mode: Mode | undefined;
};

export function RepositoryHeading({ name, mode }: Readonly<Props>) {
  const [owner, ...rest] = name.split("/");
  return (
    <div className="flex items-start justify-between gap-3">
      <CardTitle className="min-w-0 wrap-anywhere">
        <h2>
          <span className="font-normal text-muted-foreground">{owner}/</span>
          {rest.join("/")}
        </h2>
      </CardTitle>
      {mode !== undefined && <ModeBadge mode={mode} />}
    </div>
  );
}

export function ModeBadge({ mode }: Readonly<{ mode: Mode }>) {
  const { Icon, tone } = MODE_LOOK[mode];
  return (
    <Badge variant={tone} className="shrink-0">
      <Icon />
      {MODE_WORDS[mode]}
    </Badge>
  );
}
