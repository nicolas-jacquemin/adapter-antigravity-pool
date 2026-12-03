import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const pexecFile = promisify(execFile);

export type PoolAccountStatus =
  | "active"
  | "standby"
  | "below_threshold"
  | "cooldown"
  | "auth_required";

export interface PoolQuotaEntry {
  group: string;
  models: string[];
  remainingPercent: number;
  resetAt: string | null;
}

export interface PoolAccount {
  id: string;
  label: string;
  priority: number;
  homeDir: string;
  minQuotaPercent: number;
  minQuotaByGroup?: Record<string, number>;
  status: PoolAccountStatus;
  cooldownUntil: string | null;
  lastQuotaCheck: string | null;
  quotas: PoolQuotaEntry[];
}

export interface PoolState {
  paused: boolean;
  activeAccountId: string;
  accounts: PoolAccount[];
  lastRunAt?: string | null;
  lastRun?: {
    accountId: string;
    group: string;
    model: string | null;
    startedAt: string;
  } | null;
}

export const DEFAULT_POOL_DIR =
  process.env.ANTIGRAVITY_POOL_DIR || "/app/data/antigravity-accounts";
export const LEGACY_GEMINI_AUTH_DIR =
  process.env.ANTIGRAVITY_LEGACY_AUTH_DIR || "/app/data/home/gemini";
export const DEFAULT_AGY_BIN =
  process.env.ANTIGRAVITY_CLI_BIN || "/paperclip/.local/bin/agy";
export const QUOTA_STALE_MS = 3 * 60 * 1000; // 3 minutes

export function getPoolStatePath(poolDir = DEFAULT_POOL_DIR): string {
  return path.join(poolDir, "pool-state.json");
}

/**
 * Maps a model identifier to its `agy usage` quota group:
 * "Claude and GPT models" or "Gemini Models".
 */
export function mapModelToGroup(model?: string | null): string {
  const m = (model ?? "").toLowerCase().trim();
  if (m.includes("claude") || m.includes("sonnet") || m.includes("opus") || m.includes("gpt")) {
    return "Claude and GPT models";
  }
  return "Gemini Models";
}

export function getThresholdForGroup(account: PoolAccount, group: string): number {
  if (account.minQuotaByGroup && typeof account.minQuotaByGroup[group] === "number") {
    return account.minQuotaByGroup[group];
  }
  return typeof account.minQuotaPercent === "number" ? account.minQuotaPercent : 15;
}

/**
 * Atomically writes pool-state.json using a temporary file + rename.
 */
export async function writePoolStateAtomic(
  state: PoolState,
  poolDir = DEFAULT_POOL_DIR,
): Promise<void> {
  await fs.mkdir(poolDir, { recursive: true });
  const targetPath = getPoolStatePath(poolDir);
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(state, null, 2) + "\n", "utf8");
  await fs.rename(tmpPath, targetPath);
}

/**
 * Initializes pool-state.json if missing, migrating /app/data/gemini-auth -> default.
 */
export async function ensurePoolStateInitialized(
  poolDir = DEFAULT_POOL_DIR,
  legacyAuthDir = LEGACY_GEMINI_AUTH_DIR,
): Promise<PoolState> {
  const statePath = getPoolStatePath(poolDir);
  const defaultHome = path.join(poolDir, "default");
  const defaultGeminiDir = path.join(defaultHome, ".gemini");
  await fs.mkdir(defaultHome, { recursive: true });

  // Migrate legacy auth (/app/data/home/gemini -> default/.gemini) if missing
  if (!fsSync.existsSync(defaultGeminiDir) && fsSync.existsSync(legacyAuthDir)) {
    try {
      await fs.cp(legacyAuthDir, defaultGeminiDir, { recursive: true, force: false });
    } catch {
      // Best-effort migration
    }
  }

  try {
    const raw = await fs.readFile(statePath, "utf8");
    const parsed = JSON.parse(raw) as PoolState;
    if (parsed && Array.isArray(parsed.accounts)) {
      return parsed;
    }
  } catch {
    // Initialize below
  }

  const initialState: PoolState = {
    paused: false,
    activeAccountId: "default",
    accounts: [
      {
        id: "default",
        label: "Compte Principal",
        priority: 1,
        homeDir: defaultHome,
        minQuotaPercent: 15,
        status: "active",
        cooldownUntil: null,
        lastQuotaCheck: null,
        quotas: [],
      },
    ],
  };

  await writePoolStateAtomic(initialState, poolDir);
  return initialState;
}

export async function readPoolState(poolDir = DEFAULT_POOL_DIR): Promise<PoolState> {
  return ensurePoolStateInitialized(poolDir);
}

/**
 * Parses `agy usage` TSV output:
 *   Gemini Models\tWeekly Limit Remaining\t94%\t2026-12-10T12:38:50Z
 *   Gemini Models\tFive Hour Limit Remaining\t84%\t2026-12-03T17:38:50Z
 */
export function parseAgyQuotaOutput(output: string): PoolQuotaEntry[] {
  const entries: PoolQuotaEntry[] = [];
  const lines = output.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

  for (const line of lines) {
    const cols = line.split("\t").map((c) => c.trim());
    if (cols.length >= 3) {
      const [rawGroup, windowLabel, pctStr, rawReset] = cols;
      const pctMatch = pctStr.match(/(\d{1,3}(?:\.\d+)?)\s*%/);
      if (!pctMatch) continue;
      const remainingPercent = Math.max(0, Math.min(100, Math.round(Number(pctMatch[1]))));
      const resetAt =
        rawReset && rawReset !== "1970-01-01T00:00:00Z" && /^\d{4}-\d{2}-\d{2}T/.test(rawReset)
          ? rawReset
          : null;
      const shortWindow = /five\s*hour/i.test(windowLabel)
        ? "5h"
        : /weekly/i.test(windowLabel)
          ? "Weekly"
          : windowLabel;
      entries.push({
        group: `${rawGroup} (${shortWindow})`,
        models: [rawGroup],
        remainingPercent,
        resetAt,
      });
    }
  }

  return entries;
}

/**
 * Executes `HOME=<homeDir> agy usage` and updates the account's quota entries.
 */
export async function refreshAccountQuota(
  account: PoolAccount,
  agyBin = DEFAULT_AGY_BIN,
): Promise<PoolAccount> {
  try {
    const { stdout, stderr } = await pexecFile(agyBin, ["usage"], {
      env: { ...process.env, HOME: account.homeDir, NO_BROWSER: "1" },
      timeout: 15_000,
    });
    const combined = `${stdout}\n${stderr}`;
    if (/please sign in|auth|login|unauthenticated|not logged in|invalid_grant|expired/i.test(combined)) {
      return {
        ...account,
        status: "auth_required",
        lastQuotaCheck: new Date().toISOString(),
      };
    }
    const parsed = parseAgyQuotaOutput(combined);
    return {
      ...account,
      quotas: parsed.length > 0 ? parsed : account.quotas,
      lastQuotaCheck: new Date().toISOString(),
      status: account.status === "auth_required" ? "standby" : account.status,
    };
  } catch (err) {
    const errObj = err as { message?: string; stdout?: string; stderr?: string };
    const msg = `${errObj?.message ?? String(err)}\n${errObj?.stdout ?? ""}\n${errObj?.stderr ?? ""}`;
    if (/please sign in|auth|login|unauthenticated|invalid_grant|expired/i.test(msg)) {
      return {
        ...account,
        status: "auth_required",
        lastQuotaCheck: new Date().toISOString(),
      };
    }
    return account;
  }
}

export interface PoolSelectionResult {
  ok: boolean;
  paused?: boolean;
  reason?: string;
  selectedAccount?: PoolAccount;
  group: string;
  failoverLog?: string;
  state: PoolState;
}

function getRemainingForGroup(account: PoolAccount, group: string): number | null {
  const matching = account.quotas.filter(
    (q) => q.group === group || q.group.startsWith(`${group} (`) || q.models.includes(group),
  );
  if (matching.length === 0) return null;
  return Math.min(...matching.map((q) => q.remainingPercent));
}

function isCooldownActive(account: PoolAccount, nowMs: number): boolean {
  if (account.status !== "cooldown" || !account.cooldownUntil) return false;
  const untilMs = Date.parse(account.cooldownUntil);
  return Number.isFinite(untilMs) && untilMs > nowMs;
}

/**
 * Evaluates pool-state.json before an `agy` run, refreshing stale quotas (>3m)
 * and performing preventive failover if remainingPercent <= threshold.
 */
export async function selectAccountForRun(
  model?: string | null,
  agyBin = DEFAULT_AGY_BIN,
  poolDir = DEFAULT_POOL_DIR,
): Promise<PoolSelectionResult> {
  const state = await readPoolState(poolDir);
  const group = mapModelToGroup(model);

  if (state.paused) {
    return {
      ok: false,
      paused: true,
      group,
      reason: "Adapter antigravity_local is currently paused by operator",
      state,
    };
  }

  const nowMs = Date.now();
  const sorted = [...state.accounts].sort((a, b) => a.priority - b.priority);
  if (sorted.length === 0) {
    return {
      ok: false,
      group,
      reason: "No accounts configured in pool-state.json",
      state,
    };
  }

  const activeIdx = sorted.findIndex((a) => a.id === state.activeAccountId);
  const ordered =
    activeIdx >= 0
      ? [sorted[activeIdx], ...sorted.filter((_, i) => i !== activeIdx)]
      : sorted;

  let failoverLog: string | undefined;
  const previousActive = ordered[0];

  for (let i = 0; i < ordered.length; i++) {
    let acc = ordered[i];
    if (acc.status === "auth_required") continue;

    if (isCooldownActive(acc, nowMs)) {
      continue;
    } else if (acc.status === "cooldown") {
      acc.status = "standby";
      acc.cooldownUntil = null;
    }

    const lastCheckMs = acc.lastQuotaCheck ? Date.parse(acc.lastQuotaCheck) : 0;
    if (!lastCheckMs || nowMs - lastCheckMs > QUOTA_STALE_MS) {
      acc = await refreshAccountQuota(acc, agyBin);
      const idx = state.accounts.findIndex((a) => a.id === acc.id);
      if (idx >= 0) state.accounts[idx] = acc;
    }

    if (acc.status === "auth_required") continue;

    const remaining = getRemainingForGroup(acc, group);
    const threshold = getThresholdForGroup(acc, group);

    // If quota is unknown (e.g. fresh account before first quota output), allow if not in cooldown
    const isEligible = remaining === null || remaining > threshold;

    if (isEligible) {
      for (const a of state.accounts) {
        if (a.id === acc.id) {
          a.status = "active";
        } else if (a.status === "active") {
          a.status = "standby";
        }
      }
      if (previousActive && previousActive.id !== acc.id) {
        const prevRem = getRemainingForGroup(previousActive, group);
        const prevThresh = getThresholdForGroup(previousActive, group);
        failoverLog = `Switching from ${previousActive.id} (${prevRem ?? "?"}% <= ${prevThresh}% threshold on ${group}) to ${acc.id} (${remaining ?? "?"}%)`;
      }
      state.activeAccountId = acc.id;
      const startedAt = new Date().toISOString();
      state.lastRunAt = startedAt;
      state.lastRun = {
        accountId: acc.id,
        group,
        model: model ?? null,
        startedAt,
      };
      await writePoolStateAtomic(state, poolDir);
      return {
        ok: true,
        selectedAccount: acc,
        group,
        failoverLog,
        state,
      };
    } else {
      const idx = state.accounts.findIndex((a) => a.id === acc.id);
      if (idx >= 0) state.accounts[idx].status = "below_threshold";
    }
  }

  await writePoolStateAtomic(state, poolDir);

  const summary = state.accounts
    .map((a) => `${a.id}: ${getRemainingForGroup(a, group) ?? "?"}% (min ${getThresholdForGroup(a, group)}%)`)
    .join(", ");
  const resets = state.accounts
    .flatMap((a) => a.quotas.map((q) => q.resetAt))
    .filter((r): r is string => Boolean(r))
    .sort();
  const nextReset = resets[0] ?? "unknown";

  return {
    ok: false,
    group,
    reason: `All accounts below minimum threshold for ${group} (${summary}). Nearest resetAt: ${nextReset}`,
    state,
  };
}

export async function markAccountCooldown(
  accountId: string,
  resetAtIso?: string | null,
  poolDir = DEFAULT_POOL_DIR,
): Promise<void> {
  const state = await readPoolState(poolDir);
  const acc = state.accounts.find((a) => a.id === accountId);
  if (!acc) return;
  acc.status = "cooldown";
  acc.cooldownUntil =
    resetAtIso || new Date(Date.now() + 60 * 60 * 1000).toISOString();
  await writePoolStateAtomic(state, poolDir);
}
