import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { AntigravityModelDefinition } from "../types.js";
import { DEFAULT_AGY_BIN, DEFAULT_POOL_DIR, readPoolState, type PoolState } from "./pool-state.js";

const pexecFile = promisify(execFile);

const CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes
const cachedModels = new Map<string, { items: AntigravityModelDefinition[]; at: number }>();

export interface DiscoverModelsOptions {
  forceRefresh?: boolean;
  poolDir?: string;
}

/**
 * Parses `agy models` CLI output into AntigravityModelDefinition[].
 * Supports JSON output or line-based output (e.g. "gemini-4-hydrogen-high\tGemini Hydrogen (High)").
 */
export function parseAgyModelsOutput(output: string): AntigravityModelDefinition[] {
  const trimmed = output.trim();
  if (!trimmed) return [];

  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const arr = Array.isArray(parsed)
        ? parsed
        : (parsed as { models?: unknown[] }).models;
      if (Array.isArray(arr)) {
        return arr
          .map((item) => {
            if (typeof item === "string") return { id: item, label: item };
            if (item && typeof item === "object") {
              const obj = item as Record<string, unknown>;
              const id = String(obj.id ?? obj.name ?? obj.model ?? "").trim();
              if (!id) return null;
              return { id, label: String(obj.label ?? obj.displayName ?? id) };
            }
            return null;
          })
          .filter((m): m is AntigravityModelDefinition => m !== null);
      }
    } catch {
      // Fall through to line-based parsing
    }
  }

  const models: AntigravityModelDefinition[] = [];
  const seen = new Set<string>();
  for (const line of trimmed.split(/\r?\n/)) {
    // Strip ANSI escape sequences and spinner carriage returns.
    const clean = line
      .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "")
      .split("\r")
      .pop()!
      .trim();
    if (
      !clean ||
      clean.startsWith("#") ||
      clean.startsWith("-") ||
      clean.startsWith("ID") ||
      /^fetching\s+/i.test(clean)
    ) {
      continue;
    }
    const tabParts = clean.split("\t").map((p) => p.trim()).filter(Boolean);
    let id = "";
    let label = "";
    if (tabParts.length >= 2) {
      id = tabParts[0];
      label = tabParts[1];
    } else {
      const match = clean.match(/^([a-zA-Z0-9._:/-]+)(?:\s{2,}|\s+-\s+|\s+\|\s+)(.+)$/);
      id = match ? match[1].trim() : "";
      label = match ? match[2].trim() : "";
    }
    if (!id || seen.has(id) || id.length < 3 || /\s/.test(id)) continue;
    seen.add(id);
    models.push({ id, label: label || id });
  }
  return models;
}

async function resolveDiscoveryHomeDir(
  companyId: string | undefined,
  poolDir: string,
): Promise<string | null> {
  if (companyId) {
    try {
      const state = await readPoolState(companyId, poolDir);
      const active =
        state.accounts.find((a) => a.id === state.activeAccountId && a.status !== "auth_required") ??
        state.accounts.find((a) => a.status === "active" || a.status === "standby") ??
        state.accounts[0];
      if (active?.homeDir) return active.homeDir;
    } catch {
      return null;
    }
    return null;
  }

  // Global discovery (called by Paperclip's listModels / refreshModels without companyId):
  // inspect existing company pool-state.json files read-only to find an authenticated account HOME.
  try {
    const entries = await fs.readdir(poolDir, { withFileTypes: true });
    let fallbackAccountHome: string | null = null;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const statePath = path.join(poolDir, entry.name, "pool-state.json");
      try {
        const raw = await fs.readFile(statePath, "utf8");
        const state = JSON.parse(raw) as Partial<PoolState>;
        if (!Array.isArray(state.accounts) || state.accounts.length === 0) continue;
        const preferred =
          state.accounts.find((a) => a.id === state.activeAccountId && a.status !== "auth_required" && a.homeDir) ??
          state.accounts.find((a) => (a.status === "active" || a.status === "standby") && a.homeDir);
        if (preferred?.homeDir) return preferred.homeDir;
        if (!fallbackAccountHome && state.accounts[0]?.homeDir) {
          fallbackAccountHome = state.accounts[0].homeDir;
        }
      } catch {
        continue;
      }
    }
    if (fallbackAccountHome) return fallbackAccountHome;
  } catch {
    // Pool directory does not exist yet; fall through to process HOME.
  }

  const envHome = typeof process.env.HOME === "string" && process.env.HOME.trim() ? process.env.HOME.trim() : null;
  return envHome ?? (os.homedir() || null);
}

/**
 * Dynamically discovers available models from the installed `agy` CLI
 * using an authenticated pool account's HOME directory (or local HOME fallback),
 * with a 15-minute cache and optional forceRefresh.
 */
export async function discoverModels(
  fallbackModels: AntigravityModelDefinition[] = [],
  agyBin = DEFAULT_AGY_BIN,
  companyId?: string,
  options: DiscoverModelsOptions = {},
): Promise<AntigravityModelDefinition[]> {
  const cacheKey = companyId ?? "__global__";
  const cached = cachedModels.get(cacheKey);
  if (!options.forceRefresh && cached && Date.now() - cached.at < CACHE_TTL_MS) {
    return cached.items;
  }

  const poolDir = options.poolDir ?? DEFAULT_POOL_DIR;
  const homeDir = await resolveDiscoveryHomeDir(companyId, poolDir);
  if (!homeDir) return fallbackModels;

  try {
    const { stdout } = await pexecFile(agyBin, ["models"], {
      env: { ...process.env, HOME: homeDir, NO_BROWSER: "1" },
      timeout: 15_000,
    });
    const discovered = parseAgyModelsOutput(stdout);
    if (discovered.length > 0) {
      const hasInherit = discovered.some((m) => m.id === "inherit");
      const items = hasInherit
        ? discovered
        : [{ id: "inherit", label: "Auto (Inherit)" }, ...discovered];
      cachedModels.set(cacheKey, { items, at: Date.now() });
      return items;
    }
  } catch {
    // Fallback to static models if `agy models` is unavailable
  }

  return fallbackModels;
}
