// Pure parsing and labels for Anthropic's login, plan and usage responses.
// No imports, so the app can value-import it without bundling zod or Node.

export type UsageWindow = {
  window: "5h" | "week";
  usedPercent: number;
  resetsAt: string | null;
  // A weekly limit for one model family ("Opus", "Fable"); absent for the all-models windows.
  model?: string;
};

/** probeLogin's note when there is no credential at all: a definite "not logged in". */
export const NO_LOGIN_NOTE = "No login found to check";
/** probeLogin's note for an expired access token: Claude Code refreshes it, we don't. */
export const TOKEN_EXPIRED_NOTE = "Access token expired; Claude Code refreshes it on its next run";

/** What a live check learned about one account's credential. Never holds the credential. */
export type LoginStatus = {
  // ok: Anthropic accepted it. rejected: revoked or expired. unknown: not checked or no answer.
  verified: "ok" | "rejected" | "unknown";
  note: string | null;
  email: string | null;
  plan: string | null;
  // "anthropic:account:<uuid>", the same key bb's own Claude Code usage uses. Never a credential.
  accountKey: string | null;
  usage: UsageWindow[] | null;
  retryAfterSec: number | null;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const resetIso = (raw: unknown) =>
  typeof raw === "string" && !Number.isNaN(Date.parse(raw)) ? new Date(raw).toISOString() : null;
const percent = (raw: unknown) =>
  typeof raw === "number" && Number.isFinite(raw) ? Math.max(0, Math.min(100, Math.round(raw))) : null;

function usageWindow(raw: unknown, window: UsageWindow["window"]): UsageWindow | null {
  const usedPercent = isRecord(raw) ? percent(raw.utilization) : null;
  return usedPercent === null || !isRecord(raw) ? null : { window, usedPercent, resetsAt: resetIso(raw.resets_at) };
}

/**
 * Weekly limits per model family. Newer answers list them in `limits` as
 * `weekly_scoped`; older ones in `model_scoped`. Same reading as bb's own
 * Claude Code usage, so the names match its rows.
 */
function modelWindows(raw: Record<string, unknown>): UsageWindow[] {
  const scoped = (Array.isArray(raw.limits) ? raw.limits : []).flatMap((limit) => {
    if (!isRecord(limit) || limit.kind !== "weekly_scoped") return [];
    const model = isRecord(limit.scope) && isRecord(limit.scope.model) ? limit.scope.model.display_name : null;
    return [{ model, usedPercent: percent(limit.percent), resetsAt: resetIso(limit.resets_at) }];
  });
  const entries = scoped.length > 0
    ? scoped
    : (Array.isArray(raw.model_scoped) ? raw.model_scoped : []).flatMap((entry) =>
        isRecord(entry)
          ? [{ model: entry.display_name, usedPercent: percent(entry.utilization), resetsAt: resetIso(entry.resets_at) }]
          : [],
      );
  const seen = new Set<string>();
  const windows: UsageWindow[] = [];
  for (const { model, usedPercent, resetsAt } of entries) {
    if (typeof model !== "string" || model.trim() === "" || usedPercent === null) continue;
    if (seen.has(model.trim().toLowerCase())) continue;
    seen.add(model.trim().toLowerCase());
    windows.push({ window: "week", usedPercent, resetsAt, model: model.trim() });
  }
  return windows;
}

/** `GET /api/oauth/usage`: 5-hour, weekly and per-model weekly windows; null when none is there. */
export function parseUsage(raw: unknown): UsageWindow[] | null {
  if (!isRecord(raw)) return null;
  const windows = [usageWindow(raw.five_hour, "5h"), usageWindow(raw.seven_day, "week"), ...modelWindows(raw)].filter(
    (w): w is UsageWindow => w !== null,
  );
  return windows.length > 0 ? windows : null;
}

/** `GET /api/oauth/profile`: the account email, its plan ("Max 5x", "Pro", "Team") and account key. */
export function parseProfile(raw: unknown): { email: string | null; plan: string | null; accountKey: string | null } {
  const account = isRecord(raw) && isRecord(raw.account) ? raw.account : {};
  const org = isRecord(raw) && isRecord(raw.organization) ? raw.organization : {};
  const email = typeof account.email === "string" && account.email !== "" ? account.email : null;
  const accountKey = typeof account.uuid === "string" && account.uuid !== "" ? `anthropic:account:${account.uuid}` : null;
  const tier = typeof org.rate_limit_tier === "string" ? /max_(\d+)x/.exec(org.rate_limit_tier) : null;
  const orgType = typeof org.organization_type === "string" ? org.organization_type : "";
  const plan =
    account.has_claude_max === true || orgType === "claude_max"
      ? tier ? `Max ${tier[1]}x` : "Max"
      : account.has_claude_pro === true || orgType === "claude_pro"
        ? "Pro"
        : orgType === "claude_team"
          ? "Team"
          : orgType === "claude_enterprise"
            ? "Enterprise"
            : null;
  return { email, plan, accountKey };
}

function resetLabel(resetsAt: string, now: Date): string {
  const at = new Date(resetsAt);
  const time = at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  // Within a day the time is enough; further out it needs the weekday.
  return at.getTime() - now.getTime() < 24 * 3_600_000
    ? time
    : `${at.toLocaleDateString([], { weekday: "short" })} ${time}`;
}

/** "82% of 5h · resets 14:00", "12% of Opus week · resets Fri 04:00" */
export function usageLine(window: UsageWindow, now = new Date()): string {
  const base = `${window.usedPercent}% of ${window.model ? `${window.model} ` : ""}${window.window}`;
  return window.resetsAt === null ? base : `${base} · resets ${resetLabel(window.resetsAt, now)}`;
}
