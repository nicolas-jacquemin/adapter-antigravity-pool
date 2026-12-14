import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { AntigravityModelDefinition } from "../types.js";
import { DEFAULT_AGY_BIN, readPoolState } from "./pool-state.js";

const pexecFile = promisify(execFile);

const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const cachedModels = new Map<string, { items: AntigravityModelDefinition[]; at: number }>();

/**
 * Parses `agy models` CLI output into AntigravityModelDefinition[].
 * Supports JSON output or line-based output (e.g. "gemini-4-hydrogen-high  Gemini 4 Hydrogen (High)").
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
    const clean = line.trim();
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

/**
 * Dynamically discovers available models from the installed `agy` CLI
 * using the active pool account's HOME directory, with a 5-minute cache.
 */
export async function discoverModels(
  fallbackModels: AntigravityModelDefinition[] = [],
  agyBin = DEFAULT_AGY_BIN,
  companyId?: string,
): Promise<AntigravityModelDefinition[]> {
  if (!companyId) return fallbackModels;
  const cached = cachedModels.get(companyId);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.items;

  let homeDir: string | null = null;
  try {
    const state = await readPoolState(companyId);
    const active = state.accounts.find((a) => a.id === state.activeAccountId) ?? state.accounts[0];
    if (active?.homeDir) homeDir = active.homeDir;
  } catch {
    return fallbackModels;
  }
  if (!homeDir) return fallbackModels;

  try {
    const { stdout } = await pexecFile(agyBin, ["models"], {
      env: { ...process.env, HOME: homeDir, NO_BROWSER: "1" },
      timeout: 15_000,
    });
    const discovered = parseAgyModelsOutput(stdout);
    if (discovered.length > 0) {
      cachedModels.set(companyId, { items: discovered, at: Date.now() });
      return discovered;
    }
  } catch {
    // Fallback to static models if `agy models` is unavailable
  }

  return fallbackModels;
}
