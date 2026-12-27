import { cn } from "cn";
import { CircleAlertIcon, CircleCheckIcon, CircleMinusIcon, type LucideIcon } from "lucide-react";

import type { Tool } from "../lib/api.ts";
import { formatTime } from "../lib/words.ts";

const LOOK: Record<Tool["state"], { Icon: LucideIcon; tone: string; text: string }> = {
  running: { Icon: CircleCheckIcon, tone: "[&>svg]:text-success-text", text: "動作中" },
  missing: { Icon: CircleAlertIcon, tone: "text-warning-text", text: "届いていない" },
  unused: { Icon: CircleMinusIcon, tone: "text-muted-foreground", text: "使わない設定" },
};

export function ToolList({ tools }: Readonly<{ tools: readonly Tool[] }>) {
  if (tools.length === 0) return null;
  return (
    <section className="grid content-start gap-1.5" aria-label="推奨するツール">
      <h3 className="text-xs text-muted-foreground">推奨するツール</h3>
      <ul className="grid gap-1.5 text-sm">
        {tools.map((tool) => (
          <ToolRow key={tool.name} tool={tool} />
        ))}
      </ul>
    </section>
  );
}

function ToolRow({ tool }: Readonly<{ tool: Tool }>) {
  const { Icon, tone, text } = LOOK[tool.state];
  const last = tool.at === null ? "" : `（最後に届いた ${formatTime(tool.at)}）`;
  return (
    <li className="flex gap-2">
      <span className="w-20 shrink-0 font-medium wrap-anywhere">{tool.name}</span>
      <div className="grid min-w-0 gap-0.5">
        <span className={cn("flex gap-1.5", tone)}>
          <Icon className="mt-0.5 size-4 shrink-0" />
          {text}
          {last}
        </span>
        {tool.note !== null && (
          <span className="text-xs text-muted-foreground wrap-anywhere">{tool.note}</span>
        )}
      </div>
    </li>
  );
}
