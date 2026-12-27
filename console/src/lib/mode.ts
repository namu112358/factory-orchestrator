import { EyeIcon, type LucideIcon, PauseIcon, PlayIcon } from "lucide-react";

import type { Mode } from "./api.ts";

type Look = {
  Icon: LucideIcon;
  /** Badge の variant */
  tone: "success" | "warning" | "info";
  /** 切り替えのボタンで、選んでいるとき */
  pressed: string;
};

export const MODE_LOOK: Record<Mode, Look> = {
  shadow: {
    Icon: EyeIcon,
    tone: "info",
    pressed: "aria-pressed:bg-primary aria-pressed:text-primary-foreground",
  },
  live: {
    Icon: PlayIcon,
    tone: "success",
    pressed: "aria-pressed:bg-success aria-pressed:text-success-foreground",
  },
  paused: {
    Icon: PauseIcon,
    tone: "warning",
    pressed: "aria-pressed:bg-warning aria-pressed:text-warning-foreground",
  },
};
