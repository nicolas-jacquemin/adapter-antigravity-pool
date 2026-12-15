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
  companyId: string;
  paused: boolean;
  activeAccountId: string | null;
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
  process.env.ANTIGRAVITY_LEGACY_AUTH_DIR || "/app/data/gemini-auth";
const PREVIOUS_LEGACY_GEMINI_AUTH_DIR =
  process.env.ANTIGRAVITY_PREVIOUS_LEGACY_AUTH_DIR || "/app/data/home/gemini";
export const DEFAULT_AGY_BIN =
  process.env.ANTIGRAVITY_CLI_BIN || "/paperclip/.local/bin/agy";
export const PRIMARY_COMPANY_ID = "7547141c-fafc-4068-b709-a3b6fd8edb08";
export const QUOTA_STALE_MS = 3 * 60 * 1000; // 3 minutes
export const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 5 * 60 * 1000; // 5 minutes default cooldown on 429

export function resolveDefaultRateLimitCooldownMs(): number {
  const raw = Number(process.env.ANTIGRAVITY_RATE_LIMIT_COOLDOWN_MS);
  if (Number.isFinite(raw) && raw > 0) return raw;
  return DEFAULT_RATE_LIMIT_COOLDOWN_MS;
}

const SAFE_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;

export function assertSafePoolId(value: string, label: string): void {
  if (typeof value !== "string" || value.trim() !== value || !SAFE_ID_PATTERN.test(value)) {
    throw new Error(`Invalid ${label}: expected only letters, numbers, "_" or "-".`);
  }
}

export function getCompanyPoolDir(companyId: string, baseDir = DEFAULT_POOL_DIR): string {
  assertSafePoolId(companyId, "companyId");
  return path.resolve(baseDir, companyId);
}

export function getAccountHomeDir(
  companyId: string,
  accountId: string,
  baseDir = DEFAULT_POOL_DIR,
): string {
  assertSafePoolId(accountId, "accountId");
  return path.join(getCompanyPoolDir(companyId, baseDir), accountId);
}

export function getPoolStatePath(poolDir = DEFAULT_POOL_DIR): string {
  return path.join(poolDir, "pool-state.json");
}

export function getCompanyPoolStatePath(companyId: string, baseDir = DEFAULT_POOL_DIR): string {
  return getPoolStatePath(getCompanyPoolDir(companyId, baseDir));
}

function isPathInside(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function copyLegacyOAuthHome(sourceHome: string, targetHome: string): Promise<void> {
  const sourceOAuthDir = path.join(sourceHome, ".gemini");
  if (!fsSync.existsSync(sourceOAuthDir)) return;
  await assertNoSymlinksInTree(sourceOAuthDir);
  await fs.mkdir(targetHome, { recursive: true });
  await fs.cp(sourceOAuthDir, path.join(targetHome, ".gemini"), {
    recursive: true,
    force: false,
    errorOnExist: true,
  });
}

async function assertNoSymlinksInTree(directory: string): Promise<void> {
  if ((await fs.lstat(directory)).isSymbolicLink()) {
    throw new Error(`Refusing symlinked legacy OAuth directory: ${directory}`);
  }
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name);
    const stats = await fs.lstat(entryPath);
    if (stats.isSymbolicLink()) {
      throw new Error(`Refusing symlink inside legacy OAuth directory: ${entryPath}`);
    }
    if (stats.isDirectory()) await assertNoSymlinksInTree(entryPath);
  }
}

async function assertCompanyPoolDirIsIsolated(companyId: string, baseDir: string): Promise<string> {
  const companyDir = getCompanyPoolDir(companyId, baseDir);
  await fs.mkdir(baseDir, { recursive: true });
  try {
    if ((await fs.lstat(companyDir)).isSymbolicLink()) {
      throw new Error(`Refusing symlinked Antigravity company directory: ${companyDir}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  await fs.mkdir(companyDir, { recursive: true });
  if ((await fs.lstat(companyDir)).isSymbolicLink()) {
    throw new Error(`Refusing symlinked Antigravity company directory: ${companyDir}`);
  }

  const [realBaseDir, realCompanyDir] = await Promise.all([
    fs.realpath(baseDir),
    fs.realpath(companyDir),
  ]);
  if (
    !isPathInside(realBaseDir, realCompanyDir) ||
    realCompanyDir !== path.join(realBaseDir, companyId)
  ) {
    throw new Error(`Refusing Antigravity company directory outside pool root: ${companyDir}`);
  }
  return companyDir;
}

/**
 * Confirms that a pool account uses only its own company's account directory.
 * The exact expected path prevents two accounts in one company sharing a HOME.
 */
export async function assertAccountHomeIsIsolated(
  companyId: string,
  account: Pick<PoolAccount, "id" | "homeDir">,
  baseDir = DEFAULT_POOL_DIR,
): Promise<void> {
  assertSafePoolId(companyId, "companyId");
  if (typeof account.homeDir !== "string" || account.homeDir.length === 0) {
    throw new Error(`Invalid Antigravity OAuth HOME for account ${account.id}.`);
  }
  assertSafePoolId(account.id, "accountId");

  const companyDir = await assertCompanyPoolDirIsIsolated(companyId, baseDir);
  const expectedHome = path.resolve(companyDir, account.id);
  const resolvedHome = path.resolve(account.homeDir);
  if (resolvedHome !== expectedHome || !isPathInside(companyDir, resolvedHome)) {
    throw new Error(
      `Refusing Antigravity OAuth HOME for account ${account.id}: it must be isolated under ${companyDir}.`,
    );
  }

  try {
    if ((await fs.lstat(expectedHome)).isSymbolicLink()) {
      throw new Error(`Refusing symlinked Antigravity account HOME: ${expectedHome}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  await fs.mkdir(expectedHome, { recursive: true });
  const [realCompanyDir, realHome] = await Promise.all([
    fs.realpath(companyDir),
    fs.realpath(expectedHome),
  ]);
  if (
    !isPathInside(realCompanyDir, realHome) ||
    realHome !== path.join(realCompanyDir, account.id)
  ) {
    throw new Error(
      `Refusing Antigravity OAuth HOME for account ${account.id}: resolved path escapes its company/account directory.`,
    );
  }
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
 * Initializes one company's pool state, migrating legacy global data only for
 * the primary company.
 */
export async function ensurePoolStateInitialized(
  companyId: string,
  baseDir = DEFAULT_POOL_DIR,
  legacyAuthDir = LEGACY_GEMINI_AUTH_DIR,
): Promise<PoolState> {
  assertSafePoolId(companyId, "companyId");
  const companyDir = await assertCompanyPoolDirIsIsolated(companyId, baseDir);
  const statePath = getPoolStatePath(companyDir);

  try {
    const raw = await fs.readFile(statePath, "utf8");
    const parsed = JSON.parse(raw) as PoolState;
    if (!parsed || !Array.isArray(parsed.accounts)) {
      throw new Error(`Invalid Antigravity pool state at ${statePath}: "accounts" must be an array.`);
    }
    if (parsed.companyId !== companyId) {
      throw new Error(
        `Antigravity pool state at ${statePath} belongs to company ${parsed.companyId ?? "unknown"}, not ${companyId}.`,
      );
    }
    const accountIds = new Set<string>();
    for (const account of parsed.accounts) {
      if (!account || typeof account !== "object") {
        throw new Error(`Invalid Antigravity account in pool state at ${statePath}.`);
      }
      assertSafePoolId(account.id, "accountId");
      if (accountIds.has(account.id)) {
        throw new Error(`Duplicate Antigravity account ID ${account.id} in company ${companyId} pool state.`);
      }
      accountIds.add(account.id);
      await assertAccountHomeIsIsolated(companyId, account, baseDir);
    }
    return parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  let initialState: PoolState = {
    companyId,
    paused: false,
    activeAccountId: null,
    accounts: [],
  };

  if (companyId === PRIMARY_COMPANY_ID) {
    const legacyPoolPath = getPoolStatePath(baseDir);
    let legacyState: PoolState | null = null;
    try {
      const raw = await fs.readFile(legacyPoolPath, "utf8");
      const parsed = JSON.parse(raw) as PoolState;
      if (parsed && Array.isArray(parsed.accounts)) legacyState = parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new Error(`Unable to migrate legacy Antigravity pool state: ${String(error)}`);
      }
    }

    if (legacyState?.companyId && legacyState.companyId !== companyId) {
      throw new Error(
        `Refusing to migrate legacy Antigravity pool state owned by company ${legacyState.companyId}.`,
      );
    }
    const migrationAuthDir = fsSync.existsSync(legacyAuthDir)
      ? legacyAuthDir
      : fsSync.existsSync(PREVIOUS_LEGACY_GEMINI_AUTH_DIR)
        ? PREVIOUS_LEGACY_GEMINI_AUTH_DIR
        : null;
    if (legacyState?.accounts.length === 0 && migrationAuthDir) {
      legacyState = null;
    }

    if (legacyState) {
      const migratedAccounts: PoolAccount[] = [];
      const migratedIds = new Set<string>();
      const legacyHomes: string[] = [];
      for (const account of legacyState.accounts) {
        if (!account || typeof account !== "object" || typeof account.homeDir !== "string") {
          throw new Error("Unable to migrate invalid account in legacy Antigravity pool state.");
        }
        assertSafePoolId(account.id, "accountId");
        if (migratedIds.has(account.id)) {
          throw new Error(`Duplicate Antigravity account ID ${account.id} in legacy pool state.`);
        }
        migratedIds.add(account.id);
        const homeDir = getAccountHomeDir(companyId, account.id, baseDir);
        const oldHome = path.resolve(account.homeDir);
        if (oldHome === path.resolve(baseDir) || isPathInside(oldHome, homeDir)) {
          throw new Error(
            `Refusing to migrate unsafe legacy OAuth HOME for account ${account.id}: ${oldHome}`,
          );
        }
        if (legacyHomes.some((existing) =>
          existing === oldHome || isPathInside(existing, oldHome) || isPathInside(oldHome, existing)
        )) {
          throw new Error(
            `Refusing to migrate shared or overlapping legacy OAuth HOME for account ${account.id}: ${oldHome}`,
          );
        }
        legacyHomes.push(oldHome);
        if (oldHome !== path.resolve(homeDir) && fsSync.existsSync(oldHome)) {
          await copyLegacyOAuthHome(oldHome, homeDir);
        }
        migratedAccounts.push({ ...account, homeDir });
      }
      initialState = {
        ...legacyState,
        companyId,
        accounts: migratedAccounts,
      };
    } else if (migrationAuthDir) {
      const homeDir = getAccountHomeDir(companyId, "default", baseDir);
      await assertNoSymlinksInTree(migrationAuthDir);
      await fs.mkdir(homeDir, { recursive: true });
      await fs.cp(migrationAuthDir, path.join(homeDir, ".gemini"), {
        recursive: true,
        force: false,
        errorOnExist: true,
      });
      initialState = {
        companyId,
        paused: false,
        activeAccountId: "default",
        accounts: [
          {
            id: "default",
            label: "Compte Principal",
            priority: 1,
            homeDir,
            minQuotaPercent: 15,
            status: "active",
            cooldownUntil: null,
            lastQuotaCheck: null,
            quotas: [],
          },
        ],
      };
    }
  }

  await writePoolStateAtomic(initialState, companyDir);
  for (const account of initialState.accounts) {
    await assertAccountHomeIsIsolated(companyId, account, baseDir);
  }
  return initialState;
}

export async function readPoolState(
  companyId: string,
  baseDir = DEFAULT_POOL_DIR,
): Promise<PoolState> {
  return ensurePoolStateInitialized(companyId, baseDir);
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
  companyId: string,
  model?: string | null,
  agyBin = DEFAULT_AGY_BIN,
  baseDir = DEFAULT_POOL_DIR,
  preferredAccountId?: string | null,
): Promise<PoolSelectionResult> {
  assertSafePoolId(companyId, "companyId");
  const state = await readPoolState(companyId, baseDir);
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
      reason: `No Antigravity OAuth account configured for company ${companyId}`,
      state,
    };
  }

  if (preferredAccountId) {
    const preferred = state.accounts.find((account) => account.id === preferredAccountId);
    if (!preferred) {
      return {
        ok: false,
        group,
        reason: `Antigravity account ${preferredAccountId} is not configured for company ${companyId}`,
        state,
      };
    }
  }

  const activeIdx = sorted.findIndex((a) => a.id === state.activeAccountId);
  let ordered =
    activeIdx >= 0
      ? [sorted[activeIdx], ...sorted.filter((_, i) => i !== activeIdx)]
      : sorted;
  if (preferredAccountId) {
    ordered = [
      state.accounts.find((account) => account.id === preferredAccountId)!,
      ...ordered.filter((account) => account.id !== preferredAccountId),
    ];
  }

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
      await writePoolStateAtomic(state, getCompanyPoolDir(companyId, baseDir));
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

  await writePoolStateAtomic(state, getCompanyPoolDir(companyId, baseDir));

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
  companyId: string,
  accountId: string,
  resetAtIso?: string | null,
  baseDir = DEFAULT_POOL_DIR,
): Promise<void> {
  assertSafePoolId(companyId, "companyId");
  assertSafePoolId(accountId, "accountId");
  const state = await readPoolState(companyId, baseDir);
  const acc = state.accounts.find((a) => a.id === accountId);
  if (!acc) return;
  acc.status = "cooldown";
  acc.cooldownUntil =
    resetAtIso || new Date(Date.now() + resolveDefaultRateLimitCooldownMs()).toISOString();
  await writePoolStateAtomic(state, getCompanyPoolDir(companyId, baseDir));
}

export async function markAccountAuthRequired(
  companyId: string,
  accountId: string,
  baseDir = DEFAULT_POOL_DIR,
): Promise<void> {
  assertSafePoolId(companyId, "companyId");
  assertSafePoolId(accountId, "accountId");
  const state = await readPoolState(companyId, baseDir);
  const acc = state.accounts.find((a) => a.id === accountId);
  if (!acc) return;
  acc.status = "auth_required";
  acc.cooldownUntil = null;
  await writePoolStateAtomic(state, getCompanyPoolDir(companyId, baseDir));
}
