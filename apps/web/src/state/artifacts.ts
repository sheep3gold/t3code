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
import { msg } from "gt-react";

import { connectionAtomRuntime } from "../connection/runtime";
import { mSource as m } from "gt-react";
import { appAtomRegistry } from "../rpc/atomRegistry";

export const artifactEnvironment = createEnvironmentArtifactAtoms(connectionAtomRuntime);

function formatArtifactError(cause: Cause.Cause<unknown>): string {
  const error = Cause.squash(cause);
  return error instanceof Error && error.message.trim().length > 0
    ? error.message
    : m(msg("Artifacts could not be loaded."));
}

export function useArtifacts(environmentId: EnvironmentId, projectId: ProjectId) {
  const atom = artifactEnvironment.list({ environmentId, input: { projectId } });
  const result = useAtomValue(atom);
  const value = Option.getOrNull(AsyncResult.value(result));
  const refresh = () => appAtomRegistry.refresh(atom);
  return {
    artifacts: value?.artifacts ?? ([] as ReadonlyArray<EnvironmentArtifactSummary>),
    error: result._tag === "Failure" ? formatArtifactError(result.cause) : null,
    isInitial: AsyncResult.isInitial(result),
    refresh,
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
  const detail = Option.getOrNull(AsyncResult.value(detailResult));
  const versions = Option.getOrNull(AsyncResult.value(versionsResult));
  const refresh = () => {
    appAtomRegistry.refresh(detailAtom);
    appAtomRegistry.refresh(versionsAtom);
  };
  const failure = detailResult._tag === "Failure" ? detailResult : versionsResult;
  return {
    detail: detail as EnvironmentArtifactDetail | null,
    versions: (versions?.versions ?? []) as ReadonlyArray<EnvironmentArtifactVersion>,
    error: failure._tag === "Failure" ? formatArtifactError(failure.cause) : null,
    isInitial: AsyncResult.isInitial(detailResult) || AsyncResult.isInitial(versionsResult),
    refresh,
  };
}
