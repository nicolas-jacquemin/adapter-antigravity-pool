/**
 * @fileoverview Unit test suite for real-time visual stdout streaming parser.
 * Asserts the robust mapping of raw stdout line blocks and stream-json events to UI TranscriptEntries.
 *
 * @copyright Antigravity Adapter Contributors
 * @license MIT
 */

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { parseAntigravityStdoutLine } from "../../src/ui/parse-stdout.js";
// @ts-expect-error -- standalone JS entrypoint shipped for Paperclip UI
import { parseStdoutLine as parseUiParserLine } from "../../ui-parser.js";

const require = createRequire(import.meta.url);
const { parseStdoutLine: parseUiParserCjsLine } = require("../../ui-parser.cjs");

const ts = "2026-10-20T12:00:00.000Z";

describe("parseAntigravityStdoutLine", () => {
  it("parses init event with conversation_id", () => {
    const entries = parseAntigravityStdoutLine(
      JSON.stringify({
        event: "init",
        conversation_id: "conv-abc",
        init: { cwd: "/workspace", tools: ["view_file", "run_command"], permission_mode: "always-proceed" },
      }),
      ts,
    );
    expect(entries).toEqual([
      {
        kind: "init",
        ts,
        model: "antigravity",
        sessionId: "conv-abc",
      },
    ]);
  });

  it("ignores empty user_input step_update and parses non-empty user_input", () => {
    expect(
      parseAntigravityStdoutLine(
        JSON.stringify({
          event: "step_update",
          step_update: { step_index: 0, state: "DONE", step_type: "user_input" },
        }),
        ts,
      ),
    ).toEqual([]);

    expect(
      parseAntigravityStdoutLine(
        JSON.stringify({
          event: "step_update",
          step_update: { step_index: 0, state: "DONE", step_type: "user_input", text: "Hello agent" },
        }),
        ts,
      ),
    ).toEqual([{ kind: "user", ts, text: "Hello agent" }]);
  });

  it("emits delta assistant and thinking entries with delta: true", () => {
    const thinkingEntries = parseAntigravityStdoutLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 1,
          state: "ACTIVE",
          step_type: "agent_response",
          thinking_delta: "Thinking deeply...",
        },
      }),
      ts,
    );
    expect(thinkingEntries).toEqual([
      { kind: "thinking", ts, text: "Thinking deeply...", delta: true },
    ]);

    const token = parseAntigravityStdoutLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 1,
          state: "ACTIVE",
          step_type: "agent_response",
          text_delta: "Hello world",
        },
      }),
      ts,
    );
    expect(token).toEqual([{ kind: "assistant", ts, text: "Hello world", delta: true }]);
  });

  it("parses tool calls and tool results with matching toolUseId", () => {
    const activeEntries = parseAntigravityStdoutLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          conversation_id: "conv-1",
          step_index: 2,
          state: "ACTIVE",
          step_type: "tool",
          tool_name: "view_file",
          tool_info: {
            name: "view_file",
            parameters: { AbsolutePath: "/workspace/package.json" },
          },
        },
      }),
      ts,
    );
    expect(activeEntries).toEqual([
      {
        kind: "tool_call",
        ts,
        name: "view_file",
        toolUseId: "step_2",
        input: { AbsolutePath: "/workspace/package.json" },
      },
    ]);

    const doneEntries = parseAntigravityStdoutLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          conversation_id: "conv-1",
          step_index: 2,
          state: "DONE",
          step_type: "tool",
          tool_name: "view_file",
          tool_info: {
            name: "view_file",
            parameters: { AbsolutePath: "/workspace/package.json" },
            output: "100 lines",
          },
        },
      }),
      ts,
    );
    expect(doneEntries).toEqual([
      {
        kind: "tool_result",
        ts,
        toolUseId: "step_2",
        toolName: "view_file",
        content: "100 lines",
        isError: false,
      },
    ]);
  });

  it("translates native subagent_info into invoke_subagent tool call", () => {
    const entries = parseAntigravityStdoutLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 4,
          state: "ACTIVE",
          subagent_info: {
            subagent_type: "researcher",
            role: "Codebase Explorer",
            prompt: "Investigate database schema",
          },
        },
      }),
      ts,
    );

    expect(entries).toEqual([
      {
        kind: "tool_call",
        ts,
        name: "invoke_subagent",
        toolUseId: "step_4",
        input: {
          subagent_type: "researcher",
          role: "Codebase Explorer",
          prompt: "Investigate database schema",
        },
      },
    ]);
  });

  it("parses terminal result event with metrics and cost", () => {
    const entries = parseAntigravityStdoutLine(
      JSON.stringify({
        event: "result",
        result: {
          status: "SUCCESS",
          response: "Finished successfully.",
          cost_usd: 0.005,
          usage: {
            input_tokens: 1500,
            output_tokens: 350,
            cache_read_tokens: 400,
          },
        },
      }),
      ts,
    );

    expect(entries).toEqual([
      {
        kind: "result",
        ts,
        text: "Finished successfully.",
        inputTokens: 1500,
        outputTokens: 350,
        cachedTokens: 400,
        costUsd: 0.005,
        subtype: "success",
        isError: false,
        errors: [],
      },
    ]);
  });

  it("renders non-JSON plain text lines as stdout entries", () => {
    const entries = parseAntigravityStdoutLine("raw log line", ts);
    expect(entries).toEqual([{ kind: "stdout", ts, text: "raw log line" }]);
  });

  it("renders error prefixed lines as stderr entries", () => {
    const entries = parseAntigravityStdoutLine("error: database connection failed", ts);
    expect(entries).toEqual([{ kind: "stderr", ts, text: "error: database connection failed" }]);
  });

  it("returns empty array for empty or whitespace-only lines", () => {
    expect(parseAntigravityStdoutLine("   ", ts)).toEqual([]);
    expect(parseAntigravityStdoutLine("", ts)).toEqual([]);
  });

  it("renders pool and paperclip prefix lines as system entries", () => {
    expect(parseAntigravityStdoutLine("[antigravity-pool] Failover to account-2", ts)).toEqual([
      { kind: "system", ts, text: "[antigravity-pool] Failover to account-2" },
    ]);
    expect(parseAntigravityStdoutLine("[paperclip] Linked Antigravity skill: paperclip", ts)).toEqual([
      { kind: "system", ts, text: "[paperclip] Linked Antigravity skill: paperclip" },
    ]);
  });

  it("keeps standalone ui-parser.js in parity with parseAntigravityStdoutLine", () => {
    const samples = [
      JSON.stringify({ event: "init", conversation_id: "conv-1", init: { model: "gemini-4-hydrogen-medium" } }),
      JSON.stringify({
        event: "step_update",
        step_update: { step_index: 1, state: "ACTIVE", step_type: "thinking", thinking_delta: "Checking..." },
      }),
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 2,
          state: "ACTIVE",
          step_type: "tool",
          tool_name: "paperclip_get_identity",
          tool_info: { name: "paperclip_get_identity", parameters: {} },
        },
      }),
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 2,
          state: "DONE",
          step_type: "tool",
          tool_name: "paperclip_get_identity",
          tool_info: { name: "paperclip_get_identity", output: "{\"id\":\"agent-1\"}" },
        },
      }),
      JSON.stringify({
        event: "result",
        result: { status: "SUCCESS", response: "Done", usage: { input_tokens: 10, output_tokens: 5 } },
      }),
      "[antigravity-pool] Selected account-1",
      "error: something went wrong",
      "plain stdout",
      "   ",
    ];

    for (const sample of samples) {
      expect(parseUiParserLine(sample, ts)).toEqual(parseAntigravityStdoutLine(sample, ts));
      expect(parseUiParserCjsLine(sample, ts)).toEqual(parseAntigravityStdoutLine(sample, ts));
    }

    // Verify Paperclip's sandboxed Web Worker evaluation (new Function with CJS exports)
    const source = fs.readFileSync(path.resolve(process.cwd(), "ui-parser.cjs"), "utf8");
    const exportsObj: Record<string, unknown> = {};
    const moduleObj = { exports: exportsObj };
    const factory = new Function(
      "exports",
      "module",
      "self",
      "globalThis",
      `"use strict";\n{\n${source}\n}`,
    );
    factory(exportsObj, moduleObj, undefined, undefined);
    const workerParser = (moduleObj.exports as { parseStdoutLine: (l: string, t: string) => unknown[] })
      .parseStdoutLine;
    expect(typeof workerParser).toBe("function");
    for (const sample of samples) {
      expect(workerParser(sample, ts)).toEqual(parseAntigravityStdoutLine(sample, ts));
    }
  });

  it("maps update_steps tool calls to Paperclip provider_activity plan checklists", () => {
    const line = JSON.stringify({
      event: "step_update",
      step_update: {
        conversation_id: "conv-plan-1",
        step_index: 5,
        state: "ACTIVE",
        step_type: "tool",
        tool_name: "update_steps",
        tool_info: {
          name: "update_steps",
          parameters: {
            steps: [
              { title: "Inspect kustomization", status: "done" },
              { title: "Add npmrc", status: "in_progress" },
              { title: "Verify in pod", status: "pending" },
            ],
          },
        },
      },
    });

    const expected = [
      {
        kind: "provider_activity",
        ts,
        family: "plan",
        eventType: "plan.updated",
        status: "running",
        title: "Plan",
        summary: "1/3 steps completed",
        payload: {
          planId: "antigravity-steps:conv-plan-1",
          steps: [
            { stepId: "step-0", body: "Inspect kustomization", status: "completed" },
            { stepId: "step-1", body: "Add npmrc", status: "in_progress" },
            { stepId: "step-2", body: "Verify in pod", status: "pending" },
          ],
        },
      },
    ];

    expect(parseAntigravityStdoutLine(line, ts)).toEqual(expected);
    expect(parseUiParserLine(line, ts)).toEqual(expected);
    expect(parseUiParserCjsLine(line, ts)).toEqual(expected);
  });
});
