import * as v from "valibot";

const SESSION_ID = /^[A-Za-z0-9_.:-]{1,200}$/u;

export const SessionIdSchema = v.pipe(v.string(), v.regex(SESSION_ID));
