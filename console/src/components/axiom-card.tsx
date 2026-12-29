import { useMutation, useQuery } from "@tanstack/react-query";

import {
  ConnectionCard,
  ConnectionField,
  ConnectionForm,
  Registration,
} from "@/components/connection-parts";
import { ErrorNote, QueryErrorNote } from "@/components/error-note";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";

import {
  type Axiom,
  type AxiomInput,
  axiomQuery,
  connectAxiom,
  testAxiom,
} from "../lib/connections-api.ts";

export function AxiomCard({ account }: Readonly<{ account: string }>) {
  const query = axiomQuery(account);
  const { data, error } = useQuery(query);
  if (data === undefined) return <QueryErrorNote error={error} />;
  return (
    <ConnectionCard
      of={{
        account,
        service: "axiom",
        name: "Axiom",
        what: "Axiom への記録",
        queryKey: query.queryKey,
      }}
      description="セッションの細かい記録（ログ・トレース・メトリクス）を送り、調べるときに Axiom で引けるようにします。"
      connection={data}
      shown={data.stored !== null && <Destination shown={data.stored.shown} />}
    >
      {/* 設定を替えたら、前の設定で試した結果を消す */}
      <Test key={data.stored?.updated_at} account={account} axiom={data} />
      <Connect account={account} axiom={data} />
    </ConnectionCard>
  );
}

const REGIONS: Record<string, string> = {
  "us-east-1.aws.edge.axiom.co": "US East 1（AWS）",
  "eu-central-1.aws.edge.axiom.co": "EU Central 1（AWS）",
};

const NO_METRICS =
  "メトリクスは、Axiom がこの形式（JSON）を受け取らない設定なので、届きません。ログとトレースは届きます。";

type Shown = NonNullable<Axiom["stored"]>["shown"];

function Destination({ shown }: Readonly<{ shown: Shown }>) {
  return (
    <>
      <p className="font-medium wrap-anywhere">
        {shown.logs}・{shown.traces}・{shown.metrics}
      </p>
      <p className="text-xs text-muted-foreground">{REGIONS[shown.domain] ?? shown.domain}</p>
      {!shown.metrics_ok && (
        <p className="text-warning-text">
          登録したときは、Axiom
          がこの形式（JSON）を受け取らない設定で、メトリクスは届きませんでした。今届くかは、テスト送信で分かります。
        </p>
      )}
    </>
  );
}

type Props = Readonly<{ account: string; axiom: Axiom }>;

/** 登録が使えない間は、試しても設定が無いとしか分からないので出さない */
function Test({ account, axiom: { source, stored } }: Props) {
  const test = useMutation({ mutationFn: () => testAxiom(account) });
  if (source === "none" || stored?.current === false) return null;
  return (
    <div className="grid gap-2">
      <Button
        variant="outline"
        className="h-10 w-fit sm:h-8"
        aria-label="Axiom へのテスト送信"
        disabled={test.isPending}
        onClick={() => test.mutate()}
      >
        {test.isPending ? "送っています…" : "テスト送信"}
      </Button>
      <ErrorNote error={test.error} />
      {test.isSuccess && (
        <p role="status" className="text-sm">
          {test.data.metrics_ok ? "ログ・トレース・メトリクスとも、届きました。" : NO_METRICS}
        </p>
      )}
    </div>
  );
}

const NAMES: readonly (keyof AxiomInput)[] = ["domain", "logs", "traces", "metrics", "token"];

function Connect({ account, axiom: { stored } }: Props) {
  return (
    <Registration
      connected={stored?.current === true}
      change="設定を替える"
      steps={
        <>
          <li>
            Axiom でデータセットを作ります。ログ用とトレース用は種類を Events、メトリクス用は
            Metrics にします。
          </li>
          <li>
            Basic の API トークンを作り、そのデータセットの Ingest
            だけを許します。個人のトークンは使えません。
          </li>
          <li>次の 5 つを登録します。確かめるために、試しの記録を 1 件ずつ書きます。</li>
        </>
      }
    >
      {(close) => (
        <ConnectionForm
          names={NAMES}
          save={(input) => connectAxiom(account, input)}
          queryKey={axiomQuery(account).queryKey}
          onSaved={close}
        >
          <Fields shown={stored?.shown} />
        </ConnectionForm>
      )}
    </Registration>
  );
}

/** 前の値を入れておく。トークンだけは、貼り直してもらう */
function Fields({ shown }: Readonly<{ shown: Shown | undefined }>) {
  return (
    <>
      <Field>
        <FieldLabel htmlFor="domain">地域</FieldLabel>
        <NativeSelect
          className="w-full sm:w-fit [&>select]:h-10 sm:[&>select]:h-8"
          id="domain"
          name="domain"
          defaultValue={shown?.domain}
        >
          {Object.entries(REGIONS).map(([domain, name]) => (
            <NativeSelectOption key={domain} value={domain}>
              {name}
            </NativeSelectOption>
          ))}
        </NativeSelect>
        <FieldDescription>
          Axiom の Settings → General の「Edge deployment」にあります。
        </FieldDescription>
      </Field>
      <ConnectionField
        name="logs"
        label="ログのデータセット"
        hint="種類は Events です。"
        value={shown?.logs}
      />
      <ConnectionField
        name="traces"
        label="トレースのデータセット"
        hint="種類は Events です。"
        value={shown?.traces}
      />
      <ConnectionField
        name="metrics"
        label="メトリクスのデータセット"
        hint="種類は Metrics です。"
        value={shown?.metrics}
      />
      <ConnectionField secret name="token" label="API トークン" hint="xaat- で始まる値です。" />
    </>
  );
}
