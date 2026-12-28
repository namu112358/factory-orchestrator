import { cn } from "cn";

import { Badge } from "@/components/ui/badge";
import { CardTitle } from "@/components/ui/card";

import type { Mode } from "../lib/api.ts";
import { MODE_LOOK } from "../lib/mode.ts";
import { MODE_WORDS } from "../lib/words.ts";

type Props = {
  name: string;
  /** まだ読めていないか、動かし方に関わらない画面なら undefined */
  mode: Mode | undefined;
  /** 題のあるカードの中で並べるとき。題より小さくする */
  nested?: boolean;
};

export function RepositoryHeading({ name, mode, nested = false }: Readonly<Props>) {
  const Heading = nested ? "h3" : "h2";
  const [owner, ...rest] = name.split("/");
  return (
    <div className="flex items-start justify-between gap-3">
      <CardTitle className={cn("min-w-0 wrap-anywhere", nested && "text-sm")}>
        <Heading>
          <span className="font-normal text-muted-foreground">{owner}/</span>
          {rest.join("/")}
        </Heading>
      </CardTitle>
      {mode !== undefined && <ModeBadge mode={mode} />}
    </div>
  );
}

function ModeBadge({ mode }: Readonly<{ mode: Mode }>) {
  const { Icon, tone } = MODE_LOOK[mode];
  return (
    <Badge variant={tone} className="shrink-0">
      <Icon />
      {MODE_WORDS[mode]}
    </Badge>
  );
}
