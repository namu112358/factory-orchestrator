import { useSyncExternalStore } from "react";

/** Tailwind の md より狭いか（ui/sidebar.tsx が、置いたままのメニューと、開くメニューを切り替える境目） */
const NARROW = "(max-width: 767px)";

const subscribe = (changed: () => void): (() => void) => {
  const media = globalThis.matchMedia(NARROW);
  media.addEventListener("change", changed);
  return () => media.removeEventListener("change", changed);
};

export const useIsMobile = (): boolean =>
  useSyncExternalStore(
    subscribe,
    () => globalThis.matchMedia(NARROW).matches,
    () => false,
  );
