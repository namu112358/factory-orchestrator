import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";

import type { Filter } from "../lib/trace-tree.ts";

type Props = Readonly<{
  filter: Filter;
  onChange: (filter: Filter) => void;
  /** 絞り込んでいなければ null */
  hits: number | null;
  dropped: number;
}>;

export function TraceFilter({ filter, onChange, hits, dropped }: Props) {
  return (
    <div className="grid gap-2 border-t px-4 py-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <Input
          type="search"
          aria-label="行を名前で絞り込む"
          placeholder="名前で絞り込む"
          className="@2xl/main:w-72"
          value={filter.word}
          onChange={(event) => onChange({ ...filter, word: event.target.value })}
        />
        <Label className="min-h-10 sm:min-h-8">
          <Switch
            checked={filter.badOnly}
            onCheckedChange={(badOnly) => onChange({ ...filter, badOnly })}
          />
          失敗と差し戻しだけ
        </Label>
        {/* 読み上げに伝わるように、文が無い間も置いておく */}
        <p role="status" className="text-xs text-muted-foreground">
          {hits !== null &&
            (hits === 0 ? "当てはまる行はありません。" : `当てはまる行: ${hits} 件`)}
        </p>
      </div>
      {dropped > 0 && (
        <p className="text-xs text-warning-text">
          省いた {dropped} 件は、絞り込みでは見つかりません。
        </p>
      )}
    </div>
  );
}
