// Publishes every Claude account (the machine login and each profile) to bb's
// Provider usage card through the `provider-usage.v1` contract, the same way
// Account Pooler does: one shared group, "Claude Profiles", one entry per account.
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { NO_LOGIN_NOTE, type LoginStatus, type UsageWindow } from "./usage.ts";

// A copy of bb's provider-usage.v1 schemas (builtin provider-usage plugin).
const planSchema = z.object({ id: z.string().min(1), multiplier: z.number().int().positive().nullable() });
const accountFields = {
  plan: planSchema.nullable().default(null),
  accountEmail: z.string().nullable(),
  planLabel: z.string().nullable(),
};
const windowSchema = z.object({
  kind: z.enum(["five-hour", "daily", "weekly", "custom"]).default("custom"),
  id: z.string().min(1),
  label: z.string().min(1),
  usedPercent: z.number().nonnegative(),
  resetsAt: z.string().nullable(),
  model: z.string().nullable(),
  cost: z.object({ usedUsdCents: z.number().nonnegative(), limitUsdCents: z.number().positive() }).nullable(),
});
const measurementUsageSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ok"), ...accountFields, windows: z.array(windowSchema) }),
  z.object({ status: z.literal("not_installed"), ...accountFields }),
  z.object({ status: z.literal("unauthenticated"), ...accountFields }),
  z.object({ status: z.literal("expired"), ...accountFields }),
  z.object({ status: z.literal("error"), ...accountFields, message: z.string() }),
]);
const accountKeySchema = z.string().min(1).nullable().default(null);
const resourceSchema = z.object({
  accountKey: accountKeySchema,
  id: z.string().min(1),
  providerId: z.string().min(1),
  label: z.string().min(1),
  scope: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("shared") }),
    z.object({ kind: z.literal("host"), hostId: z.string().min(1), hostName: z.string().min(1) }),
  ]),
});
const measurementSchema = z.object({
  accountKey: accountKeySchema,
  observedAt: z.number().int().nonnegative().nullable(),
  usage: measurementUsageSchema,
});

export const LIST_RESOURCES = "provider-usage.v1.listResources";
export const GET_RESOURCE = "provider-usage.v1.getResource";

export const usageContract = defineRpcContract({
  [LIST_RESOURCES]: {
    input: z.object({}),
    output: z.object({ label: z.string().min(1).optional(), resources: z.array(resourceSchema) }),
  },
  [GET_RESOURCE]: {
    input: z.object({ resourceId: z.string().min(1), refresh: z.boolean() }),
    output: measurementSchema,
  },
});

export type Measurement = z.input<typeof measurementSchema>;
export type CachedStatus = LoginStatus & { checkedAt: number };
/** The last check that returned usage windows; a throttled check keeps showing these. */
export type LastUsage = { usage: UsageWindow[]; at: number };

export const USAGE_GROUP_LABEL = "Claude Profiles";
const WINDOW_SHAPE = {
  "5h": { kind: "five-hour", id: "five-hour", label: "Current session" },
  week: { kind: "weekly", id: "weekly", label: "Weekly limit" },
} as const;

/** "Max 5x" → { id: "max", multiplier: 5 }; the card turns it back into its own label. */
export function planOf(label: string | null): { id: string; multiplier: number | null } | null {
  if (label === null) return null;
  const max = /^Max(?: (\d+)x)?$/.exec(label);
  if (max) return { id: "max", multiplier: max[1] ? Number(max[1]) : null };
  const id = ({ Pro: "pro", Team: "team", Enterprise: "enterprise" } as Record<string, string>)[label];
  return id ? { id, multiplier: null } : null;
}

const windowsOf = (usage: UsageWindow[]) =>
  usage.map((w) => ({
    ...(w.model
      ? { kind: "weekly" as const, id: `weekly:${w.model.toLowerCase()}`, label: w.model }
      : WINDOW_SHAPE[w.window]),
    usedPercent: w.usedPercent,
    resetsAt: w.resetsAt,
    // The card labels a model window "Weekly · <Model>" from this, as for bb's own Claude Code entry.
    model: w.model ? w.model.toLowerCase() : null,
    cost: null,
  }));

/**
 * One account's last check as a provider-usage measurement. The card shows
 * `accountEmail` as the account's name, so it carries the profile label too.
 */
export function toMeasurement(
  label: string,
  status: CachedStatus | null,
  last: LastUsage | null,
  failure: string | null = null,
): Measurement {
  const account = {
    plan: planOf(status?.plan ?? null),
    accountEmail: status?.email ? `${label} · ${status.email}` : label,
    planLabel: status?.plan ?? null,
  };
  const stale = last === null ? null : { accountKey: null, observedAt: last.at, usage: { status: "ok" as const, ...account, windows: windowsOf(last.usage) } };
  const error = (message: string): Measurement => ({ accountKey: null, observedAt: last?.at ?? null, usage: { status: "error", ...account, message } });
  if (status === null) return stale ?? error(failure ?? "Usage has not been checked yet.");
  if (status.verified === "rejected") return { accountKey: null, observedAt: last?.at ?? null, usage: { status: "expired", ...account } };
  if (status.verified === "unknown") {
    if (status.note === NO_LOGIN_NOTE) return { accountKey: null, observedAt: null, usage: { status: "unauthenticated", ...account } };
    return stale ?? error(status.note ?? "Couldn’t check usage for this account.");
  }
  if (status.usage !== null) {
    return { accountKey: null, observedAt: status.checkedAt, usage: { status: "ok", ...account, windows: windowsOf(status.usage) } };
  }
  if (stale !== null) return stale;
  if (status.retryAfterSec !== null) return error("Anthropic is rate-limiting usage checks for this account.");
  // Accepted, but Anthropic reported no limits (e.g. a setup-token without the usage scope).
  return { accountKey: null, observedAt: status.checkedAt, usage: { status: "ok", ...account, windows: [] } };
}

export type UsageAccount = { id: string; label: string };

export function registerUsageSource(
  bb: BbPluginApi,
  deps: {
    /** Accounts in display order; API-key profiles have no limits and are left out. */
    accounts: () => Promise<UsageAccount[]>;
    measure: (account: UsageAccount, refresh: boolean) => Promise<Measurement>;
  },
) {
  bb.rpc.register(
    usageContract,
    {
      [LIST_RESOURCES]: async () => ({
        label: USAGE_GROUP_LABEL,
        resources: (await deps.accounts()).map((account) => ({
          accountKey: null,
          id: account.id,
          providerId: "claude-code",
          label: account.label,
          scope: { kind: "shared" as const },
        })),
      }),
      [GET_RESOURCE]: async ({ resourceId, refresh }) => {
        const account = (await deps.accounts()).find((a) => a.id === resourceId);
        if (account === undefined) throw new Error("Usage resource no longer exists.");
        return deps.measure(account, refresh);
      },
    },
    {
      experimental_discoverable: true,
      experimental_description: "Usage windows of every Claude Code account in Claude Profiles: the machine login and each profile.",
    },
  );
}
