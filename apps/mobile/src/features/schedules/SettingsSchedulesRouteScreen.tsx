import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadSchedule } from "@t3tools/contracts/environmentHttp";
import { msg, T, useGT, useMessages, Var } from "gt-react-native";
import { useMemo, useState } from "react";
import { ActivityIndicator, Alert, Modal, Pressable, ScrollView, View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { mSource as m } from "gt-react-native";
import type { MessageResolver } from "../../i18n/messages";
import { useThreadShells } from "../../state/entities";
import { scheduleEnvironment, useSchedules } from "../../state/schedules";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSettingsEnvironmentMenu } from "../settings/components/SettingsEnvironmentFilterHeader";
import { SettingsRow } from "../settings/components/SettingsRow";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { SettingsSection } from "../settings/components/SettingsSection";
import { useSettingsEnvironmentFilter } from "../settings/settings-environment-filter";

function formatDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? value : date.toLocaleString();
}

function formatInterval(seconds: number | null, resolve: MessageResolver = m): string {
  if (!seconds) return resolve(msg("Repeats"));
  if (seconds % 86_400 === 0) return resolve(msg`Every ${{ days: seconds / 86_400 }}d`);
  if (seconds % 3_600 === 0) return resolve(msg`Every ${{ hours: seconds / 3_600 }}h`);
  return resolve(msg`Every ${{ minutes: Math.round(seconds / 60) }}m`);
}

function defaultTimezone(): string {
  const formatter = new Intl.DateTimeFormat();
  return formatter.resolvedOptions().timeZone || "UTC";
}

function mutationMessage(result: unknown): string {
  if (result instanceof Error && result.message.trim()) return result.message;
  return m(msg("The schedule operation failed."));
}

export function SettingsSchedulesRouteScreen() {
  const environmentMenu = useSettingsEnvironmentMenu();
  const gt = useGT();
  const { selectedTargets, projectGroups, selectedProjectKey } = useSettingsEnvironmentFilter();
  const projectGroup = projectGroups.find((group) => group.key === selectedProjectKey);
  const project = projectGroup?.members
    .map((member) => member.project)
    .find((candidate) =>
      selectedTargets.some((target) => target.environmentId === candidate.environmentId),
    );
  const allThreads = useThreadShells();
  const threads = useMemo(
    () =>
      project
        ? [...allThreads]
            .filter(
              (thread) =>
                thread.environmentId === project.environmentId &&
                thread.projectId === project.id &&
                thread.archivedAt === null,
            )
            .sort((left, right) => left.title.localeCompare(right.title))
        : [],
    [allThreads, project],
  );

  if (!project) {
    return (
      <SettingsScreen title={gt`Schedules`} menus={[environmentMenu]}>
        <View className="flex-1 items-center justify-center px-8">
          <Text className="text-center text-base text-foreground-muted">
            <T>Select a project to manage its scheduled agent tasks.</T>
          </Text>
        </View>
      </SettingsScreen>
    );
  }

  return <ProjectSchedules project={project} threads={threads} />;
}

function ProjectSchedules({
  project,
  threads,
}: {
  readonly project: EnvironmentProject;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
}) {
  const environmentMenu = useSettingsEnvironmentMenu();
  const gt = useGT();
  const m = useMessages();
  const { schedules, error, isInitial, refresh } = useSchedules(project.environmentId, project.id);
  const pause = useAtomCommand(scheduleEnvironment.pause, { reportFailure: false });
  const resume = useAtomCommand(scheduleEnvironment.resume, { reportFailure: false });
  const remove = useAtomCommand(scheduleEnvironment.remove, { reportFailure: false });
  const [createOpen, setCreateOpen] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const mutate = async (
    schedule: EnvironmentThreadSchedule,
    action: "pause" | "resume" | "remove",
  ) => {
    setBusyId(schedule.id);
    const target = {
      environmentId: project.environmentId,
      input: { projectId: project.id, scheduleId: schedule.id },
    };
    const result =
      action === "pause"
        ? await pause(target)
        : action === "resume"
          ? await resume(target)
          : await remove(target);
    setBusyId(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      Alert.alert(gt`Schedule operation failed`, mutationMessage(squashAtomCommandFailure(result)));
    }
  };

  return (
    <SettingsScreen title={gt`Schedules`} menus={[environmentMenu]}>
      <ScrollView
        className="flex-1 bg-sheet"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-4 px-5 py-4"
      >
        <Pressable
          accessibilityRole="button"
          className="flex-row items-center justify-center gap-2 rounded-xl bg-accent px-4 py-3"
          disabled={threads.length === 0}
          onPress={() => setCreateOpen(true)}
        >
          <SymbolView name="plus" size={16} tintColorClassName="accent-foreground" />
          <Text className="font-t3-semibold text-accent-foreground">
            <T>New schedule</T>
          </Text>
        </Pressable>
        <SettingsSection title={project.title}>
          {schedules.map((schedule) => (
            <View
              key={schedule.id}
              className="gap-3 border-b border-border-subtle bg-grouped-card px-4 py-3 last:border-b-0"
            >
              <View className="flex-row items-start justify-between gap-3">
                <View className="min-w-0 flex-1 gap-1">
                  <Text className="font-t3-semibold text-foreground">{schedule.threadTitle}</Text>
                  <Text className="text-sm text-foreground-muted">{schedule.prompt}</Text>
                  <Text className="text-xs text-foreground-muted">
                    {schedule.status === "paused"
                      ? gt({ context: "schedule status" })`Paused`
                      : schedule.status === "completed"
                        ? gt({ context: "schedule status" })`Completed`
                        : schedule.scheduleKind === "interval"
                          ? formatInterval(schedule.intervalSeconds, m)
                          : schedule.scheduleKind === "cron"
                            ? gt`Cron ${{ expression: schedule.cronExpression }} · ${{ timezone: schedule.timezone }}`
                            : formatDate(schedule.nextRunAt)}
                  </Text>
                </View>
                {busyId === schedule.id ? <ActivityIndicator /> : null}
              </View>
              <View className="flex-row justify-end gap-2">
                {schedule.status === "active" ? (
                  <Action
                    label={gt({ context: "verb, pauses a schedule" })`Pause`}
                    onPress={() => void mutate(schedule, "pause")}
                  />
                ) : null}
                {schedule.status === "paused" ? (
                  <Action
                    label={gt({ context: "verb, resumes a paused schedule" })`Resume`}
                    onPress={() => void mutate(schedule, "resume")}
                  />
                ) : null}
                <Action
                  destructive
                  label={gt({ context: "verb, deletes a schedule" })`Delete`}
                  onPress={() =>
                    Alert.alert(gt`Delete schedule?`, gt`This task will stop running.`, [
                      {
                        text: gt({
                          context: "verb, keeps the schedule instead of deleting it",
                        })`Keep`,
                        style: "cancel",
                      },
                      {
                        text: gt({ context: "verb, deletes a schedule" })`Delete`,
                        style: "destructive",
                        onPress: () => void mutate(schedule, "remove"),
                      },
                    ])
                  }
                />
              </View>
            </View>
          ))}
        </SettingsSection>
        {isInitial ? <ActivityIndicator accessibilityLabel={gt`Loading schedules`} /> : null}
        {error ? (
          <Pressable
            accessibilityRole="button"
            className="rounded-xl bg-grouped-card p-4"
            onPress={refresh}
          >
            <Text className="font-t3-semibold text-foreground">
              <T>Schedules unavailable</T>
            </Text>
            <Text className="mt-1 text-sm text-foreground-muted">
              <T>
                <Var>{error}</Var> Tap to retry.
              </T>
            </Text>
          </Pressable>
        ) : null}
        {!isInitial && !error && schedules.length === 0 ? (
          <View className="items-center gap-2 px-8 py-16">
            <SymbolView name="clock" size={30} tintColorClassName="accent-icon" />
            <Text className="font-t3-semibold text-foreground">
              <T>No scheduled tasks</T>
            </Text>
            <Text className="text-center text-sm text-foreground-muted">
              <T>Create a one-time or recurring task for this project.</T>
            </Text>
          </View>
        ) : null}
      </ScrollView>
      <CreateScheduleModal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        project={project}
        threads={threads}
      />
    </SettingsScreen>
  );
}

function Action({
  label,
  destructive = false,
  onPress,
}: {
  readonly label: string;
  readonly destructive?: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      className="rounded-lg bg-fill-secondary px-3 py-2"
      onPress={onPress}
    >
      <Text
        className={
          destructive ? "font-t3-semibold text-destructive" : "font-t3-semibold text-foreground"
        }
      >
        {label}
      </Text>
    </Pressable>
  );
}

function CreateScheduleModal({
  open,
  onClose,
  project,
  threads,
}: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly project: EnvironmentProject;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
}) {
  const gt = useGT();
  const create = useAtomCommand(scheduleEnvironment.create, { reportFailure: false });
  const [threadId, setThreadId] = useState<EnvironmentThreadShell["id"] | null>(
    threads[0]?.id ?? null,
  );
  const [prompt, setPrompt] = useState("");
  const [mode, setMode] = useState<"once" | "interval" | "cron">("once");
  const [minutes, setMinutes] = useState("60");
  const [cronExpression, setCronExpression] = useState("0 9 * * 1-5");
  const [timezone, setTimezone] = useState(defaultTimezone());
  const [skipDates, setSkipDates] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const submit = async () => {
    if (!threadId || !prompt.trim()) {
      Alert.alert(gt`Complete the schedule`, gt`Choose a thread and enter a task.`);
      return;
    }
    const value = Number(minutes);
    if (mode !== "cron" && (!Number.isInteger(value) || value < 1)) {
      Alert.alert(gt`Complete the schedule`, gt`Use a whole number of minutes.`);
      return;
    }
    const normalizedCron = cronExpression.trim().replace(/\s+/g, " ");
    const normalizedTimezone = timezone.trim();
    const normalizedSkipDates = [...new Set(skipDates.split(/[\s,]+/).filter(Boolean))].sort();
    if (
      mode === "cron" &&
      (normalizedCron.split(" ").length !== 5 ||
        !normalizedTimezone ||
        normalizedSkipDates.some((date) => !/^\d{4}-\d{2}-\d{2}$/.test(date)))
    ) {
      Alert.alert(
        gt`Complete the schedule`,
        gt`Use a five-field cron expression, an IANA timezone, and YYYY-MM-DD skip dates.`,
      );
      return;
    }
    setSubmitting(true);
    const result = await create({
      environmentId: project.environmentId,
      input: {
        projectId: project.id,
        threadId,
        prompt: prompt.trim(),
        ...(mode === "once"
          ? { delaySeconds: value * 60 }
          : mode === "interval"
            ? { everySeconds: value * 60 }
            : {
                cronExpression: normalizedCron,
                timezone: normalizedTimezone,
                skipDates: normalizedSkipDates,
              }),
      },
    });
    setSubmitting(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result))
        Alert.alert(
          gt`Could not create schedule`,
          mutationMessage(squashAtomCommandFailure(result)),
        );
      return;
    }
    onClose();
  };
  return (
    <Modal
      animationType="slide"
      onRequestClose={onClose}
      presentationStyle="pageSheet"
      visible={open}
    >
      <SettingsScreen title={gt`New schedule`}>
        <ScrollView
          className="flex-1 bg-sheet"
          contentInsetAdjustmentBehavior="automatic"
          contentContainerClassName="gap-5 px-5 py-5"
        >
          <SettingsSection title={gt({ context: "a conversation with an agent" })`Thread`}>
            {threads.map((thread) => (
              <SettingsRow
                key={thread.id}
                icon={thread.id === threadId ? "checkmark.circle" : "clock"}
                label={thread.title}
                onPress={() => setThreadId(thread.id)}
              />
            ))}
          </SettingsSection>
          <View className="gap-2">
            <Text className="font-t3-semibold text-foreground">
              <T>Task</T>
            </Text>
            <TextInput
              multiline
              className="min-h-28 rounded-xl bg-grouped-card px-4 py-3 text-foreground"
              placeholder={gt`Describe what the agent should do.`}
              placeholderTextColorClassName="foreground-muted"
              value={prompt}
              onChangeText={setPrompt}
            />
          </View>
          <View className="flex-row flex-wrap gap-2">
            <Action
              label={mode === "once" ? gt`✓ Run once` : gt`Run once`}
              onPress={() => setMode("once")}
            />
            <Action
              label={mode === "interval" ? gt`✓ Repeat` : gt`Repeat`}
              onPress={() => setMode("interval")}
            />
            <Action
              label={mode === "cron" ? gt`✓ Cron` : gt`Cron`}
              onPress={() => setMode("cron")}
            />
          </View>
          {mode === "cron" ? (
            <View className="gap-4">
              <View className="gap-2">
                <Text className="font-t3-semibold text-foreground">
                  <T>Cron expression</T>
                </Text>
                <TextInput
                  autoCapitalize="none"
                  autoCorrect={false}
                  className="rounded-xl bg-grouped-card px-4 py-3 font-mono text-foreground"
                  placeholder="0 9 * * 1-5"
                  placeholderTextColorClassName="foreground-muted"
                  value={cronExpression}
                  onChangeText={setCronExpression}
                />
                <Text className="text-xs text-foreground-muted">
                  <T>Minute, hour, day of month, month, weekday.</T>
                </Text>
              </View>
              <View className="gap-2">
                <Text className="font-t3-semibold text-foreground">
                  <T>Timezone</T>
                </Text>
                <TextInput
                  autoCapitalize="none"
                  autoCorrect={false}
                  className="rounded-xl bg-grouped-card px-4 py-3 text-foreground"
                  placeholder={gt`Asia/Shanghai`}
                  placeholderTextColorClassName="foreground-muted"
                  value={timezone}
                  onChangeText={setTimezone}
                />
              </View>
              <View className="gap-2">
                <Text className="font-t3-semibold text-foreground">
                  <T>Skip dates</T>
                </Text>
                <TextInput
                  autoCapitalize="none"
                  autoCorrect={false}
                  className="rounded-xl bg-grouped-card px-4 py-3 text-foreground"
                  placeholder="2026-10-01, 2026-10-02"
                  placeholderTextColorClassName="foreground-muted"
                  value={skipDates}
                  onChangeText={setSkipDates}
                />
              </View>
            </View>
          ) : (
            <View className="gap-2">
              <Text className="font-t3-semibold text-foreground">
                {mode === "once" ? gt`Run after (minutes)` : gt`Repeat every (minutes)`}
              </Text>
              <TextInput
                keyboardType="number-pad"
                className="rounded-xl bg-grouped-card px-4 py-3 text-foreground"
                value={minutes}
                onChangeText={setMinutes}
              />
            </View>
          )}
          <Pressable
            accessibilityRole="button"
            className="items-center rounded-xl bg-accent px-4 py-3"
            disabled={submitting}
            onPress={() => void submit()}
          >
            <Text className="font-t3-semibold text-accent-foreground">
              {submitting ? gt`Creating…` : gt`Create schedule`}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            className="items-center px-4 py-3"
            onPress={onClose}
          >
            <Text className="font-t3-semibold text-foreground-muted">
              <T>Cancel</T>
            </Text>
          </Pressable>
        </ScrollView>
      </SettingsScreen>
    </Modal>
  );
}
