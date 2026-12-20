// Fork services enter upstream only through these layers, keeping merges to one-line hooks in
// persistence/Sqlite.ts, server.ts, mcp/McpHttpServer.ts and ProviderTurnStartService.ts.
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProcessRunner from "../processRunner.ts";
import * as ArtifactRepository from "./artifacts/Artifacts.ts";
import * as ThreadScheduleRepository from "./schedules/ThreadSchedules.ts";
import * as ThreadWorkflowRepository from "./workflows/ThreadWorkflows.ts";
import * as ThreadLedgerRepository from "./ledger/ThreadLedger.ts";
import * as AgentMemories from "./memory/AgentMemories.ts";
import { startMemorySync } from "./memory/MemorySync.ts";
import { startFailedRunAutoRetry } from "./retry/FailedRunAutoRetry.ts";
import { startThreadRetention } from "./retention/ThreadRetention.ts";
import * as ThreadScheduleRunner from "./schedules/ThreadScheduleToolkit.ts";
import * as ThreadWorkflowRunner from "./workflows/ThreadWorkflowToolkit.ts";
import * as ForkTurnContext from "./turnContext/ForkTurnContext.ts";

/** Needs only SqlClient; merged next to upstream persistence. */
export const layerForkRepositories = Layer.mergeAll(
  AgentMemories.layer,
  ThreadLedgerRepository.layer,
  ArtifactRepository.layer,
  ThreadScheduleRepository.layer,
  ThreadWorkflowRepository.layer,
);

/** Provided to the V2 runtime so turn start can read it. */
export const layerForkRuntime = ForkTurnContext.layer;

/** Long-running fork workers, parked until server activation. */
export const layerForkBackground = Layer.effectDiscard(
  Effect.gen(function* () {
    yield* startMemorySync;
    yield* startFailedRunAutoRetry;
    yield* startThreadRetention;
    yield* ThreadScheduleRunner.startThreadScheduleRunner;
    yield* ThreadWorkflowRunner.startThreadWorkflowRunner;
  }),
).pipe(Layer.provide(ProcessRunner.layer));
