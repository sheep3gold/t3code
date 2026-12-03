import { createFileRoute } from "@tanstack/react-router";
import { useGT } from "gt-react";

import { SkillsSettingsPanel } from "../components/settings/SkillsSettingsPanel";
import { useSettingsScope } from "../components/settings/SettingsScopeContext";

/**
 * Skills live in the environment's server settings and are discovered by that
 * environment's providers, so the page shows one environment at a time: the
 * chosen one, or the representative of the selection.
 */
function SettingsSkillsRoute() {
  const { environment, scope } = useSettingsScope();
  const gt = useGT();
  if (!environment) {
    return (
      <p className="p-8 text-sm text-muted-foreground">
        {scope.kind === "environment"
          ? gt`Reconnect ${{ label: scope.label }} to manage its skills.`
          : gt`Connect an environment to manage its skills.`}
      </p>
    );
  }
  return <SkillsSettingsPanel environmentId={environment.environmentId} />;
}

export const Route = createFileRoute("/_chat/settings/skills")({
  component: SettingsSkillsRoute,
});
