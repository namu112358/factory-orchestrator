import { EyeIcon, type LucideIcon, PauseIcon, PlayIcon } from "lucide-react";

import type { Mode } from "./api.ts";

type Look = {
  Icon: LucideIcon;
  /** Badge の variant */
  tone: "success" | "warning" | "info";
  /** 一覧の丸の色 */
  dot: string;
  /** 切り替えのボタンで、選んでいるとき */
  pressed: string;
};

export const MODE_LOOK: Record<Mode, Look> = {
  shadow: {
    Icon: EyeIcon,
    tone: "info",
    dot: "bg-info",
    pressed: "aria-pressed:bg-primary aria-pressed:text-primary-foreground",
  },
  live: {
    Icon: PlayIcon,
    tone: "success",
    dot: "bg-success-text",
    pressed: "aria-pressed:bg-success aria-pressed:text-success-foreground",
  },
  paused: {
    Icon: PauseIcon,
    tone: "warning",
    dot: "bg-warning",
    pressed: "aria-pressed:bg-warning aria-pressed:text-warning-foreground",
  },
};
