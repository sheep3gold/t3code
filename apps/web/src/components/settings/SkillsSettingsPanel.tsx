import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { useAtomValue } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { msg, T, useGT, Var } from "gt-react";
import { ChevronRightIcon, PencilIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";

import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { collectSkillRows, filterSkillRows, type SkillRow } from "../../skillsFilter";
import { mSource as m } from "gt-react";
import { toastManager } from "../ui/toast";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { SettingsPageContainer, SettingsSection } from "./settingsLayout";
import { SkillEditorDialog } from "./SkillEditorDialog";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";

/**
 * One switch per skill, stored in the environment's `disabledSkills`: off
 * removes it from every provider snapshot, so the `$` menu stops offering it
 * and Claude sends `$name` mentions as literal text. Claude user-scope skills
 * are editable here; the edit lands in every project's `$` menu.
 */
export function SkillsSettingsPanel({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const settings = useEnvironmentSettings(environmentId);
  const canToggle = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const canUpsert = useAtomValue(serverEnvironment.skillUpsert.permissionAtom(environmentId));
  const canDelete = useAtomValue(serverEnvironment.skillDelete.permissionAtom(environmentId));
  const skillDelete = useAtomCommand(serverEnvironment.skillDelete, { reportFailure: false });
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const gt = useGT();

  const [query, setQuery] = useState("");
  const [selectedClaudeInstanceId, setSelectedClaudeInstanceId] =
    useState<ProviderInstanceId | null>(null);
  const [openName, setOpenName] = useState<string | null>(null);
  const [editor, setEditor] = useState<{
    readonly instanceId: ProviderInstanceId;
    readonly name?: string;
  } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<SkillRow | null>(null);
  const [deleting, setDeleting] = useState(false);
  const onEditorOpenChange = (next: boolean) => {
    if (!next) setEditor(null);
  };

  const disabledSkills = settings.disabledSkills;
  const disabledSkillNames = new Set(disabledSkills.map((name) => name.trim().toLowerCase()));
  const skillRows = collectSkillRows(providers);
  // Disabled entries nothing currently discovers stay listed so the user can
  // turn them back on without re-adding the skill first.
  const undiscoveredDisabled = disabledSkills
    .filter(
      (name) =>
        !skillRows.some((row) => row.name.trim().toLowerCase() === name.trim().toLowerCase()),
    )
    .map(
      (name) =>
        ({
          name,
          description: undefined,
          providerLabels: [],
          editableInstanceId: undefined,
        }) satisfies SkillRow,
    );

  const filteredRows = filterSkillRows(skillRows, query);
  const filteredUndiscovered = filterSkillRows(undiscoveredDisabled, query);

  const claudeInstances = providers.filter(
    (provider) => provider.driver === "claudeAgent" && provider.enabled,
  );
  const newSkillInstanceId =
    claudeInstances.length === 1
      ? claudeInstances[0]!.instanceId
      : (claudeInstances.find((provider) => provider.instanceId === selectedClaudeInstanceId)
          ?.instanceId ?? null);

  const setSkillDisabled = (name: string, disabled: boolean) => {
    const key = name.trim().toLowerCase();
    const next = disabled
      ? [...disabledSkills.filter((entry) => entry.trim().toLowerCase() !== key), name]
      : disabledSkills.filter((entry) => entry.trim().toLowerCase() !== key);
    updateSettings({ disabledSkills: next });
  };

  const confirmDelete = async () => {
    if (!deleteTarget?.editableInstanceId) return;
    setDeleting(true);
    const result = await skillDelete({
      environmentId,
      input: { instanceId: deleteTarget.editableInstanceId, name: deleteTarget.name },
    });
    setDeleting(false);
    if (result._tag === "Failure") {
      const failure = Option.getOrNull(Cause.findErrorOption(result.cause));
      toastManager.add({
        type: "error",
        title: m(msg("Could not delete skill")),
        description:
          failure?._tag === "ServerSkillFileError"
            ? failure.reason
            : m(msg`The SKILL.md for "${{ name: deleteTarget.name }}" could not be archived.`),
      });
      return;
    }
    toastManager.add({
      type: "success",
      title: m(msg("Skill deleted")),
      description: m(msg`\`${{ name: deleteTarget.name }}\` was removed from this environment.`),
    });
    setDeleteTarget(null);
  };

  const renderRow = (row: SkillRow) => {
    const disabled = disabledSkillNames.has(row.name.trim().toLowerCase());
    const rowKey = row.name.trim().toLowerCase();
    const open = openName === rowKey;
    const fromText =
      row.providerLabels.length === 0
        ? gt`Not discovered by any provider right now`
        : row.providerLabels.length === 1
          ? gt`From ${{ provider: row.providerLabels[0] }}`
          : gt`From ${{ count: row.providerLabels.length }} providers: ${{ providers: row.providerLabels.join(", ") }}`;
    return (
      <Collapsible
        key={rowKey}
        open={open}
        onOpenChange={(next) => setOpenName(next ? rowKey : null)}
      >
        <article>
          <div className="flex min-h-10 items-center hover:bg-muted/35 sm:min-h-9">
            <CollapsibleTrigger
              aria-label={gt`Show details for skill ${{ name: row.name }}`}
              className="group flex min-h-10 min-w-0 flex-1 items-center gap-2.5 px-3 text-left sm:min-h-9 sm:px-4"
            >
              <ChevronRightIcon
                aria-hidden
                className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-200 group-data-panel-open:rotate-90"
              />
              <span
                className={`min-w-0 truncate font-medium sm:w-64 sm:shrink-0 ${
                  disabled ? "text-muted-foreground" : "text-foreground"
                }`}
              >
                {row.name}
              </span>
              <span className="hidden min-w-0 flex-1 truncate text-xs text-muted-foreground/80 group-data-panel-open:hidden sm:block">
                {row.description ?? gt`No description`}
              </span>
            </CollapsibleTrigger>
            <div className="me-3 shrink-0 sm:me-4">
              <Switch
                checked={!disabled}
                disabled={!canToggle}
                onCheckedChange={(checked) => setSkillDisabled(row.name, !checked)}
                aria-label={gt`Enable skill ${{ name: row.name }}`}
              />
            </div>
          </div>
          <CollapsiblePanel>
            {open ? (
              <div className="px-9 pt-1 pb-4 sm:px-10">
                {row.description ? (
                  <p className="max-w-[72ch] whitespace-pre-wrap text-sm text-muted-foreground">
                    {row.description}
                  </p>
                ) : null}
                <p className="mt-1.5 text-xs text-muted-foreground/80">
                  {fromText}
                  {row.editableInstanceId === undefined && row.providerLabels.length > 0
                    ? gt` · Read-only: only Claude user skills can be edited here.`
                    : ""}
                </p>
                {row.editableInstanceId !== undefined ? (
                  <div className="mt-3 flex items-center gap-2">
                    <Button
                      variant="outline"
                      size="compact"
                      disabled={!canUpsert}
                      onClick={() =>
                        setEditor({ instanceId: row.editableInstanceId!, name: row.name })
                      }
                    >
                      <PencilIcon aria-hidden /> <T>Edit</T>
                    </Button>
                    <Button
                      variant="destructive-outline"
                      size="compact"
                      disabled={!canDelete}
                      onClick={() => setDeleteTarget(row)}
                    >
                      <Trash2Icon aria-hidden /> <T>Delete</T>
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : null}
          </CollapsiblePanel>
        </article>
      </Collapsible>
    );
  };

  return (
    <SettingsPageContainer>
      <SettingsSection title={gt`Skills`}>
        <p className="px-3 pb-1 text-xs text-muted-foreground sm:px-4">
          <T>
            Skills providers discovered on this environment. Turning one off hides it from the `$`
            menu across providers. Claude sends typed `$name` mentions as plain text. Claude user
            skills can be edited and deleted here; the change lands in every project's `$` menu.
          </T>
        </p>
        <div className="flex items-center gap-2 px-3 pb-3 pt-2 sm:px-4">
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={gt`Search skills…`}
            aria-label={gt`Search skills`}
            className="max-w-72"
          />
          {claudeInstances.length > 1 ? (
            <Select
              items={claudeInstances.map((provider) => ({
                value: provider.instanceId,
                label: provider.displayName ?? provider.instanceId,
              }))}
              value={newSkillInstanceId}
              onValueChange={(value) => setSelectedClaudeInstanceId(value)}
            >
              <SelectTrigger size="sm" aria-label={gt`Claude instance for new skill`}>
                <SelectValue placeholder={gt`Choose Claude instance`} />
              </SelectTrigger>
              <SelectPopup>
                {claudeInstances.map((provider) => (
                  <SelectItem key={provider.instanceId} value={provider.instanceId}>
                    {provider.displayName ?? provider.instanceId}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : null}
          {claudeInstances.length > 0 ? (
            <Button
              variant="outline"
              size="compact"
              disabled={!newSkillInstanceId || !canUpsert}
              onClick={() => {
                if (newSkillInstanceId) setEditor({ instanceId: newSkillInstanceId });
              }}
            >
              <PlusIcon aria-hidden /> <T>New skill</T>
            </Button>
          ) : null}
        </div>
        {filteredRows.length === 0 && filteredUndiscovered.length === 0 ? (
          <p className="px-3 py-6 text-sm text-muted-foreground sm:px-4">
            {skillRows.length === 0 && undiscoveredDisabled.length === 0
              ? gt`No skills discovered yet. Skills appear here once a provider reports them (open a project's composer and type \`$\` to trigger a workspace scan).`
              : gt`No skills match "${{ query: query.trim() }}".`}
          </p>
        ) : (
          <div className="text-base sm:text-sm">
            {filteredRows.map(renderRow)}
            {filteredUndiscovered.map(renderRow)}
          </div>
        )}
      </SettingsSection>

      {editor ? (
        <SkillEditorDialog
          open
          onOpenChange={onEditorOpenChange}
          environmentId={environmentId}
          instanceId={editor.instanceId}
          {...(editor.name !== undefined ? { initial: { name: editor.name } } : {})}
        />
      ) : null}

      <AlertDialog
        open={deleteTarget !== null}
        onOpenChange={(next) => {
          if (!next) setDeleteTarget(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>
                Delete skill <Var>{deleteTarget?.name}</Var>?
              </T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>
                This archives the skill and its files under the Claude config directory, removing it
                from the `$` menu. Other providers' skills are not changed.
              </T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="ghost" disabled={deleting} />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button variant="destructive" onClick={() => void confirmDelete()} disabled={deleting}>
              {deleting ? gt`Deleting…` : gt`Delete skill`}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </SettingsPageContainer>
  );
}
