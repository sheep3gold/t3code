import { T, useGT } from "gt-react-native";
import { useRef, useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { HardwareKeyProbe } from "../../native/T3HardwareKeyProbe";
import type { HardwareKeyPress } from "../../native/T3HardwareKeyProbe.types";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";

const MAX_ENTRIES = 40;

const HID_KEY_NAMES: Readonly<Record<number, string>> = {
  0x28: "Return",
  0x29: "Escape",
  0x2a: "Delete",
  0x2b: "Tab",
  0x2c: "Space",
  0x4a: "Home",
  0x4b: "Page Up",
  0x4d: "End",
  0x4e: "Page Down",
  0x4f: "Right",
  0x50: "Left",
  0x51: "Down",
  0x52: "Up",
  0x58: "Keypad Enter",
  0x65: "Application",
  0x76: "Menu",
  0x7f: "Mute",
  0x80: "Volume Up",
  0x81: "Volume Down",
};

const PRESS_TYPE_NAMES: Readonly<Record<number, string>> = {
  0: "Up",
  1: "Down",
  2: "Left",
  3: "Right",
  4: "Select",
  5: "Menu",
  6: "Play/Pause",
  30: "Page Up",
  31: "Page Down",
};

interface KeyTestEntry {
  readonly id: number;
  readonly press: HardwareKeyPress;
  readonly durationMs: number | null;
  readonly cancelled: boolean;
}

function keyLabel(press: HardwareKeyPress): string {
  if (press.usage === undefined) {
    const name = PRESS_TYPE_NAMES[press.pressType] ?? "Unknown";
    return `${name} (press type ${press.pressType})`;
  }
  const hex = `0x${press.usage.toString(16).padStart(2, "0").toUpperCase()}`;
  const name = HID_KEY_NAMES[press.usage] ?? (press.characters?.trim() || "Key");
  return `${name} (HID ${hex})`;
}

function logLine(entry: KeyTestEntry): string {
  const { press } = entry;
  const held = entry.durationMs === null ? "held" : `${Math.round(entry.durationMs)}ms`;
  return [
    keyLabel(press),
    held,
    entry.cancelled ? "cancelled" : null,
    `type=${press.pressType}`,
    press.modifiers ? `mods=0x${press.modifiers.toString(16)}` : null,
    press.characters ? `chars=${JSON.stringify(press.characters)}` : null,
  ]
    .filter(Boolean)
    .join(" ");
}

function applyPress(
  entries: ReadonlyArray<KeyTestEntry>,
  press: HardwareKeyPress,
  nextId: number,
): ReadonlyArray<KeyTestEntry> {
  if (press.phase === "down") {
    return [{ id: nextId, press, durationMs: null, cancelled: false }, ...entries].slice(
      0,
      MAX_ENTRIES,
    );
  }
  const index = entries.findIndex(
    (entry) =>
      entry.durationMs === null &&
      entry.press.usage === press.usage &&
      entry.press.pressType === press.pressType,
  );
  if (index === -1) return entries;
  const entry = entries[index]!;
  const ended: KeyTestEntry = {
    ...entry,
    durationMs: press.timestamp - entry.press.timestamp,
    cancelled: press.phase === "cancel",
  };
  return entries.map((current, position) => (position === index ? ended : current));
}

export function HardwareKeyTestSection() {
  const gt = useGT();
  const [testing, setTesting] = useState(false);
  const [entries, setEntries] = useState<ReadonlyArray<KeyTestEntry>>([]);
  const nextIdRef = useRef(0);

  const onPress = (press: HardwareKeyPress) => {
    const id = press.phase === "down" ? nextIdRef.current++ : -1;
    setEntries((current) => applyPress(current, press, id));
  };

  return (
    <>
      <SettingsSection
        title={gt`Remote and keyboard test`}
        trailing={
          entries.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              hitSlop={8}
              onPress={() =>
                copyTextWithHaptic([...entries].reverse().map(logLine).join("\n"), {
                  target: "hardware key log",
                })
              }
              className="active:opacity-70"
            >
              <Text textRole="footnote" className="font-t3-medium text-primary-text">
                <T>Copy</T>
              </Text>
            </Pressable>
          ) : null
        }
        footer={gt`While this is on, keys from a Bluetooth remote or keyboard are listed here and do nothing else. iOS keeps volume and media keys, so those may not appear.`}
      >
        <SettingsSwitchRow
          label={gt`Show pressed keys`}
          value={testing}
          onValueChange={(value) => {
            setTesting(value);
            if (value) setEntries([]);
          }}
        />
        {entries.map((entry) => (
          <View
            key={entry.id}
            className="border-t border-border-subtle bg-grouped-card px-4 py-2.5"
          >
            <Text className="font-mono text-sm text-foreground">{keyLabel(entry.press)}</Text>
            <Text textRole="footnote" className="text-foreground-muted">
              {entry.durationMs === null
                ? gt`Holding`
                : entry.cancelled
                  ? gt`Cancelled after ${{ duration: Math.round(entry.durationMs) }} ms`
                  : gt`Released after ${{ duration: Math.round(entry.durationMs) }} ms`}
            </Text>
          </View>
        ))}
      </SettingsSection>
      {testing ? <HardwareKeyProbe onPress={onPress} /> : null}
    </>
  );
}
