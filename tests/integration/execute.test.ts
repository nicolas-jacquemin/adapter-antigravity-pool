/**
 * @fileoverview Integration test suite for the local Antigravity execution flow.
 * Mocks the process spawn APIs to assert modern stream-json CLI flags, model passing,
 * effort parameters, conversation resumption, and rate-limit rotation.
 *
 * @copyright Antigravity Adapter Contributors
 * @license MIT
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import { execute } from "../../src/server/execute.js";
import {
  DEFAULT_RATE_LIMIT_COOLDOWN_MS,
  getAccountHomeDir,
  getCompanyPoolDir,
  readPoolState,
  writePoolStateAtomic,
  type PoolAccount,
  type PoolState,
} from "../../src/server/pool-state.js";

const { poolBaseDir } = vi.hoisted(() => {
  const root = `/tmp/antigravity-execute-test-${process.pid}`;
  process.env.ANTIGRAVITY_POOL_DIR = root;
  return { poolBaseDir: root };
});

const {
  runAdapterExecutionTargetProcess,
  ensureAdapterExecutionTargetCommandResolvable,
  resolveAdapterExecutionTargetCommandForLogs,
} = vi.hoisted(() => ({
  runAdapterExecutionTargetProcess: vi.fn(async () => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout: JSON.stringify({
      event: "result",
      result: {
        status: "SUCCESS",
        response: "Success response",
        conversation_id: "conv-123",
        usage: { input_tokens: 100, output_tokens: 25, cache_read_tokens: 10 },
      },
    }),
    stderr: "",
    pid: 123,
    startedAt: new Date().toISOString(),
  })),
  ensureAdapterExecutionTargetCommandResolvable: vi.fn(async () => undefined),
  resolveAdapterExecutionTargetCommandForLogs: vi.fn(async () => "/usr/local/bin/agy"),
}));

vi.mock("@paperclipai/adapter-utils/execution-target", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/execution-target")>(
    "@paperclipai/adapter-utils/execution-target",
  );
  return {
    ...actual,
    runAdapterExecutionTargetProcess,
    ensureAdapterExecutionTargetCommandResolvable,
    resolveAdapterExecutionTargetCommandForLogs,
  };
});

vi.mock("@paperclipai/adapter-utils/server-utils", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/server-utils")>(
    "@paperclipai/adapter-utils/server-utils",
  );
  return {
    ...actual,
    ensureAbsoluteDirectory: vi.fn(async () => undefined),
  };
});

describe("antigravity local execution", () => {
  const companyId = "company-1";

  function makeAccount(id: string, priority: number): PoolAccount {
    return {
      id,
      label: id,
      priority,
      homeDir: getAccountHomeDir(companyId, id, poolBaseDir),
      minQuotaPercent: 15,
      status: priority === 1 ? "active" : "standby",
      cooldownUntil: null,
      lastQuotaCheck: new Date().toISOString(),
      quotas: [],
    };
  }

  async function writeCompanyState(accounts = [makeAccount("account-1", 1)]): Promise<void> {
    const state: PoolState = {
      companyId,
      paused: false,
      activeAccountId: accounts[0]?.id ?? null,
      accounts,
    };
    await writePoolStateAtomic(state, getCompanyPoolDir(companyId, poolBaseDir));
  }

  beforeAll(async () => {
    await fs.rm(poolBaseDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await writeCompanyState();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  afterAll(async () => {
    await fs.rm(poolBaseDir, { recursive: true, force: true });
  });

  it("successfully invokes agy with -p, stream-json output format, and permission flags", async () => {
    const result = await execute({
      runId: "run-local-1",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "Antigravity CEO",
        adapterType: "antigravity_local",
        adapterConfig: {},
      },
      runtime: {
        sessionId: null,
        sessionParams: null,
        sessionDisplayId: null,
        taskKey: null,
      },
      config: {
        command: "agy",
      },
      context: {
        paperclipWorkspace: {
          cwd: "/home/user/workspace",
          source: "project_primary",
        },
      },
      onLog: async () => {},
    });

    expect(result.exitCode).toBe(0);
    expect(result.summary).toBe("Success response");
    expect(result.sessionId).toBe("conv-123");
    expect(result.sessionParams).toMatchObject({
      companyId,
      accountProfile: "account-1",
    });
    expect(runAdapterExecutionTargetProcess).toHaveBeenCalledTimes(1);

    const callArgs = runAdapterExecutionTargetProcess.mock.calls[0] as unknown as [
      string,
      unknown,
      string,
      string[],
    ];
    const cliArgs = callArgs[3];
    expect(cliArgs).toContain("-p");
    expect(cliArgs).toContain("--output-format");
    expect(cliArgs).toContain("stream-json");
    expect(cliArgs).toContain("--dangerously-skip-permissions");
  });

  it("passes --model and --effort flags when configured", async () => {
    await execute({
      runId: "run-local-2",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "Antigravity Worker",
        adapterType: "antigravity_local",
        adapterConfig: {},
      },
      runtime: {
        sessionId: null,
        sessionParams: null,
        sessionDisplayId: null,
        taskKey: null,
      },
      config: {
        command: "agy",
        model: "claude-opus-5-5-high",
        effort: "max",
      },
      context: {
        paperclipWorkspace: {
          cwd: "/home/user/workspace",
          source: "project_primary",
        },
      },
      onLog: async () => {},
    });

    const callArgs = runAdapterExecutionTargetProcess.mock.calls[0] as unknown as [
      string,
      unknown,
      string,
      string[],
    ];
    const cliArgs = callArgs[3];

    expect(cliArgs).toContain("--model");
    expect(cliArgs[cliArgs.indexOf("--model") + 1]).toBe("claude-opus-5-5-high");
    expect(cliArgs).toContain("--effort");
    expect(cliArgs[cliArgs.indexOf("--effort") + 1]).toBe("max");
  });

  it("resumes session with --conversation flag when valid sessionId is present", async () => {
    await execute({
      runId: "run-local-3",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "Antigravity Engineer",
        adapterType: "antigravity_local",
        adapterConfig: {},
      },
      runtime: {
        sessionId: "conv-existing-789",
        sessionParams: {
          sessionId: "conv-existing-789",
          companyId,
          accountProfile: "account-1",
          cwd: "/home/user/workspace",
        },
        sessionDisplayId: "conv-existing-789",
        taskKey: null,
      },
      config: {
        command: "agy",
      },
      context: {
        paperclipWorkspace: {
          cwd: "/home/user/workspace",
          source: "project_primary",
        },
      },
      onLog: async () => {},
    });

    const callArgs = runAdapterExecutionTargetProcess.mock.calls[0] as unknown as [
      string,
      unknown,
      string,
      string[],
    ];
    const cliArgs = callArgs[3];

    expect(cliArgs).toContain("--conversation");
    expect(cliArgs[cliArgs.indexOf("--conversation") + 1]).toBe("conv-existing-789");
  });

  it("retries with a fresh session when conversation is unrecoverable", async () => {
    runAdapterExecutionTargetProcess
      .mockResolvedValueOnce({
        exitCode: 1,
        signal: null,
        timedOut: false,
        stdout: "",
        stderr: "Error: conversation not found",
        pid: 201,
        startedAt: new Date().toISOString(),
      })
      .mockResolvedValueOnce({
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: JSON.stringify({
          event: "result",
          result: {
            status: "SUCCESS",
            response: "Recovered fresh conversation",
            conversation_id: "conv-fresh-999",
            usage: { input_tokens: 50, output_tokens: 20 },
          },
        }),
        stderr: "",
        pid: 202,
        startedAt: new Date().toISOString(),
      });

    const result = await execute({
      runId: "run-local-retry",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "Antigravity Worker",
        adapterType: "antigravity_local",
        adapterConfig: {},
      },
      runtime: {
        sessionId: "conv-expired-111",
        sessionParams: {
          sessionId: "conv-expired-111",
          companyId,
          accountProfile: "account-1",
          cwd: "/home/user/workspace",
        },
        sessionDisplayId: "conv-expired-111",
        taskKey: null,
      },
      config: {
        command: "agy",
      },
      context: {
        paperclipWorkspace: {
          cwd: "/home/user/workspace",
          source: "project_primary",
        },
      },
      onLog: async () => {},
    });

    expect(runAdapterExecutionTargetProcess).toHaveBeenCalledTimes(2);
    expect(result.exitCode).toBe(0);
    expect(result.summary).toBe("Recovered fresh conversation");
    expect(result.sessionId).toBe("conv-fresh-999");
  });

  it("skips resuming session when saved cwd does not match current workspace cwd", async () => {
    const logs: string[] = [];
    const result = await execute({
      runId: "run-local-cwd-mismatch",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "Antigravity Worker",
        adapterType: "antigravity_local",
        adapterConfig: {},
      },
      runtime: {
        sessionId: "conv-other-cwd",
        sessionParams: {
          sessionId: "conv-other-cwd",
          companyId,
          accountProfile: "account-1",
          cwd: "/different/directory",
        },
        sessionDisplayId: "conv-other-cwd",
        taskKey: null,
      },
      config: {
        command: "agy",
      },
      context: {
        paperclipWorkspace: {
          cwd: "/home/user/workspace",
          source: "project_primary",
        },
      },
      onLog: async (_stream, chunk) => {
        logs.push(chunk);
      },
    });

    expect(result.exitCode).toBe(0);
    expect(logs.join("")).toContain("and will not be resumed");

    const callArgs = runAdapterExecutionTargetProcess.mock.calls[0] as unknown as [
      string,
      unknown,
      string,
      string[],
    ];
    const cliArgs = callArgs[3];
    expect(cliArgs).not.toContain("--conversation");
  });

  it("dispatches usage checkpoints to onUsage hook during execution", async () => {
    const usageCheckpoints: unknown[] = [];
    runAdapterExecutionTargetProcess.mockImplementationOnce(async (_runId, _target, _command, _args, options) => {
      // Simulate stdout emission of stream-json chunks
      const stdoutChunk = `${JSON.stringify({
        event: "step_update",
        step_update: {
          usage: { input_tokens: 500, output_tokens: 200, cache_read_tokens: 100 },
        },
      })}\n`;
      await options.onLog("stdout", stdoutChunk);

      const finalChunk = `${JSON.stringify({
        event: "result",
        result: {
          status: "SUCCESS",
          response: "Finished",
          usage: { input_tokens: 500, output_tokens: 200, cache_read_tokens: 100 },
        },
      })}\n`;
      await options.onLog("stdout", finalChunk);

      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: stdoutChunk + finalChunk,
        stderr: "",
        pid: 300,
        startedAt: new Date().toISOString(),
      };
    });

    const result = await execute({
      runId: "run-local-usage-hook",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "Antigravity Worker",
        adapterType: "antigravity_local",
        adapterConfig: {},
      },
      runtime: {
        sessionId: null,
        sessionParams: null,
        sessionDisplayId: null,
        taskKey: null,
      },
      config: {
        command: "agy",
      },
      context: {
        paperclipWorkspace: {
          cwd: "/home/user/workspace",
          source: "project_primary",
        },
      },
      onLog: async () => {},
      onUsage: async (checkpoint) => {
        usageCheckpoints.push(checkpoint);
      },
    });

    expect(result.exitCode).toBe(0);
    expect(result.usage).toEqual({
      inputTokens: 500,
      outputTokens: 200,
      cachedInputTokens: 100,
    });
    expect(usageCheckpoints.length).toBeGreaterThan(0);
    expect(usageCheckpoints[0]).toMatchObject({
      usage: {
        inputTokens: 500,
        outputTokens: 200,
        cachedInputTokens: 100,
      },
      provider: "antigravity",
    });
  });

  it("retries HTTP 429 only with an account from the same company's pool state", async () => {
    await writeCompanyState([
      makeAccount("account-1", 1),
      makeAccount("account-2", 2),
    ]);
    const outsider: PoolAccount = {
      ...makeAccount("account-2", 1),
      homeDir: getAccountHomeDir("company-2", "account-2", poolBaseDir),
    };
    const outsiderState: PoolState = {
      companyId: "company-2",
      paused: false,
      activeAccountId: "account-2",
      accounts: [outsider],
    };
    await writePoolStateAtomic(outsiderState, getCompanyPoolDir("company-2", poolBaseDir));
    runAdapterExecutionTargetProcess.mockResolvedValueOnce({
      exitCode: 1,
      signal: null,
      timedOut: false,
      stdout: "",
      stderr: "HTTP 429 Too Many Requests",
      pid: 401,
      startedAt: new Date().toISOString(),
    });

    const result = await execute({
      runId: "run-local-429",
      agent: {
        id: "agent-1",
        companyId,
        name: "Antigravity Worker",
        adapterType: "antigravity_local",
        adapterConfig: {},
      },
      runtime: {
        sessionId: null,
        sessionParams: null,
        sessionDisplayId: null,
        taskKey: null,
      },
      config: { command: "agy" },
      context: {
        paperclipWorkspace: {
          cwd: "/home/user/workspace",
          source: "project_primary",
        },
      },
      onLog: async () => {},
    });

    expect(result.exitCode).toBe(0);
    expect(runAdapterExecutionTargetProcess).toHaveBeenCalledTimes(2);
    const firstCall = runAdapterExecutionTargetProcess.mock.calls[0] as unknown as [
      string,
      unknown,
      string,
      string[],
      { env: Record<string, string> },
    ];
    const retryCall = runAdapterExecutionTargetProcess.mock.calls[1] as unknown as [
      string,
      unknown,
      string,
      string[],
      { env: Record<string, string> },
    ];
    expect(firstCall[4].env.HOME).toBe(getAccountHomeDir(companyId, "account-1", poolBaseDir));
    expect(retryCall[4].env.HOME).toBe(getAccountHomeDir(companyId, "account-2", poolBaseDir));
    expect(retryCall[4].env.HOME).not.toBe(outsider.homeDir);
  });

  it("returns a paused business result before starting the CLI", async () => {
    await writeCompanyState([makeAccount("account-1", 1)]);
    const state: PoolState = {
      companyId,
      paused: true,
      activeAccountId: "account-1",
      accounts: [makeAccount("account-1", 1)],
    };
    await writePoolStateAtomic(state, getCompanyPoolDir(companyId, poolBaseDir));

    const result = await execute({
      runId: "run-local-paused",
      agent: {
        id: "agent-1",
        companyId,
        name: "Antigravity Worker",
        adapterType: "antigravity_local",
        adapterConfig: {},
      },
      runtime: {
        sessionId: null,
        sessionParams: null,
        sessionDisplayId: null,
        taskKey: null,
      },
      config: { command: "agy" },
      context: { paperclipWorkspace: { cwd: "/tmp", source: "project_primary" } },
      onLog: async () => {},
    });

    expect(result).toMatchObject({ errorCode: "adapter_paused", exitCode: 0 });
    expect(runAdapterExecutionTargetProcess).not.toHaveBeenCalled();
  });

  it("does not trigger cooldown when a successful run mentions 429 or auth terms in stdout", async () => {
    await writeCompanyState([
      makeAccount("account-1", 1),
      makeAccount("account-2", 2),
    ]);
    runAdapterExecutionTargetProcess.mockResolvedValueOnce({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout:
        '{"event":"message","role":"assistant","content":"Handled HTTP 429 rate limit and 401 refresh_token logic."}\n' +
        '{"event":"result","result":{"status":"SUCCESS","conversation_id":"conv-ok","response":"Fixed 429 rate limit handling"}}\n',
      stderr: "",
      pid: 402,
      startedAt: new Date().toISOString(),
    });

    const result = await execute({
      runId: "run-false-positive-stdout",
      agent: {
        id: "agent-1",
        companyId,
        name: "Antigravity Worker",
        adapterType: "antigravity_local",
        adapterConfig: {},
      },
      runtime: {
        sessionId: null,
        sessionParams: null,
        sessionDisplayId: null,
        taskKey: null,
      },
      config: { command: "agy" },
      context: {
        paperclipWorkspace: {
          cwd: "/home/user/workspace",
          source: "project_primary",
        },
      },
      onLog: async () => {},
    });

    expect(result.exitCode).toBe(0);
    expect(result.errorCode).toBeUndefined();
    expect(runAdapterExecutionTargetProcess).toHaveBeenCalledTimes(1);
    const updated = await readPoolState(companyId, poolBaseDir);
    expect(updated.accounts.find((a) => a.id === "account-1")?.status).toBe("active");
    expect(updated.accounts.find((a) => a.id === "account-1")?.cooldownUntil).toBeNull();
  });

  it("marks auth_required (not cooldown) on authentication failures and rotates to another account", async () => {
    await writeCompanyState([
      makeAccount("account-1", 1),
      makeAccount("account-2", 2),
    ]);
    runAdapterExecutionTargetProcess.mockResolvedValueOnce({
      exitCode: 1,
      signal: null,
      timedOut: false,
      stdout: "",
      stderr: "Error 401 Unauthorized: token expired",
      pid: 403,
      startedAt: new Date().toISOString(),
    });

    const result = await execute({
      runId: "run-auth-failover",
      agent: {
        id: "agent-1",
        companyId,
        name: "Antigravity Worker",
        adapterType: "antigravity_local",
        adapterConfig: {},
      },
      runtime: {
        sessionId: null,
        sessionParams: null,
        sessionDisplayId: null,
        taskKey: null,
      },
      config: { command: "agy" },
      context: {
        paperclipWorkspace: {
          cwd: "/home/user/workspace",
          source: "project_primary",
        },
      },
      onLog: async () => {},
    });

    expect(result.exitCode).toBe(0);
    expect(runAdapterExecutionTargetProcess).toHaveBeenCalledTimes(2);
    const updated = await readPoolState(companyId, poolBaseDir);
    expect(updated.accounts.find((a) => a.id === "account-1")?.status).toBe("auth_required");
    expect(updated.accounts.find((a) => a.id === "account-1")?.cooldownUntil).toBeNull();
  });

  it("uses the 5-minute default cooldown when HTTP 429 has no explicit reset time", async () => {
    await writeCompanyState([makeAccount("account-1", 1)]);
    const beforeMs = Date.now();
    runAdapterExecutionTargetProcess.mockResolvedValueOnce({
      exitCode: 1,
      signal: null,
      timedOut: false,
      stdout: "",
      stderr: "HTTP 429 Too Many Requests",
      pid: 404,
      startedAt: new Date().toISOString(),
    });

    const result = await execute({
      runId: "run-default-cooldown",
      agent: {
        id: "agent-1",
        companyId,
        name: "Antigravity Worker",
        adapterType: "antigravity_local",
        adapterConfig: {},
      },
      runtime: {
        sessionId: null,
        sessionParams: null,
        sessionDisplayId: null,
        taskKey: null,
      },
      config: { command: "agy" },
      context: {
        paperclipWorkspace: {
          cwd: "/home/user/workspace",
          source: "project_primary",
        },
      },
      onLog: async () => {},
    });

    expect(result.errorCode).toBe("rate_limited");
    const updated = await readPoolState(companyId, poolBaseDir);
    const acc = updated.accounts.find((a) => a.id === "account-1");
    expect(acc?.status).toBe("cooldown");
    expect(acc?.cooldownUntil).toBeTruthy();
    const untilMs = Date.parse(acc!.cooldownUntil!);
    expect(untilMs).toBeGreaterThanOrEqual(beforeMs + DEFAULT_RATE_LIMIT_COOLDOWN_MS - 1_000);
    expect(untilMs).toBeLessThanOrEqual(Date.now() + DEFAULT_RATE_LIMIT_COOLDOWN_MS + 5_000);
  });
});
