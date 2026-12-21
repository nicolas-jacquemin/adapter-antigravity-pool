/**
 * @fileoverview Core execution engine for Google Antigravity local CLI integrations.
 * Decomposes process spawning, multi-account routing, stream telemetry, token checkpoints,
 * tools/MCP tracking, rate-limit failovers, and autonomous error recovery into a robust pipeline.
 *
 * @copyright Antigravity Adapter Contributors
 * @license MIT
 */

import { createProviderStoppedBoundary } from "@paperclipai/adapter-utils/provider-stopped-boundary";
import { createUsageCheckpointLog } from "./usage-checkpoint.js";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AdapterExecutionContext, AdapterExecutionResult } from "@paperclipai/adapter-utils";
import {
  asBoolean,
  asNumber,
  asString,
  asStringArray,
  buildPaperclipEnv,
  buildRuntimeToolsEnv,
  buildInvocationEnvForLogs,
  ensureAbsoluteDirectory,
  ensurePaperclipSkillSymlink,
  ensurePathInEnv,
  isPaperclipSkillSourceMissing,
  joinPromptSections,
  parseObject,
  readPaperclipIssueWorkModeFromContext,
  readPaperclipRuntimeSkillEntries,
  refreshPaperclipWorkspaceEnvForExecution,
  removeMaintainerOnlySkillSymlinks,
  renderTemplate,
  resolveLegacyPaperclipDesiredSkillNames,
  hydrateFreshSessionHandoff,
  selectPaperclipPromptSections,
  selectInitialCommunicationGuidance,
  isPaperclipRecoveryWakePayload,
  DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
  DEFAULT_PAPERCLIP_CONVERSATION_PROMPT_TEMPLATE,
} from "@paperclipai/adapter-utils/server-utils";
import {
  adapterExecutionTargetIsRemote,
  adapterExecutionTargetRemoteCwd,
  adapterExecutionTargetSessionIdentity,
  adapterExecutionTargetSessionMatches,
  overrideAdapterExecutionTargetRemoteCwd,
  runAdapterExecutionTargetProcess,
  resolveAdapterExecutionTargetCommandForLogs,
  resolveAdapterExecutionTargetTimeoutSec,
  readAdapterExecutionTarget,
} from "@paperclipai/adapter-utils/execution-target";
import {
  DEFAULT_ANTIGRAVITY_LOCAL_MODEL,
  DEFAULT_LEADERSHIP_ARGON_MODEL,
  resolveAntigravityModel,
} from "../index.js";
import {
  parseAntigravityStreamJson,
  createAntigravityStreamParser,
  isAntigravityRateLimited,
  detectAntigravityAuthRequired,
  extractAntigravityResetTime,
  isAntigravitySessionUnrecoverable,
  describeAntigravityFailure,
} from "./parse.js";
import {
  recordAntigravityRunUsage,
  classifyAntigravityModelFamily,
  isAgentLeadershipRole,
  readCompanyPoolRuntimeConfig,
  prepareAntigravityAccountProfileHome,
  type AntigravityExecutionCandidate,
} from "./quota.js";
import { resolveAntigravitySkillsHome } from "./skills.js";
import {
  DEFAULT_POOL_DIR,
  assertAccountHomeIsIsolated,
  assertSafePoolId,
  selectAccountForRun,
  markAccountCooldown,
  markAccountAuthRequired,
  resolveDefaultRateLimitCooldownMs,
  type PoolAccount,
} from "./pool-state.js";

const __moduleDir = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ANTIGRAVITY_TERMINAL_RESULT_GRACE_MS = 1_000;

function isAttemptFailure(attempt: {
  proc: { exitCode: number | null };
  parsed: { status: string | null };
}): boolean {
  return attempt.proc.exitCode !== 0 || attempt.parsed.status === "ERROR";
}

function extractAttemptFailureSignals(attempt: {
  proc: { stdout: string; stderr: string };
  parsed: {
    status: string | null;
    summary: string;
    errorMessage: string | null;
    resultEvent: Record<string, unknown> | null;
  };
}): { errorOutput: string; stderr: string } {
  const errorParts: string[] = [];
  if (attempt.parsed.errorMessage) {
    errorParts.push(attempt.parsed.errorMessage);
  }
  if (attempt.parsed.status === "ERROR" && attempt.parsed.resultEvent) {
    const rawError = attempt.parsed.resultEvent.error;
    const rawMessage = attempt.parsed.resultEvent.message;
    if (typeof rawError === "string" && rawError.trim()) errorParts.push(rawError);
    if (typeof rawMessage === "string" && rawMessage.trim()) errorParts.push(rawMessage);
  }
  // Only fall back to raw stdout when the process produced no structured stream-json output.
  if (
    errorParts.length === 0 &&
    attempt.parsed.status === null &&
    !attempt.parsed.resultEvent &&
    !attempt.parsed.summary
  ) {
    errorParts.push(attempt.proc.stdout);
  }
  return {
    errorOutput: errorParts.join("\n"),
    stderr: attempt.proc.stderr,
  };
}

function hasNonEmptyEnvValue(env: Record<string, unknown>, key: string): boolean {
  const raw = env[key];
  return typeof raw === "string" && raw.trim().length > 0;
}

function buildHeadlessEnv(env: Record<string, string>): Record<string, string> {
  const next = { ...env };
  const term = env.TERM?.trim().toLowerCase();
  if (!term || term === "dumb" || term === "vt100") {
    next.TERM = "xterm-256color";
  }
  if (!next.COLORTERM?.trim()) {
    next.COLORTERM = "truecolor";
  }
  next.NO_BROWSER = "1";
  delete next.NO_COLOR;
  return next;
}

function buildAntigravityRuntimeEnv(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(ensurePathInEnv({ ...process.env, ...buildHeadlessEnv(env) })).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}

function renderPaperclipEnvNote(env: Record<string, string>): string {
  const paperclipKeys = Object.keys(env)
    .filter((key) => key.startsWith("PAPERCLIP_"))
    .sort();
  if (paperclipKeys.length === 0) return "";
  return [
    "Paperclip runtime note:",
    `The following PAPERCLIP_* environment variables are available in this run: ${paperclipKeys.join(", ")}`,
    "Do not assume these variables are missing without checking your shell environment.",
    "",
    "",
  ].join("\n");
}

function renderApiAccessNote(env: Record<string, string>): string {
  if (!hasNonEmptyEnvValue(env, "PAPERCLIP_API_URL") || !hasNonEmptyEnvValue(env, "PAPERCLIP_API_KEY")) return "";
  return [
    "Paperclip API access note:",
    "Use run_command with curl to make Paperclip API requests.",
    "GET example:",
    `  run_command({ CommandLine: "curl -s -H \\"Authorization: Bearer $PAPERCLIP_API_KEY\\" \\"$PAPERCLIP_API_URL/api/agents/me\\"" })`,
    "POST/PATCH example:",
    `  run_command({ CommandLine: "curl -s -X POST -H \\"Authorization: Bearer $PAPERCLIP_API_KEY\\" -H 'Content-Type: application/json' -H \\"X-Paperclip-Run-Id: $PAPERCLIP_RUN_ID\\" -d '{...}' \\"$PAPERCLIP_API_URL/api/issues/$PAPERCLIP_TASK_ID/checkout\\"" })`,
    "When PAPERCLIP_TASK_ID is not set, substitute a real issue id from the current context; never send a placeholder like {id} in the URL.",
    "",
    "",
  ].join("\n");
}

async function ensureAntigravitySkillsInjected(
  onLog: AdapterExecutionContext["onLog"],
  skillsEntries: Array<{ key: string; runtimeName: string; source: string }>,
  desiredSkillNames?: string[],
  skillsHome = resolveAntigravitySkillsHome({}),
): Promise<void> {
  const desiredSet = new Set(desiredSkillNames ?? skillsEntries.map((entry) => entry.key));
  const selectedEntries = skillsEntries.filter((entry) => desiredSet.has(entry.key));
  if (selectedEntries.length === 0) return;

  try {
    await fs.mkdir(skillsHome, { recursive: true });
  } catch (err) {
    await onLog(
      "stderr",
      `[paperclip] Failed to prepare Antigravity skills directory ${skillsHome}: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    return;
  }

  const removedSkills = await removeMaintainerOnlySkillSymlinks(
    skillsHome,
    selectedEntries.map((entry) => entry.runtimeName),
  );
  for (const skillName of removedSkills) {
    await onLog(
      "stderr",
      `[paperclip] Removed maintainer-only Antigravity skill "${skillName}" from ${skillsHome}\n`,
    );
  }

  const linkSkill = async (src: string, tgt: string) => {
    try {
      await fs.symlink(src, tgt, process.platform === "win32" ? "junction" : "dir");
    } catch {
      await fs.symlink(src, tgt);
    }
  };

  for (const entry of selectedEntries) {
    const target = path.join(skillsHome, entry.runtimeName);
    try {
      const result = await ensurePaperclipSkillSymlink(entry.source, target, linkSkill);
      if (result === "skipped") continue;
      await onLog(
        "stderr",
        `[paperclip] ${result === "repaired" ? "Repaired" : "Linked"} Antigravity skill: ${entry.key}\n`,
      );
    } catch (err) {
      await onLog(
        "stderr",
        `[paperclip] Failed to link Antigravity skill "${entry.key}": ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }
}

function createRuntimeProgressLog(
  onLog: AdapterExecutionContext["onLog"],
  onRuntimeProgress: AdapterExecutionContext["onRuntimeProgress"],
): AdapterExecutionContext["onLog"] {
  if (!onRuntimeProgress) return onLog;

  let lineBuffer = "";
  let lastKey = "";
  let lastEmitMs = 0;

  const emitProgress = async (
    message: string,
    currentToolName: string | null = null,
    lastAssistantSnippet: string | null = null,
  ) => {
    const key = `${message}\0${currentToolName ?? ""}`;
    const now = Date.now();
    if (key === lastKey && now - lastEmitMs < 1_000) return;
    lastKey = key;
    lastEmitMs = now;
    try {
      await onRuntimeProgress({
        phase: "adapter_startup",
        message,
        currentToolName,
        lastAssistantSnippet,
        lastEventAt: new Date(now),
      });
    } catch {
      // Never fail execution due to runtime status reporting.
    }
  };

  return async (stream, chunk) => {
    await onLog(stream, chunk);
    if (stream !== "stdout") return;

    lineBuffer += chunk;
    const lines = lineBuffer.split(/\r?\n/);
    lineBuffer = lines.pop() ?? "";

    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed.startsWith("{")) continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== "object") continue;

      const eventType = typeof parsed.event === "string" ? parsed.event.trim() : "";
      if (eventType === "init") {
        await emitProgress("Thinking...");
        continue;
      }
      if (eventType !== "step_update") continue;
      const step =
        typeof parsed.step_update === "object" && parsed.step_update !== null
          ? (parsed.step_update as Record<string, unknown>)
          : null;
      if (!step) continue;

      const stepType = typeof step.step_type === "string" ? step.step_type.trim() : "";
      const state = typeof step.state === "string" ? step.state.trim().toUpperCase() : "";
      const toolInfo =
        typeof step.tool_info === "object" && step.tool_info !== null
          ? (step.tool_info as Record<string, unknown>)
          : null;
      const subagentInfo =
        typeof step.subagent_info === "object" && step.subagent_info !== null
          ? (step.subagent_info as Record<string, unknown>)
          : null;

      if (stepType === "thinking") {
        await emitProgress("Thinking...");
      } else if (
        stepType === "tool" ||
        stepType === "tool_call" ||
        stepType === "tool_result" ||
        toolInfo !== null ||
        subagentInfo !== null
      ) {
        const toolName =
          (typeof step.tool_name === "string" && step.tool_name) ||
          (typeof toolInfo?.name === "string" && toolInfo.name) ||
          (typeof step.tool === "string" && step.tool) ||
          (typeof step.name === "string" && step.name) ||
          (subagentInfo ? "invoke_subagent" : "tool");
        if (state === "DONE" || state === "ERROR" || state === "FAILED" || stepType === "tool_result") {
          await emitProgress("Thinking...");
        } else {
          await emitProgress(`Running ${toolName}`, toolName);
        }
      } else if (stepType === "agent_response") {
        const text =
          (typeof step.text_delta === "string" && step.text_delta) ||
          (typeof step.text === "string" && step.text) ||
          "";
        if (text.trim()) {
          await emitProgress("Responding...", null, text.trim().slice(0, 200));
        } else if (typeof step.thinking_delta === "string" || typeof step.thinking === "string") {
          await emitProgress("Thinking...");
        }
      }
    }
  };
}

/**
 * Core execution engine function for Google Antigravity local CLI integrations.
 * Supports streaming telemetries, account pooling, token checkpoints, tools, and error recoveries.
 *
 * @param ctx - The unified adapter execution context.
 * @returns A promise resolving to the final adapter execution output structure.
 */
export async function execute(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
  const {
    runId,
    agent,
    runtime,
    context,
    onLog,
    onMeta,
    onSpawn,
    authToken,
  } = ctx;

  const config = parseObject(ctx.config);
  const providerStop = createProviderStoppedBoundary(ctx.onProviderStopped);
  const executionTarget = readAdapterExecutionTarget({
    executionTarget: ctx.executionTarget,
    legacyRemoteExecution: ctx.executionTransport?.remoteExecution,
  });
  const executionTargetIsRemote = adapterExecutionTargetIsRemote(executionTarget);

  const command = asString(config.command, "agy").trim() || "agy";
  const envConfig = parseObject(config.env);
  const configuredModel = asString(config.model, "").trim();
  const model = resolveAntigravityModel(config.model, {
    ...(process.env as Record<string, unknown>),
    ...envConfig,
  });
  const effort = asString(config.effort, "").trim();
  const dangerouslySkipPermissions = asBoolean(config.dangerouslySkipPermissions, true);
  const explicitAccountProfile = asString(config.accountProfile, "").trim();

  const companyId = agent.companyId;
  assertSafePoolId(companyId, "companyId");
  const companyPoolConfig = await readCompanyPoolRuntimeConfig(companyId);
  const routingMode: "leadership" | "worker" = isAgentLeadershipRole(
    agent,
    config,
    companyPoolConfig?.managementRoles,
  )
    ? "leadership"
    : "worker";
  const hasExplicitModel =
    configuredModel.length > 0 &&
    configuredModel.toLowerCase() !== "inherit" &&
    configuredModel.toLowerCase() !== "auto";
  const executionModel =
    !hasExplicitModel && routingMode === "leadership" && classifyAntigravityModelFamily(model) !== "argon"
      ? DEFAULT_LEADERSHIP_ARGON_MODEL
      : model;
  const poolSelection = await selectAccountForRun(
    companyId,
    executionModel,
    command,
    DEFAULT_POOL_DIR,
    explicitAccountProfile && explicitAccountProfile !== "auto" ? explicitAccountProfile : null,
  );
  if (!poolSelection.ok) {
    const reason = poolSelection.reason || "Adapter antigravity_local is unavailable";
    await onLog("stderr", `[antigravity-pool] ${reason}\n`);
    return {
      exitCode: 0,
      signal: null,
      timedOut: false,
      errorMessage: reason,
      errorCode: poolSelection.paused
        ? "adapter_paused"
        : poolSelection.state.accounts.length === 0
          ? "account_not_configured"
          : "quota_threshold_reached",
    };
  }
  if (poolSelection.failoverLog) {
    await onLog("stdout", `[antigravity-pool] ${poolSelection.failoverLog}\n`);
  }
  const selectedPoolAccount = poolSelection.selectedAccount!;

  const timeoutSec = resolveAdapterExecutionTargetTimeoutSec(
    executionTarget,
    asNumber(config.timeoutSec, 0),
  );
  const graceSec = asNumber(config.graceSec, 15);
  const terminalResultCleanupGraceMs = Math.max(
    0,
    asNumber(config.terminalResultCleanupGraceMs, DEFAULT_ANTIGRAVITY_TERMINAL_RESULT_GRACE_MS),
  );

  const workspaceContext = parseObject(context.paperclipWorkspace);
  const workspaceCwd = asString(workspaceContext.cwd, "");
  const workspaceSource = asString(workspaceContext.source, "");
  const workspaceId = asString(workspaceContext.workspaceId, "");
  const workspaceRepoUrl = asString(workspaceContext.repoUrl, "");
  const workspaceRepoRef = asString(workspaceContext.repoRef, "");
  const agentHome = asString(workspaceContext.agentHome, "");
  const workspaceHints = Array.isArray(context.paperclipWorkspaces)
    ? context.paperclipWorkspaces.filter(
        (value): value is Record<string, unknown> => typeof value === "object" && value !== null,
      )
    : [];
  const configuredCwd = asString(config.cwd, "").trim();
  const useConfiguredInsteadOfAgentHome = workspaceSource === "agent_home" && configuredCwd.length > 0;
  const effectiveWorkspaceCwd = useConfiguredInsteadOfAgentHome ? "" : workspaceCwd;
  const cwd = path.resolve(effectiveWorkspaceCwd || configuredCwd || process.cwd());
  const effectiveExecutionCwd = adapterExecutionTargetRemoteCwd(executionTarget, cwd);
  const runtimeExecutionTarget = overrideAdapterExecutionTargetRemoteCwd(executionTarget, effectiveExecutionCwd);
  await ensureAbsoluteDirectory(cwd, { createIfMissing: true });

  const antigravitySkillEntries = await readPaperclipRuntimeSkillEntries(config, __moduleDir);
  const desiredAntigravitySkillNames = resolveLegacyPaperclipDesiredSkillNames(
    config,
    antigravitySkillEntries,
  );

  const baseEnv: Record<string, string> = {
    ...buildPaperclipEnv(agent),
    ...buildRuntimeToolsEnv(ctx.runtimeTools),
    ...(selectedPoolAccount ? { HOME: selectedPoolAccount.homeDir } : {}),
  };
  baseEnv.PAPERCLIP_RUN_ID = runId;

  const wakeTaskId =
    (typeof context.taskId === "string" && context.taskId.trim().length > 0 && context.taskId.trim()) ||
    (typeof context.issueId === "string" && context.issueId.trim().length > 0 && context.issueId.trim()) ||
    null;
  const wakeReason =
    typeof context.wakeReason === "string" && context.wakeReason.trim().length > 0
      ? context.wakeReason.trim()
      : null;
  const wakeCommentId =
    (typeof context.wakeCommentId === "string" && context.wakeCommentId.trim().length > 0 && context.wakeCommentId.trim()) ||
    (typeof context.commentId === "string" && context.commentId.trim().length > 0 && context.commentId.trim()) ||
    null;
  const approvalId =
    typeof context.approvalId === "string" && context.approvalId.trim().length > 0
      ? context.approvalId.trim()
      : null;
  const approvalStatus =
    typeof context.approvalStatus === "string" && context.approvalStatus.trim().length > 0
      ? context.approvalStatus.trim()
      : null;
  const linkedIssueIds = Array.isArray(context.issueIds)
    ? context.issueIds.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    : [];
  const issueWorkMode = readPaperclipIssueWorkModeFromContext(context);
  if (wakeTaskId) baseEnv.PAPERCLIP_TASK_ID = wakeTaskId;
  if (issueWorkMode) baseEnv.PAPERCLIP_ISSUE_WORK_MODE = issueWorkMode;
  if (wakeReason) baseEnv.PAPERCLIP_WAKE_REASON = wakeReason;
  if (wakeCommentId) baseEnv.PAPERCLIP_WAKE_COMMENT_ID = wakeCommentId;
  if (approvalId) baseEnv.PAPERCLIP_APPROVAL_ID = approvalId;
  if (approvalStatus) baseEnv.PAPERCLIP_APPROVAL_STATUS = approvalStatus;
  if (linkedIssueIds.length > 0) baseEnv.PAPERCLIP_LINKED_ISSUE_IDS = linkedIssueIds.join(",");

  refreshPaperclipWorkspaceEnvForExecution({
    env: baseEnv,
    envConfig,
    workspaceCwd: effectiveWorkspaceCwd,
    workspaceSource,
    workspaceId,
    workspaceRepoUrl,
    workspaceRepoRef,
    workspaceHints,
    agentHome,
    executionTargetIsRemote,
    executionCwd: effectiveExecutionCwd,
  });

  if (authToken) {
    baseEnv.PAPERCLIP_API_KEY = authToken;
  }

  // Company pool settings may tune retry behavior, but account selection and
  // all OAuth homes are exclusively sourced from this company's pool state.
  const autoRotateOnRateLimit = asBoolean(
    config.autoRotateOnRateLimit,
    companyPoolConfig?.autoRotateOnRateLimit ?? true,
  );
  const accountById = new Map(
    poolSelection.state.accounts.map((account) => [account.id, account] as const),
  );
  const candidateForAccount = (account: PoolAccount): AntigravityExecutionCandidate => ({
    accountKey: account.id,
    model: executionModel,
    family: classifyAntigravityModelFamily(executionModel),
    usagePct: 0,
    weeklyUsagePct: 0,
  });
  let currentCandidate = candidateForAccount(selectedPoolAccount);

  const extraArgs = (() => {
    const fromExtraArgs = asStringArray(config.extraArgs);
    if (fromExtraArgs.length > 0) return fromExtraArgs;
    return asStringArray(config.args);
  })();
  const promptTemplate = asString(
    config.promptTemplate,
    context.conversationMode === true
      ? DEFAULT_PAPERCLIP_CONVERSATION_PROMPT_TEMPLATE
      : DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
  );
  const bootstrapPromptTemplate = asString(config.bootstrapPromptTemplate, "");

  let instructionsPrefix = "";
  const instructionsFilePath = asString(config.instructionsFilePath, "").trim();
  const instructionsDir = instructionsFilePath ? `${path.dirname(instructionsFilePath)}/` : "";
  if (instructionsFilePath) {
    try {
      const content = await fs.readFile(instructionsFilePath, "utf8");
      if (content.trim()) {
        instructionsPrefix =
          `${content.trim()}\n\n` +
          `The above agent instructions were loaded from ${instructionsFilePath}. ` +
          `Resolve any relative file references from ${instructionsDir}.\n\n`;
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      await onLog("stdout", `[paperclip] Warning: could not read instructions file "${instructionsFilePath}": ${reason}\n`);
    }
  }

  const runtimeSessionParams = parseObject(runtime?.sessionParams);
  const runtimeSessionId = asString(runtimeSessionParams.sessionId, runtime?.sessionId ?? "");
  const runtimeSessionCwd = asString(runtimeSessionParams.cwd, "");
  const runtimeSessionAccount = asString(runtimeSessionParams.accountProfile, "");
  const runtimeSessionCompanyId = asString(runtimeSessionParams.companyId, "");
  const runtimeRemoteExecution = parseObject(runtimeSessionParams.remoteExecution);
  const canResumeSessionBase =
    runtimeSessionId.length > 0 &&
    runtimeSessionCompanyId === companyId &&
    (runtimeSessionCwd.length === 0 || path.resolve(runtimeSessionCwd) === path.resolve(effectiveExecutionCwd)) &&
    adapterExecutionTargetSessionMatches(runtimeRemoteExecution, runtimeExecutionTarget);
  if (runtimeSessionId && runtimeSessionCompanyId !== companyId) {
    await onLog(
      "stdout",
      `[paperclip] Antigravity session "${runtimeSessionId}" belongs to another or unspecified company; starting a fresh session.\n`,
    );
  } else if (runtimeSessionId && !canResumeSessionBase) {
    await onLog(
      "stdout",
      `[paperclip] Antigravity session "${runtimeSessionId}" was saved for cwd "${runtimeSessionCwd}" and will not be resumed in "${effectiveExecutionCwd}".\n`,
    );
  }

  const templateData = {
    agentId: agent.id,
    companyId: agent.companyId,
    runId,
    company: { id: agent.companyId },
    agent,
    run: { id: runId, source: "on_demand" },
    context,
  };

  const buildPrompt = (resumedSession: boolean, currentEnv: Record<string, string>) => {
    const renderedBootstrapPrompt =
      !resumedSession && bootstrapPromptTemplate.trim().length > 0
        ? renderTemplate(bootstrapPromptTemplate, templateData).trim()
        : "";
    const { taskContextNote, wakePrompt } = selectPaperclipPromptSections(context, {
      resumedSession,
      includeCommunicationGuidance: false,
    });
    const shouldUseResumeDeltaPrompt = resumedSession && wakePrompt.length > 0;
    const renderedPrompt =
      shouldUseResumeDeltaPrompt || isPaperclipRecoveryWakePayload(context.paperclipWake)
        ? ""
        : renderTemplate(promptTemplate, templateData);
    const sessionHandoffNote = asString(context.paperclipSessionHandoffMarkdown, "").trim();
    const paperclipEnvNote = renderPaperclipEnvNote(currentEnv);
    const apiAccessNote = renderApiAccessNote(currentEnv);

    const basePrompt = joinPromptSections([
      instructionsPrefix,
      renderedBootstrapPrompt,
      wakePrompt,
      taskContextNote,
      sessionHandoffNote,
      paperclipEnvNote,
      apiAccessNote,
      renderedPrompt,
    ]);

    return {
      basePrompt,
      promptMetrics: {
        promptChars: basePrompt.length,
        instructionsChars: instructionsPrefix.length,
        bootstrapPromptChars: renderedBootstrapPrompt.length,
        wakePromptChars: wakePrompt.length,
        taskContextChars: taskContextNote.length,
        sessionHandoffChars: sessionHandoffNote.length,
        runtimeNoteChars: paperclipEnvNote.length + apiAccessNote.length,
        heartbeatPromptChars: renderedPrompt.length,
      },
    };
  };

  const buildArgs = (resumeSessionId: string | null, prompt: string, effectiveModel: string) => {
    const args = ["-p", prompt, "--output-format", "stream-json"];
    if (dangerouslySkipPermissions) {
      args.push("--dangerously-skip-permissions");
    }
    if (resumeSessionId) {
      args.push("--conversation", resumeSessionId);
    }
    if (
      effectiveModel &&
      effectiveModel !== DEFAULT_ANTIGRAVITY_LOCAL_MODEL &&
      effectiveModel.toLowerCase() !== "inherit" &&
      effectiveModel.toLowerCase() !== "auto"
    ) {
      args.push("--model", effectiveModel);
    }
    if (effort) {
      args.push("--effort", effort);
    }
    if (extraArgs.length > 0) {
      args.push(...extraArgs);
    }
    return args;
  };

  const runAttempt = async (candidate: AntigravityExecutionCandidate, resumeSessionId: string | null) => {
    const { accountKey, model: candidateModel } = candidate;
    const account = accountById.get(accountKey);
    if (!account) {
      throw new Error(`Antigravity account ${accountKey} is not configured for company ${companyId}`);
    }
    await assertAccountHomeIsIsolated(companyId, account, DEFAULT_POOL_DIR);
    const attemptEnv: Record<string, string> = { ...baseEnv };
    const profileHome = await prepareAntigravityAccountProfileHome(accountKey, cwd, companyId);
    if (path.resolve(profileHome) !== path.resolve(account.homeDir)) {
      throw new Error(`Antigravity profile HOME does not match company ${companyId} account ${accountKey}.`);
    }
    await assertAccountHomeIsIsolated(companyId, account, DEFAULT_POOL_DIR);
    attemptEnv.HOME = account.homeDir;
    attemptEnv.PAPERCLIP_ANTIGRAVITY_ACCOUNT = accountKey;

    if (!executionTargetIsRemote) {
      await ensureAntigravitySkillsInjected(
        onLog,
        antigravitySkillEntries.filter((entry) => !isPaperclipSkillSourceMissing(entry)),
        desiredAntigravitySkillNames,
        resolveAntigravitySkillsHome(
          { ...config, env: { ...envConfig, HOME: account.homeDir } },
          accountKey,
        ),
      );
    }

    const invocationEnv = buildHeadlessEnv(attemptEnv);
    const invocationRuntimeEnv = buildAntigravityRuntimeEnv(attemptEnv);
    const resolvedCommand = await resolveAdapterExecutionTargetCommandForLogs(
      command,
      runtimeExecutionTarget,
      cwd,
      invocationRuntimeEnv,
    );

    await hydrateFreshSessionHandoff(ctx, { resumedSession: Boolean(resumeSessionId) });
    const { basePrompt, promptMetrics } = buildPrompt(Boolean(resumeSessionId), attemptEnv);
    const prompt = joinPromptSections([
      selectInitialCommunicationGuidance(context, { resumedSession: Boolean(resumeSessionId) }),
      basePrompt,
    ]);

    const args = buildArgs(resumeSessionId, prompt, candidateModel);

    if (onMeta) {
      await onMeta({
        adapterType: "antigravity_local",
        command: resolvedCommand,
        cwd: effectiveExecutionCwd,
        commandNotes: [
          "Prompt is passed via agy -p with --output-format stream-json.",
          accountKey !== "default"
            ? `Active Antigravity pool account: ${accountKey} (${routingMode === "leadership" ? "Liderança / Gemini 4 Argon" : "Worker"}, model: ${candidateModel}).`
            : "",
          dangerouslySkipPermissions ? "Tool approval auto-granted via --dangerously-skip-permissions." : "",
          resumeSessionId ? `Resuming conversation ${resumeSessionId}.` : "Starting fresh conversation.",
          instructionsFilePath && instructionsPrefix
            ? `Loaded agent instructions from ${instructionsFilePath} (relative references from ${instructionsDir}).`
            : "",
        ].filter(Boolean),
        commandArgs: args.map((v) => (v === prompt ? `<prompt ${prompt.length} chars>` : v)),
        env: buildInvocationEnvForLogs(invocationEnv, {
          runtimeEnv: invocationRuntimeEnv,
          includeRuntimeKeys: ["HOME", "PAPERCLIP_ANTIGRAVITY_ACCOUNT"],
          resolvedCommand,
        }),
        prompt,
        promptMetrics: { ...promptMetrics, promptChars: prompt.length },
        context,
      });
    }

    const consumeAccounting = createAntigravityStreamParser();
    const progressLog = createRuntimeProgressLog(onLog, ctx.onRuntimeProgress);
    const accountingLog = createUsageCheckpointLog(
      progressLog,
      (ctx as { onUsage?: (checkpoint: unknown) => Promise<void> | void }).onUsage,
      (stdout) => {
      const parsed = consumeAccounting(stdout);
      return {
        usage: parsed.usage,
        costUsd: parsed.costUsd,
        usageBasis: "per_run",
        provider: "antigravity",
        biller: "google",
        billingType: "subscription",
        model: candidateModel,
        complete: parsed.status !== null,
      };
    });

    const proc = await runAdapterExecutionTargetProcess(runId, runtimeExecutionTarget, command, args, {
      onProcessStopped: providerStop.beginInvocation(),
      cwd,
      env: invocationRuntimeEnv,
      timeoutSec,
      graceSec,
      onSpawn,
      onRuntimeProgress: ctx.onRuntimeProgress,
      onLog: accountingLog,
      terminalResultCleanup: {
        graceMs: terminalResultCleanupGraceMs,
        hasTerminalResult: ({ stdout }) => parseAntigravityStreamJson(stdout).status !== null,
      },
    });
    await accountingLog.flush();

    return {
      proc,
      parsed: parseAntigravityStreamJson(proc.stdout),
      accountKey,
      model: candidateModel,
      family: candidate.family,
    };
  };

  const canAccountResumeConversation = async (accountKey: string, sessionId: string | null): Promise<boolean> => {
    if (!sessionId || !canResumeSessionBase) return false;

    if (runtimeSessionAccount !== accountKey) {
      await onLog(
        "stdout",
        `[paperclip] Antigravity session "${sessionId}" belonged to "${runtimeSessionAccount}"; starting fresh session on "${accountKey}" with handoff.\n`,
      );
      return false;
    }

    if (runtimeSessionCompanyId !== companyId) return false;
    const account = accountById.get(accountKey);
    if (!account) return false;
    if (accountKey === "default") return true;
    const profileHome = account.homeDir;
    const brainRoot = path.join(profileHome, ".gemini", "antigravity-cli", "brain");
    if (fsSync.existsSync(brainRoot)) {
      const convDir = path.join(brainRoot, sessionId);
      if (!fsSync.existsSync(convDir)) {
        await onLog(
          "stdout",
          `[paperclip] Conversation "${sessionId}" not found in "${accountKey}" brain; starting fresh session with handoff.\n`,
        );
        return false;
      }
    }

    return true;
  };

  try {
    const attemptedAccountIds = new Set<string>([currentCandidate.accountKey]);
    const canResumeInitial = await canAccountResumeConversation(
      currentCandidate.accountKey,
      canResumeSessionBase ? runtimeSessionId : null,
    );
    let initialResumeId = canResumeInitial ? runtimeSessionId : null;

    let attempt = await runAttempt(currentCandidate, initialResumeId);
    let didRetryFresh = false;

    if (
      initialResumeId &&
      !attempt.proc.timedOut &&
      isAntigravitySessionUnrecoverable(attempt.proc.stdout, attempt.proc.stderr)
    ) {
      await onLog(
        "stderr",
        `[paperclip] Conversation "${initialResumeId}" not found or expired; retrying with fresh session.\n`,
      );
      didRetryFresh = true;
      initialResumeId = null;
      attempt = await runAttempt(currentCandidate, null);
    }

    recordAntigravityRunUsage(
      currentCandidate.accountKey,
      attempt.parsed.usage,
      attempt.proc.exitCode === 0,
      currentCandidate.model,
    );

    const classifyAttemptFailure = (currentAttempt: typeof attempt) => {
      if (currentAttempt.proc.timedOut || !isAttemptFailure(currentAttempt)) {
        return { rateLimited: false, authRequired: false, resetTime: null as string | null };
      }
      const signals = extractAttemptFailureSignals(currentAttempt);
      const rateLimited = isAntigravityRateLimited(signals.errorOutput, signals.stderr);
      const authRequired = detectAntigravityAuthRequired(signals.errorOutput, signals.stderr);
      const resetTime = rateLimited
        ? extractAntigravityResetTime(signals.errorOutput, signals.stderr)
        : null;
      return { rateLimited, authRequired, resetTime };
    };

    let failure = classifyAttemptFailure(attempt);
    while (failure.rateLimited || failure.authRequired) {
      if (failure.rateLimited) {
        const parsedResetMs = failure.resetTime ? Date.parse(failure.resetTime) : NaN;
        const cooldownUntilMs =
          Number.isFinite(parsedResetMs) && parsedResetMs > Date.now()
            ? parsedResetMs
            : Date.now() + resolveDefaultRateLimitCooldownMs();

        await markAccountCooldown(
          companyId,
          currentCandidate.accountKey,
          new Date(cooldownUntilMs).toISOString(),
        );
      } else {
        await markAccountAuthRequired(companyId, currentCandidate.accountKey);
      }

      if (!autoRotateOnRateLimit || attemptedAccountIds.size >= poolSelection.state.accounts.length) {
        break;
      }

      const nextSelection = await selectAccountForRun(companyId, executionModel, command, DEFAULT_POOL_DIR);
      if (!nextSelection.ok || !nextSelection.selectedAccount) break;
      const nextAccount = nextSelection.selectedAccount;
      if (attemptedAccountIds.has(nextAccount.id)) break;
      const nextCandidate = candidateForAccount(nextAccount);
      await onLog(
        "stderr",
        `[paperclip] "${currentCandidate.accountKey}" (${currentCandidate.model}) atingiu limite/erro; rotacionando automaticamente para "${nextCandidate.accountKey}" (${nextCandidate.model}) e repetindo execução...\n`,
      );

      currentCandidate = nextCandidate;
      attemptedAccountIds.add(currentCandidate.accountKey);
      didRetryFresh = true;
      initialResumeId = null;
      attempt = await runAttempt(currentCandidate, null);
      recordAntigravityRunUsage(
        currentCandidate.accountKey,
        attempt.parsed.usage,
        attempt.proc.exitCode === 0,
        currentCandidate.model,
      );
      failure = classifyAttemptFailure(attempt);
    }

    const rateLimited = failure.rateLimited;
    const authRequired = failure.authRequired;
    const resetTime = failure.resetTime;
    const errorMeta = resetTime ? { resetTime } : undefined;
    const resolvedSessionId = attempt.parsed.sessionId ?? (didRetryFresh ? null : initialResumeId);
    const resolvedSessionParams = resolvedSessionId
      ? ({
          sessionId: resolvedSessionId,
          cwd: effectiveExecutionCwd,
          accountProfile: currentCandidate.accountKey,
          companyId,
          ...(workspaceId ? { workspaceId } : {}),
          ...(workspaceRepoUrl ? { repoUrl: workspaceRepoUrl } : {}),
          ...(workspaceRepoRef ? { repoRef: workspaceRepoRef } : {}),
          ...(executionTargetIsRemote
            ? {
                remoteExecution: adapterExecutionTargetSessionIdentity(runtimeExecutionTarget),
              }
            : {}),
        } as Record<string, unknown>)
      : null;

    if (attempt.proc.timedOut) {
      return {
        exitCode: attempt.proc.exitCode,
        signal: attempt.proc.signal,
        timedOut: true,
        usageBasis: "per_run",
        usage: attempt.parsed.usage,
        provider: "antigravity",
        biller: "google",
        model: attempt.model,
        billingType: "subscription",
        errorMessage: `Timed out after ${timeoutSec}s`,
        errorCode: rateLimited ? "rate_limited" : authRequired ? "authentication_required" : "timeout",
        errorMeta,
        sessionId: resolvedSessionId,
        sessionParams: resolvedSessionParams,
        sessionDisplayId: resolvedSessionId,
        clearSession: Boolean(didRetryFresh && !resolvedSessionId),
      };
    }

    const success = attempt.proc.exitCode === 0 && attempt.parsed.status !== "ERROR";
    const errorMessage = success ? undefined : describeAntigravityFailure(attempt.proc);
    const resultJson: Record<string, unknown> = {
      ...(attempt.parsed.resultEvent ?? {
        stdout: attempt.proc.stdout,
        stderr: attempt.proc.stderr,
      }),
    };

    return {
      exitCode: attempt.proc.exitCode,
      signal: attempt.proc.signal,
      timedOut: false,
      usageBasis: "per_run",
      summary: attempt.parsed.summary,
      usage: attempt.parsed.usage,
      provider: "antigravity",
      biller: "google",
      model: attempt.model,
      billingType: "subscription",
      costUsd: attempt.parsed.costUsd ?? undefined,
      errorMessage: errorMessage ?? undefined,
      errorCode: rateLimited ? "rate_limited" : authRequired ? "authentication_required" : undefined,
      errorMeta,
      sessionId: resolvedSessionId,
      sessionParams: resolvedSessionParams,
      sessionDisplayId: resolvedSessionId,
      resultJson,
      clearSession: Boolean(didRetryFresh && !resolvedSessionId),
    };
  } finally {
    await providerStop.collectBeforeRestore();
  }
}
