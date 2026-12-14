import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  assertAccountHomeIsIsolated,
  ensurePoolStateInitialized,
  getAccountHomeDir,
  getCompanyPoolDir,
  getCompanyPoolStatePath,
  markAccountCooldown,
  PRIMARY_COMPANY_ID,
  readPoolState,
  selectAccountForRun,
  writePoolStateAtomic,
  type PoolAccount,
  type PoolState,
} from "../../src/server/pool-state.js";

const temporaryDirs: string[] = [];

async function createBaseDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "antigravity-pool-test-"));
  temporaryDirs.push(dir);
  return dir;
}

function account(
  companyId: string,
  baseDir: string,
  id: string,
  priority: number,
  remainingPercent = 80,
  minQuotaPercent = 15,
): PoolAccount {
  return {
    id,
    label: id,
    priority,
    homeDir: getAccountHomeDir(companyId, id, baseDir),
    minQuotaPercent,
    status: "standby",
    cooldownUntil: null,
    lastQuotaCheck: new Date().toISOString(),
    quotas: [
      {
        group: "Gemini Models (5h)",
        models: ["Gemini Models"],
        remainingPercent,
        resetAt: null,
      },
    ],
  };
}

async function writeState(
  companyId: string,
  baseDir: string,
  accounts: PoolAccount[],
  activeAccountId: string | null = accounts[0]?.id ?? null,
  paused = false,
): Promise<void> {
  const state: PoolState = { companyId, paused, activeAccountId, accounts };
  await writePoolStateAtomic(state, getCompanyPoolDir(companyId, baseDir));
}

afterEach(async () => {
  await Promise.all(temporaryDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("organization-scoped Antigravity pool state", () => {
  it("initializes separate empty states for different companies", async () => {
    const baseDir = await createBaseDir();
    const first = await ensurePoolStateInitialized("company-alpha", baseDir);
    const second = await ensurePoolStateInitialized("company-beta", baseDir);

    expect(first).toEqual({
      companyId: "company-alpha",
      paused: false,
      activeAccountId: null,
      accounts: [],
    });
    expect(second.companyId).toBe("company-beta");
    expect(getCompanyPoolStatePath("company-alpha", baseDir)).not.toBe(
      getCompanyPoolStatePath("company-beta", baseDir),
    );
    await expect(selectAccountForRun("company-beta", "gemini-4", "/missing/agy", baseDir))
      .resolves.toMatchObject({
        ok: false,
        reason: "No Antigravity OAuth account configured for company company-beta",
      });
  });

  it("applies group-specific thresholds and selection only to the requesting company's accounts", async () => {
    const baseDir = await createBaseDir();
    const firstCompany = "company-alpha";
    const secondCompany = "company-beta";
    await writeState(firstCompany, baseDir, [
      account(firstCompany, baseDir, "alpha-low", 1, 10, 15),
      account(firstCompany, baseDir, "alpha-ready", 2, 45, 50),
    ]);
    await writeState(secondCompany, baseDir, [
      account(secondCompany, baseDir, "beta-only", 1, 75),
    ]);

    const alphaState = await readPoolState(firstCompany, baseDir);
    alphaState.accounts[1]!.minQuotaByGroup = { "Gemini Models": 40 };
    await writePoolStateAtomic(alphaState, getCompanyPoolDir(firstCompany, baseDir));

    const alphaResult = await selectAccountForRun(firstCompany, "gemini-4", "/missing/agy", baseDir);
    const betaResult = await selectAccountForRun(secondCompany, "gemini-4", "/missing/agy", baseDir);

    expect(alphaResult.selectedAccount?.id).toBe("alpha-ready");
    expect(alphaResult.state.accounts.find((entry) => entry.id === "alpha-low")?.status).toBe("below_threshold");
    expect(betaResult.selectedAccount?.id).toBe("beta-only");
    expect(betaResult.state.accounts.map((entry) => entry.id)).toEqual(["beta-only"]);
  });

  it("pauses only the selected company's execution pool", async () => {
    const baseDir = await createBaseDir();
    await writeState("company-paused", baseDir, [
      account("company-paused", baseDir, "paused-account", 1),
    ], "paused-account", true);
    await writeState("company-running", baseDir, [
      account("company-running", baseDir, "running-account", 1),
    ]);

    const paused = await selectAccountForRun("company-paused", "gemini-4", "/missing/agy", baseDir);
    const running = await selectAccountForRun("company-running", "gemini-4", "/missing/agy", baseDir);

    expect(paused).toMatchObject({ ok: false, paused: true });
    expect(running).toMatchObject({ ok: true, selectedAccount: { id: "running-account" } });
  });

  it("rejects account homes outside the company's own account directory", async () => {
    const baseDir = await createBaseDir();
    const companyId = "company-alpha";
    const unsafe = account(companyId, baseDir, "account-a", 1);
    unsafe.homeDir = path.join(baseDir, "company-beta", "account-a");

    await expect(assertAccountHomeIsIsolated(companyId, unsafe, baseDir)).rejects.toThrow(
      "Refusing Antigravity OAuth HOME",
    );
    await writeState(companyId, baseDir, [unsafe]);
    await expect(readPoolState(companyId, baseDir)).rejects.toThrow(
      "Refusing Antigravity OAuth HOME",
    );
  });

  it("rejects unsafe company and account identifiers", async () => {
    const baseDir = await createBaseDir();
    expect(() => getCompanyPoolDir("../company-beta", baseDir)).toThrow("Invalid companyId");
    expect(() => getCompanyPoolDir("company-alpha\n", baseDir)).toThrow("Invalid companyId");
    expect(() => getAccountHomeDir("company-alpha", "../account", baseDir)).toThrow("Invalid accountId");
  });

  it("rejects symlinked company directories that could point into another company's pool", async () => {
    const baseDir = await createBaseDir();
    const target = getCompanyPoolDir("company-beta", baseDir);
    await fs.mkdir(target, { recursive: true });
    await fs.symlink(target, getCompanyPoolDir("company-alpha", baseDir), "dir");

    await expect(ensurePoolStateInitialized("company-alpha", baseDir)).rejects.toThrow(
      "Refusing symlinked Antigravity company directory",
    );
  });

  it("rejects symlinked account homes that could alias another account", async () => {
    const baseDir = await createBaseDir();
    const companyId = "company-alpha";
    const target = getAccountHomeDir(companyId, "account-b", baseDir);
    const link = getAccountHomeDir(companyId, "account-a", baseDir);
    await fs.mkdir(target, { recursive: true });
    await fs.symlink(target, link, "dir");

    await expect(
      assertAccountHomeIsIsolated(
        companyId,
        { id: "account-a", homeDir: link },
        baseDir,
      ),
    ).rejects.toThrow("Refusing symlinked Antigravity account HOME");
  });

  it("migrates the legacy global pool and OAuth homes only for the primary company", async () => {
    const baseDir = await createBaseDir();
    const oldHome = path.join(baseDir, "legacy-account-home");
    const legacyAuth = path.join(baseDir, "legacy-gemini-auth");
    await fs.mkdir(path.join(oldHome, ".gemini"), { recursive: true });
    await fs.mkdir(legacyAuth, { recursive: true });
    await fs.writeFile(path.join(oldHome, ".gemini", "oauth.json"), "legacy-account-token", "utf8");
    await fs.writeFile(path.join(baseDir, "pool-state.json"), JSON.stringify({
      paused: false,
      activeAccountId: "legacy-account",
      accounts: [
        {
          ...account(PRIMARY_COMPANY_ID, baseDir, "legacy-account", 1),
          homeDir: oldHome,
        },
      ],
    }), "utf8");
    await fs.writeFile(path.join(legacyAuth, "tokens.json"), "legacy-gemini-token", "utf8");

    const migrated = await ensurePoolStateInitialized(PRIMARY_COMPANY_ID, baseDir, legacyAuth);
    expect(migrated.accounts[0]?.homeDir).toBe(
      getAccountHomeDir(PRIMARY_COMPANY_ID, "legacy-account", baseDir),
    );
    expect(await fs.readFile(path.join(migrated.accounts[0]!.homeDir, ".gemini", "oauth.json"), "utf8"))
      .toBe("legacy-account-token");

    const otherCompany = "company-beta";
    const isolated = await ensurePoolStateInitialized(otherCompany, baseDir, legacyAuth);
    expect(isolated.accounts).toEqual([]);
    await expect(fs.access(getAccountHomeDir(otherCompany, "legacy-account", baseDir))).rejects.toThrow();
  });

  it("migrates standalone legacy gemini-auth contents into the primary account's .gemini directory", async () => {
    const baseDir = await createBaseDir();
    const legacyAuth = path.join(baseDir, "gemini-auth");
    await fs.mkdir(legacyAuth, { recursive: true });
    await fs.writeFile(path.join(legacyAuth, "oauth_creds.json"), "legacy-token", "utf8");

    const state = await ensurePoolStateInitialized(PRIMARY_COMPANY_ID, baseDir, legacyAuth);
    const home = getAccountHomeDir(PRIMARY_COMPANY_ID, "default", baseDir);
    expect(state.accounts[0]?.homeDir).toBe(home);
    expect(await fs.readFile(path.join(home, ".gemini", "oauth_creds.json"), "utf8"))
      .toBe("legacy-token");
  });

  it("marks cooldowns only inside the specified company's state", async () => {
    const baseDir = await createBaseDir();
    await writeState("company-alpha", baseDir, [
      account("company-alpha", baseDir, "shared-id", 1),
    ]);
    await writeState("company-beta", baseDir, [
      account("company-beta", baseDir, "shared-id", 1),
    ]);
    const until = new Date(Date.now() + 60_000).toISOString();

    await markAccountCooldown("company-alpha", "shared-id", until, baseDir);

    expect((await readPoolState("company-alpha", baseDir)).accounts[0]?.status).toBe("cooldown");
    expect((await readPoolState("company-beta", baseDir)).accounts[0]?.status).toBe("standby");
  });
});
