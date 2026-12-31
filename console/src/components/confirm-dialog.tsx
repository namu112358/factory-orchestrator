import type { ReactNode } from "react";

import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";

type Props = {
  title: string;
  description: ReactNode;
  warnings?: readonly string[];
  /** 送る前に、人が印を付けて確かめるもの */
  children?: ReactNode;
  /** 確かめ終えるまで送らせないとき */
  blocked?: boolean;
  action: string;
  destructive?: boolean;
  pending: boolean;
  /** 閉じた後にフォーカスを戻す所。開いたボタンが消えるときに渡す（true は、開いたボタン） */
  finalFocus?: () => HTMLElement | true | null;
  onConfirm: () => void;
  onClose: () => void;
};

/** 開いている間だけ描く（開け閉めの状態は、呼ぶ側の「何を確かめているか」が持つ） */
export function ConfirmDialog({ warnings = [], ...props }: Readonly<Props>) {
  return (
    <AlertDialog open onOpenChange={(open) => !open && props.onClose()}>
      <AlertDialogContent
        className="max-h-[90dvh] overflow-y-auto data-[size=default]:max-w-[calc(100%-2rem)] data-[size=default]:sm:max-w-md"
        finalFocus={props.finalFocus}
      >
        <AlertDialogHeader className="place-items-start text-left">
          <AlertDialogTitle className="wrap-anywhere">{props.title}</AlertDialogTitle>
          <AlertDialogDescription>{props.description}</AlertDialogDescription>
        </AlertDialogHeader>
        {warnings.length > 0 && (
          <ul className="grid list-disc gap-2 pl-5 text-sm wrap-anywhere">
            {warnings.map((warning) => (
              <li key={warning}>{warning}</li>
            ))}
          </ul>
        )}
        {props.children}
        <AlertDialogFooter>
          <AlertDialogCancel className="h-10 sm:h-8">やめる</AlertDialogCancel>
          <Button
            className="h-10 sm:h-8"
            variant={props.destructive === true ? "destructive" : "default"}
            disabled={props.pending || props.blocked === true}
            onClick={props.onConfirm}
          >
            {props.action}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
