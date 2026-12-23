import { useAtomValue } from "@effect/atom-react";
import { createEnvironmentScheduleAtoms } from "@t3tools/client-runtime/state/schedules";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentThreadSchedule } from "@t3tools/contracts/environmentHttp";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-react";

import { connectionAtomRuntime } from "../connection/runtime";
import { mSource as m } from "gt-react";
import { appAtomRegistry } from "../rpc/atomRegistry";

export const scheduleEnvironment = createEnvironmentScheduleAtoms(connectionAtomRuntime);

function formatScheduleError(cause: Cause.Cause<unknown>): string {
  const error = Cause.squash(cause);
  return error instanceof Error && error.message.trim().length > 0
    ? error.message
    : m(msg("Schedules could not be loaded."));
}

export function useSchedules(environmentId: EnvironmentId, projectId: ProjectId) {
  const atom = scheduleEnvironment.list({ environmentId, input: { projectId } });
  const result = useAtomValue(atom);
  const value = Option.getOrNull(AsyncResult.value(result));
  const refresh = () => appAtomRegistry.refresh(atom);

  return {
    schedules: (value?.schedules ?? []) as ReadonlyArray<EnvironmentThreadSchedule>,
    error: result._tag === "Failure" ? formatScheduleError(result.cause) : null,
    isInitial: AsyncResult.isInitial(result),
    refresh,
  };
}
