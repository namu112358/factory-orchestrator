import { WorkflowIcon } from "lucide-react";

export function Brand() {
  return (
    <p className="flex items-center gap-2.5 p-2 text-base font-semibold">
      <span className="grid size-8 place-items-center rounded-lg bg-primary text-primary-foreground">
        <WorkflowIcon className="size-4.5" />
      </span>
      <span>管理画面</span>
    </p>
  );
}
