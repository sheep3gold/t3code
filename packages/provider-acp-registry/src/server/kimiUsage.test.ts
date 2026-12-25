import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { isKimiCliCommand, kimiUsageFormat, kimiUsageReader, parseKimiLine } from "./kimiUsage.ts";

describe("Kimi CLI transcript usage", () => {
  const status = {
    timestamp: 1792650000.125,
    message: {
      type: "StatusUpdate",
      payload: {
        message_id: "response-1",
        token_usage: {
          input_other: 518,
          input_cache_read: 54016,
          input_cache_creation: 4,
          output: 157,
        },
      },
    },
  };

  it("attributes per-response token buckets from wire status updates", () => {
    const record = parseKimiLine(JSON.stringify(status));
    expect(record).toMatchObject({
      provider: "kimi",
      model: "kimi-code",
      timestampMs: 1792650000125,
      dedupeKey: "kimi:response-1",
      totals: {
        uncachedInputTokens: 518,
        cachedInputTokens: 54016,
        cacheCreationTokens: 4,
        outputTokens: 157,
        reasoningTokens: 0,
      },
    });
    expect(kimiUsageFormat.parseProjected?.(status)).toEqual([record]);
  });

  it("ignores unrelated events, malformed JSON, and empty usage", () => {
    expect(parseKimiLine("not json")).toBeNull();
    expect(
      parseKimiLine(JSON.stringify({ ...status, message: { type: "Text", payload: {} } })),
    ).toBeNull();
    expect(
      parseKimiLine(
        JSON.stringify({
          ...status,
          message: { type: "StatusUpdate", payload: { token_usage: { output: 0 } } },
        }),
      ),
    ).toBeNull();
  });

  it("selects only native Kimi CLI commands", () => {
    expect(isKimiCliCommand("/home/ubuntu/.local/bin/kimi")).toBe(true);
    expect(isKimiCliCommand("C:\\tools\\kimi-cli.exe")).toBe(true);
    expect(isKimiCliCommand("/home/ubuntu/.local/bin/kimi-code")).toBe(true);
    expect(isKimiCliCommand("/usr/bin/other-acp")).toBe(false);
  });

  it("parses new kimi-code usage.record entries and normalizes model names", () => {
    const entry = {
      type: "usage.record",
      agentId: "main",
      model: "kimi-code/k3.2-flash",
      usage: {
        inputOther: 6158,
        output: 23,
        inputCacheRead: 12288,
        inputCacheCreation: 5,
      },
      usageScope: "turn",
      time: 1797949112052.4,
    };
    const record = parseKimiLine(JSON.stringify(entry));
    expect(record).toMatchObject({
      provider: "kimi",
      model: "k3.2-flash",
      timestampMs: 1797949112052,
      dedupeKey: null,
      totals: {
        uncachedInputTokens: 6158,
        cachedInputTokens: 12288,
        cacheCreationTokens: 5,
        outputTokens: 23,
        reasoningTokens: 0,
      },
    });
    expect(kimiUsageFormat.parseProjected?.(entry)).toEqual([record]);
    expect(parseKimiLine(JSON.stringify({ ...entry, model: "kimi-code/k3,thinking" }))?.model).toBe(
      "k3",
    );
    expect(parseKimiLine(JSON.stringify({ ...entry, model: undefined }))?.model).toBe("kimi-code");
  });

  it("ignores step.end events and zero-token usage.record entries", () => {
    expect(
      parseKimiLine(
        JSON.stringify({
          type: "context.append_loop_event",
          event: {
            type: "step.end",
            usage: { inputOther: 6158, output: 23, inputCacheRead: 12288, inputCacheCreation: 0 },
          },
          time: 1797949112060,
        }),
      ),
    ).toBeNull();
    expect(
      parseKimiLine(
        JSON.stringify({
          type: "usage.record",
          model: "kimi-code/k3.2-flash",
          usage: { inputOther: 0, output: 0, inputCacheRead: 0, inputCacheCreation: 0 },
          time: 1797949112052,
        }),
      ),
    ).toBeNull();
  });

  it.effect("scans both legacy .kimi and migrated .kimi-code session directories", () =>
    Effect.gen(function* () {
      if (kimiUsageReader.kind !== "transcripts") {
        throw new Error("expected transcripts usage reader");
      }
      const directories = yield* kimiUsageReader.directories(
        {
          instanceId: "kimi_cli" as never,
          configured: true,
          environment: {},
          config: { source: "local", commandPath: "/home/ubuntu/.local/bin/kimi" } as never,
        },
        { awaitRefresh: false },
      );
      expect(directories).toEqual([
        { dir: "/home/tester/.kimi/sessions", fileName: "wire.jsonl" },
        { dir: "/home/tester/.kimi-code/sessions", fileName: "wire.jsonl" },
      ]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(Path.layer, Layer.succeed(HostProcess.HomeDirectory, "/home/tester")),
      ),
    ),
  );
});
