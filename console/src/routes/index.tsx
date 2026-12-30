import { createFileRoute, redirect } from "@tanstack/react-router";
import * as v from "valibot";

/** 画面を分ける前の URL（`/?repository=…`・`/?list=true`）。手順とブックマークを切らないために残す */
const searchSchema = v.object({ list: v.optional(v.fallback(v.boolean(), false)) });

type Asked = { list?: boolean | undefined; repository?: string | undefined };

const screenOf = ({ list, repository }: Asked) => {
  if (list === true) return "/repositories";
  return repository ? "/settings" : "/status";
};

export const Route = createFileRoute("/")({
  validateSearch: searchSchema,
  beforeLoad: ({ search }) => {
    const { account, repository } = search;
    throw redirect({ to: screenOf(search), search: { account, repository }, replace: true });
  },
});
