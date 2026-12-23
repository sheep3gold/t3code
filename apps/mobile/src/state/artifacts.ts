import { useAtomValue } from "@effect/atom-react";
import { createEnvironmentArtifactAtoms } from "@t3tools/client-runtime/state/artifacts";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  EnvironmentArtifactDetail,
  EnvironmentArtifactSummary,
  EnvironmentArtifactVersion,
} from "@t3tools/contracts/environmentHttp";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, useMessages } from "gt-react-native";
import { useCallback } from "react";

import { connectionAtomRuntime } from "../connection/runtime";
import { mSource as m } from "gt-react-native";
import type { MessageResolver } from "../i18n/messages";
import { appAtomRegistry } from "./atom-registry";

const artifactEnvironment = createEnvironmentArtifactAtoms(connectionAtomRuntime);

function formatError(cause: Cause.Cause<unknown>, resolve: MessageResolver = m): string {
  const error = Cause.squash(cause);
  return error instanceof Error && error.message.trim().length > 0
    ? error.message
    : resolve(msg("Artifacts could not be loaded."));
}

export function useArtifacts(environmentId: EnvironmentId, projectId: ProjectId) {
  const atom = artifactEnvironment.list({ environmentId, input: { projectId } });
  const result = useAtomValue(atom);
  const resolve = useMessages();
  const value = Option.getOrNull(AsyncResult.value(result)) as {
    readonly artifacts: ReadonlyArray<EnvironmentArtifactSummary>;
  } | null;
  return {
    artifacts: value?.artifacts ?? [],
    error: result._tag === "Failure" ? formatError(result.cause, resolve) : null,
    isInitial: AsyncResult.isInitial(result),
    refresh: useCallback(() => appAtomRegistry.refresh(atom), [atom]),
  };
}

export function useArtifact(
  environmentId: EnvironmentId,
  projectId: ProjectId,
  slug: string,
  version?: number,
) {
  const detailAtom = artifactEnvironment.detail({
    environmentId,
    input: { projectId, slug, ...(version === undefined ? {} : { version }) },
  });
  const versionsAtom = artifactEnvironment.versions({
    environmentId,
    input: { projectId, slug },
  });
  const detailResult = useAtomValue(detailAtom);
  const versionsResult = useAtomValue(versionsAtom);
  const resolve = useMessages();
  const detail = Option.getOrNull(
    AsyncResult.value(detailResult),
  ) as EnvironmentArtifactDetail | null;
  const versions = Option.getOrNull(AsyncResult.value(versionsResult)) as {
    readonly versions: ReadonlyArray<EnvironmentArtifactVersion>;
  } | null;
  return {
    detail,
    versions: versions?.versions ?? [],
    error:
      detailResult._tag === "Failure"
        ? formatError(detailResult.cause, resolve)
        : versionsResult._tag === "Failure"
          ? formatError(versionsResult.cause, resolve)
          : null,
    isInitial: AsyncResult.isInitial(detailResult) || AsyncResult.isInitial(versionsResult),
  };
}
