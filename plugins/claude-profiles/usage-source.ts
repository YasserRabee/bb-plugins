// bb's `provider-usage.v1` source contract, and how a profile's login check
// becomes one of its measurements. bb's Provider usage card discovers every
// plugin that registers this contract and shows its resources, so each
// profile shows up there next to the machine's own Claude Code login.
// Schemas mirror bb 0.51 (`bb plugin rpc inspect provider-claude-code --json`).
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { NO_LOGIN_NOTE, TOKEN_EXPIRED_NOTE, type LoginStatus, type UsageWindow } from "./usage.ts";

const accountKeySchema = z.string().min(1).nullable().default(null);
const accountFields = {
  plan: z.object({ id: z.string().min(1), multiplier: z.number().int().positive().nullable() }).strict().nullable().default(null),
  accountEmail: z.string().nullable(),
  planLabel: z.string().nullable(),
};
const providerWindowSchema = z
  .object({
    kind: z.enum(["five-hour", "daily", "weekly", "custom"]).default("custom"),
    id: z.string().min(1),
    label: z.string().min(1),
    usedPercent: z.number().min(0),
    resetsAt: z.string().nullable(),
    model: z.string().nullable(),
    cost: z.object({ usedUsdCents: z.number().min(0), limitUsdCents: z.number().positive() }).strict().nullable(),
  })
  .strict();
const providerUsageSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ok"), ...accountFields, windows: z.array(providerWindowSchema) }).strict(),
  z.object({ status: z.literal("not_installed"), ...accountFields }).strict(),
  z.object({ status: z.literal("unauthenticated"), ...accountFields }).strict(),
  z.object({ status: z.literal("expired"), ...accountFields }).strict(),
  z.object({ status: z.literal("error"), ...accountFields, message: z.string() }).strict(),
]);
export const measurementSchema = z
  .object({
    accountKey: accountKeySchema,
    observedAt: z.number().int().nonnegative().nullable(),
    usage: providerUsageSchema,
  })
  .strict();
export type Measurement = z.infer<typeof measurementSchema>;
type ProviderWindow = z.infer<typeof providerWindowSchema>;

export const LIST_RESOURCES = "provider-usage.v1.listResources";
export const GET_RESOURCE = "provider-usage.v1.getResource";

export const usageSourceContract = defineRpcContract({
  [LIST_RESOURCES]: {
    input: z.object({}),
    output: z
      .object({
        label: z.string().min(1).optional(),
        resources: z.array(
          z
            .object({
              accountKey: accountKeySchema,
              id: z.string().min(1),
              providerId: z.string().min(1),
              label: z.string().min(1),
              scope: z.discriminatedUnion("kind", [
                z.object({ kind: z.literal("shared") }).strict(),
                z.object({ kind: z.literal("host"), hostId: z.string().min(1), hostName: z.string().min(1) }).strict(),
              ]),
            })
            .strict(),
        ),
      })
      .strict(),
    experimental_description:
      "Every Claude Profiles account shown in Provider usage, once per machine. Reads stored metadata only; never contacts Anthropic.",
  },
  [GET_RESOURCE]: {
    input: z.object({ resourceId: z.string().min(1), refresh: z.boolean() }),
    output: measurementSchema,
    experimental_description:
      "One account's plan and 5h, weekly and per-model usage on one machine. refresh false allows the last check (3 minutes, longer while Anthropic throttles).",
  },
});

/** One resource per (machine, profile); also the key of the per-machine status cache. */
export const resourceId = (hostId: string, profileId: string) => JSON.stringify([hostId, profileId]);
export function parseResourceId(id: string): { hostId: string; profileId: string } | null {
  try {
    const value: unknown = JSON.parse(id);
    return Array.isArray(value) && value.length === 2 && value.every((part) => typeof part === "string" && part !== "")
      ? { hostId: value[0], profileId: value[1] }
      : null;
  } catch {
    return null;
  }
}

/** The last accepted check with usage, kept in kv so a restart doesn't blank the card. No email, no secret. */
export type SavedUsage = { accountKey: string | null; planLabel: string | null; windows: UsageWindow[]; observedAt: number };

/** Our windows in the card's terms, labelled like bb's own Claude Code row. Ids stay stable across checks. */
export function providerWindows(windows: UsageWindow[]): ProviderWindow[] {
  return windows.map((w) => {
    const model = w.model ? w.model.toLowerCase() : null;
    const [kind, label] = w.window === "5h" ? (["five-hour", "Current session"] as const) : (["weekly", w.model ?? "Weekly limit"] as const);
    return { kind, id: model ? `${kind}:${model}` : kind, label, usedPercent: w.usedPercent, resetsAt: w.resetsAt, model, cost: null };
  });
}

export type CheckOutcome = {
  // The host's answer, or null when the machine couldn't be asked.
  login: (LoginStatus & { checkedAt: number }) | null;
  // The config dir exists and is logged in, or the profile has a token or API key.
  present: boolean;
  // Why the machine couldn't be asked.
  error: string | null;
};

/**
 * A check → the card's measurement. Definite answers (usage, revoked, not
 * logged in) are shown as they are. Answers that only say "not now" (an
 * expired access token that Claude Code will refresh, a throttled usage call)
 * fall back to the last saved usage, whose older observedAt the card shows as
 * stale. Missing usage is an error, never 0%.
 */
export function measurementFor(outcome: CheckOutcome, saved: SavedUsage | null, kind: { apiKey: boolean }): Measurement {
  const { login } = outcome;
  const accountKey = login?.accountKey ?? saved?.accountKey ?? null;
  const observedAt = saved?.observedAt ?? null;
  const fields = { plan: null, accountEmail: login?.email ?? null, planLabel: login?.plan ?? saved?.planLabel ?? null };
  const fromSaved = (): Measurement | null =>
    saved && {
      accountKey,
      observedAt: saved.observedAt,
      usage: { status: "ok", ...fields, planLabel: saved.planLabel ?? fields.planLabel, windows: providerWindows(saved.windows) },
    };
  const error = (message: string): Measurement => ({ accountKey, observedAt, usage: { status: "error", ...fields, message } });

  if (login === null) return error(outcome.error ?? "Usage could not be collected from this machine.");
  if (login.verified === "rejected") return { accountKey, observedAt, usage: { status: "expired", ...fields } };
  if (!outcome.present || login.note === NO_LOGIN_NOTE) return { accountKey, observedAt, usage: { status: "unauthenticated", ...fields } };
  if (login.verified === "ok" && login.usage !== null) {
    return { accountKey, observedAt: login.checkedAt, usage: { status: "ok", ...fields, windows: providerWindows(login.usage) } };
  }
  // Console API keys are accepted but have no 5h/weekly limits.
  if (login.verified === "ok" && kind.apiKey) {
    return { accountKey, observedAt: login.checkedAt, usage: { status: "ok", ...fields, planLabel: "API key", windows: [] } };
  }
  const throttled = login.retryAfterSec !== null;
  if (throttled || login.note === TOKEN_EXPIRED_NOTE) {
    const last = fromSaved();
    if (last !== null) return last;
  }
  return error(
    login.note ??
      (throttled
        ? `Anthropic is throttling usage checks for this login; next try in ${Math.ceil((login.retryAfterSec ?? 0) / 60)} min`
        : "Anthropic returned no usage for this login"),
  );
}
