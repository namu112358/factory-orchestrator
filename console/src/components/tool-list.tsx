import { cn } from "cn";
import { CircleAlertIcon, CircleCheckIcon, CircleMinusIcon, type LucideIcon } from "lucide-react";

import type { Tool } from "../lib/api.ts";
import { formatShortTime } from "../lib/words.ts";

const LOOK: Record<Tool["state"], { Icon: LucideIcon; tone: string; text: string }> = {
  running: { Icon: CircleCheckIcon, tone: "[&>svg]:text-success-text", text: "動作中" },
  missing: { Icon: CircleAlertIcon, tone: "text-warning-text", text: "届いていない" },
  unused: { Icon: CircleMinusIcon, tone: "text-muted-foreground", text: "使わない設定" },
};

export function ToolList({ tools }: Readonly<{ tools: readonly Tool[] }>) {
  if (tools.length === 0) return null;
  return (
    <section className="grid gap-2" aria-label="推奨するツール">
      <h3 className="text-sm font-medium">推奨するツール</h3>
      <ul className="rounded-lg border text-sm">
        {tools.map((tool) => (
          <ToolRow key={tool.name} tool={tool} />
        ))}
      </ul>
    </section>
  );
}

function ToolRow({ tool }: Readonly<{ tool: Tool }>) {
  const { Icon, tone, text } = LOOK[tool.state];
  return (
    <li className="grid gap-0.5 px-4 py-3 not-first:border-t">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <span className="w-24 shrink-0 font-medium wrap-anywhere">{tool.name}</span>
        <span className={cn("flex items-center gap-1.5", tone)}>
          <Icon className="size-4 shrink-0" />
          {text}
        </span>
        {tool.at !== null && (
          <span className="text-xs text-muted-foreground tabular-nums sm:ml-auto">
            最後に届いた {formatShortTime(tool.at)}
          </span>
        )}
      </div>
      {tool.note !== null && (
        <p className="text-xs text-muted-foreground wrap-anywhere">{tool.note}</p>
      )}
    </li>
  );
}
