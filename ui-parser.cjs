/**
 * Paperclip UI stdout parser for antigravity_local (/api/adapters/antigravity_local/ui-parser.js).
 * Self-contained CommonJS module compatible with Paperclip's sandboxed Web Worker evaluator.
 */

function safeJsonParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function asRecord(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value;
}

function asString(value, fallback = "") {
  return typeof value === "string" ? value : fallback;
}

function asNumber(value, fallback = 0) {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function stringifyUnknown(value) {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function mapUpdateStepsToPlanActivity(rawInput, conversationId, ts) {
  const inputRec = asRecord(rawInput);
  const rawSteps = Array.isArray(inputRec && inputRec.steps) ? inputRec.steps : null;
  if (!rawSteps || rawSteps.length === 0) return [];

  const steps = [];
  let completedCount = 0;
  let hasFailed = false;

  for (let idx = 0; idx < rawSteps.length; idx++) {
    const rec = asRecord(rawSteps[idx]);
    if (!rec) continue;
    const title = asString(rec.title, asString(rec.body, asString(rec.label, ""))).trim();
    if (!title) continue;
    const rawStatus = asString(rec.status, "pending").trim().toLowerCase();
    let status = "pending";
    if (rawStatus === "done" || rawStatus === "completed" || rawStatus === "skipped") {
      status = "completed";
      completedCount += 1;
    } else if (rawStatus === "in_progress" || rawStatus === "running" || rawStatus === "active") {
      status = "in_progress";
    } else if (rawStatus === "failed" || rawStatus === "error") {
      status = "failed";
      hasFailed = true;
    }
    steps.push({ stepId: `step-${idx}`, body: title, status });
  }

  if (steps.length === 0) return [];

  const allCompleted = completedCount === steps.length;
  const activityStatus = hasFailed ? "failed" : allCompleted ? "completed" : "running";
  const planId = conversationId ? `antigravity-steps:${conversationId}` : "antigravity-steps";

  return [
    {
      kind: "provider_activity",
      ts,
      family: "plan",
      eventType: "plan.updated",
      status: activityStatus,
      title: "Plan",
      summary: `${completedCount}/${steps.length} steps completed`,
      payload: {
        planId,
        steps,
      },
    },
  ];
}

/**
 * Parses a single line of Antigravity CLI stdout into Paperclip UI TranscriptEntry items.
 *
 * @param {string} line
 * @param {string} [ts]
 * @returns {Array<Record<string, unknown>>}
 */
function parseStdoutLine(line, ts = new Date().toISOString()) {
  if (typeof line !== "string") return [];
  const trimmedLine = line.trim();
  if (!trimmedLine) return [];

  const parsed = asRecord(safeJsonParse(trimmedLine));
  if (!parsed) {
    if (trimmedLine.startsWith("[antigravity-pool]") || trimmedLine.startsWith("[paperclip]")) {
      return [{ kind: "system", ts, text: trimmedLine }];
    }
    const lowerText = trimmedLine.toLowerCase();
    if (lowerText.startsWith("error:") || lowerText.startsWith("fatal:")) {
      return [{ kind: "stderr", ts, text: trimmedLine }];
    }
    return [{ kind: "stdout", ts, text: line }];
  }

  const eventType = asString(parsed.event).trim();

  if (eventType === "init") {
    const sessionId = asString(parsed.conversation_id);
    const initObj = asRecord(parsed.init);
    const model = asString(initObj && initObj.model, asString(parsed.model, "antigravity"));
    return [{ kind: "init", ts, model, sessionId }];
  }

  if (eventType === "step_update") {
    const step = asRecord(parsed.step_update);
    if (!step) return [];

    const stepType = asString(step.step_type).trim();
    const state = asString(step.state).trim().toUpperCase();
    const stepIndex =
      typeof step.step_index === "number" && Number.isFinite(step.step_index)
        ? step.step_index
        : null;
    const toolInfo = asRecord(step.tool_info);
    const subagentInfo = asRecord(step.subagent_info);

    if (stepType === "user_input") {
      const text = asString(step.text).trim();
      return text ? [{ kind: "user", ts, text }] : [];
    }

    if (stepType === "thinking") {
      const rawDelta =
        typeof step.thinking_delta === "string"
          ? step.thinking_delta
          : typeof step.text_delta === "string"
            ? step.text_delta
            : "";
      if (rawDelta.length > 0) {
        const cleaned = state === "DONE" ? rawDelta.replace(/\n$/, "") : rawDelta;
        return cleaned.length > 0
          ? [{ kind: "thinking", ts, text: cleaned, delta: true }]
          : [];
      }
      const staticText = asString(step.thinking, asString(step.text)).trim();
      return staticText ? [{ kind: "thinking", ts, text: staticText }] : [];
    }

    if (stepType === "agent_response") {
      const entries = [];

      const thinkingDelta = asString(step.thinking_delta);
      if (thinkingDelta.length > 0) {
        const cleanedThinking = state === "DONE" ? thinkingDelta.replace(/\n$/, "") : thinkingDelta;
        if (cleanedThinking.length > 0) {
          entries.push({ kind: "thinking", ts, text: cleanedThinking, delta: true });
        }
      } else {
        const staticThinking = asString(step.thinking).trim();
        if (staticThinking) {
          entries.push({ kind: "thinking", ts, text: staticThinking });
        }
      }

      const textDelta = asString(step.text_delta);
      if (textDelta.length > 0) {
        const cleanedText = state === "DONE" ? textDelta.replace(/\n$/, "") : textDelta;
        if (cleanedText.length > 0) {
          entries.push({ kind: "assistant", ts, text: cleanedText, delta: true });
        }
      } else {
        const staticText = asString(step.text).trim();
        if (staticText) {
          entries.push({ kind: "assistant", ts, text: staticText });
        }
      }

      const errorMessage = asString(step.error_message).trim();
      if ((state === "ERROR" || state === "FAILED") && errorMessage) {
        entries.push({ kind: "stderr", ts, text: errorMessage });
      }

      return entries;
    }

    if (
      stepType === "tool" ||
      stepType === "tool_call" ||
      stepType === "tool_result" ||
      toolInfo !== null ||
      subagentInfo !== null
    ) {
      const toolName =
        asString(step.tool_name) ||
        asString(toolInfo && toolInfo.name) ||
        asString(step.tool) ||
        asString(step.name) ||
        (subagentInfo ? "invoke_subagent" : "tool");
      const toolUseId =
        asString(step.call_id) ||
        asString(step.tool_use_id) ||
        asString(step.toolUseId) ||
        asString(step.id) ||
        (stepIndex !== null ? `step_${stepIndex}` : `tool_${toolName}`);
      const rawInput =
        (toolInfo && toolInfo.parameters !== undefined ? toolInfo.parameters : undefined) ??
        step.input ??
        step.arguments ??
        step.parameters ??
        (subagentInfo ?? {});

      if (toolName === "update_steps") {
        const convId = asString(step.conversation_id, asString(parsed.conversation_id, "")).trim();
        return mapUpdateStepsToPlanActivity(rawInput, convId, ts);
      }

      const isStart =
        stepType === "tool_call" ||
        (stepType !== "tool_result" &&
          (state === "ACTIVE" ||
            state === "RUNNING" ||
            state === "PENDING" ||
            (!state &&
              (!toolInfo || toolInfo.output === undefined) &&
              step.output === undefined &&
              step.result === undefined)));

      if (isStart) {
        return [
          {
            kind: "tool_call",
            ts,
            name: toolName,
            toolUseId,
            input: rawInput,
          },
        ];
      }

      const rawOutput =
        (toolInfo && toolInfo.output !== undefined ? toolInfo.output : undefined) ??
        (toolInfo && toolInfo.result !== undefined ? toolInfo.result : undefined) ??
        (toolInfo && toolInfo.error !== undefined ? toolInfo.error : undefined) ??
        step.output ??
        step.result ??
        step.error_message ??
        step.error;
      const isError =
        step.is_error === true ||
        state === "ERROR" ||
        state === "FAILED" ||
        Boolean(toolInfo && toolInfo.error) ||
        Boolean(step.error_message);
      const content =
        rawOutput !== undefined && rawOutput !== null
          ? stringifyUnknown(rawOutput)
          : subagentInfo
            ? stringifyUnknown(subagentInfo)
            : isError
              ? `${toolName} failed`
              : `${toolName} completed`;

      return [
        {
          kind: "tool_result",
          ts,
          toolUseId,
          toolName,
          content,
          isError,
        },
      ];
    }

    if (stepType === "system_message") {
      const text = asString(step.text, asString(step.message, "")).trim();
      return text ? [{ kind: "system", ts, text }] : [];
    }

    const errorMessage = asString(step.error_message).trim();
    if ((state === "ERROR" || state === "FAILED") && errorMessage) {
      return [{ kind: "stderr", ts, text: errorMessage }];
    }

    return [];
  }

  if (eventType === "result") {
    const res = asRecord(parsed.result) || {};
    const usage = asRecord(res.usage) || {};
    const status = asString(res.status).toUpperCase();
    const isError = status === "ERROR" || status === "FAILED";
    const text = asString(res.response, asString(res.error, asString(res.message, ""))).trim();
    const errorText = asString(res.error, asString(res.message, "")).trim();

    return [
      {
        kind: "result",
        ts,
        text,
        inputTokens: asNumber(usage.input_tokens),
        outputTokens: asNumber(usage.output_tokens),
        cachedTokens: asNumber(usage.cache_read_tokens),
        costUsd: asNumber(res.cost_usd, asNumber(res.total_cost_usd, 0)),
        subtype: status ? status.toLowerCase() : "result",
        isError,
        errors: isError ? [errorText || text || "Antigravity execution failed"] : [],
      },
    ];
  }

  if (eventType === "error") {
    const errObj = asRecord(parsed.error);
    const text = asString(errObj && errObj.message, asString(parsed.message, "Error"));
    return [{ kind: "stderr", ts, text }];
  }

  return [{ kind: "stdout", ts, text: line }];
}

exports.parseStdoutLine = parseStdoutLine;
exports.parseAntigravityStdoutLine = parseStdoutLine;
module.exports = {
  parseStdoutLine,
  parseAntigravityStdoutLine: parseStdoutLine,
};
