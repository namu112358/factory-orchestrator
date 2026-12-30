import { cn } from "cn";
import { CircleAlertIcon } from "lucide-react";

import { shortName } from "../lib/repository-view.ts";
import { type Sign, useSigns } from "../lib/signs.ts";
import { useAccount } from "../lib/use-account.ts";
import { useRepository } from "../lib/use-repository.tsx";

type Mark = Pick<Sign, "words" | "urgent">;

/**
 * メニューの行ごとの気がかり。リポジトリの設定の行は、選んでいる 1 つの分。切り替えの出ない画面でも、
 * どのリポジトリの分かが分かるように、名前を添える
 */
export function useMenuMarks(): (to: string) => readonly Mark[] {
  const { views = [], shown } = useRepository();
  const signsOf = useSigns(useAccount() ?? "");
  const own = shown === undefined ? [] : signsOf(shown);
  const troubled = views.map(signsOf).filter((signs) => signs.length > 0);
  return (to) => {
    if (to === "/repositories" && troubled.length > 0) {
      const urgent = troubled.flat().some((sign) => sign.urgent);
      return [{ words: `気がかりのあるリポジトリ ${troubled.length} 件`, urgent }];
    }
    return own
      .filter(({ at }) => at === to)
      .map(({ words, urgent }) => ({ words: `${shortName(shown?.name ?? "")}: ${words}`, urgent }));
  };
}

/** 色だけで伝えない。何の気がかりかは、読み上げと、重ねたときの文で出す */
export function MenuMark({ signs }: Readonly<{ signs: readonly Mark[] }>) {
  if (signs.length === 0) return null;
  const words = signs.map((sign) => sign.words).join("、");
  const urgent = signs.some((sign) => sign.urgent);
  return (
    <span
      title={words}
      className={cn("ml-auto shrink-0", urgent ? "text-destructive" : "text-muted-foreground")}
    >
      <CircleAlertIcon aria-hidden="true" />
      <span className="sr-only">{words}</span>
    </span>
  );
}
