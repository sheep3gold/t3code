import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { isOptionSelected } from "@t3tools/client-runtime/assistantOptions";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";

export interface AssistantOptionChipsProps {
  readonly options: ReadonlyArray<string>;
  readonly prompt: string;
  readonly onToggle: (label: string) => void;
  readonly onSend: (label: string) => void;
  readonly disabled?: boolean;
}

export function AssistantOptionChips({
  options,
  prompt,
  onToggle,
  onSend,
  disabled = false,
}: AssistantOptionChipsProps) {
  const gt = useGT();
  if (options.length === 0) return null;

  return (
    <View className="shrink-0 px-4 pb-2" testID="assistant-option-chips">
      <View className="flex-row flex-wrap gap-2">
        {options.map((label) => {
          const selected = isOptionSelected(prompt, label);
          const toggleAction = selected ? gt`Click to undo` : gt`Add to composer`;
          return (
            <View
              key={label}
              className={cn(
                "max-w-full flex-row self-start overflow-hidden rounded-full border",
                selected ? "border-primary bg-primary/10" : "border-border bg-input",
                disabled && "opacity-50",
              )}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`${toggleAction}: ${label}`}
                accessibilityState={{ disabled, selected }}
                disabled={disabled}
                className="min-h-12 min-w-0 shrink justify-center px-3 py-2 active:opacity-70"
                onPress={() => onToggle(label)}
              >
                <Text
                  className={cn(
                    "font-t3-medium text-sm",
                    selected ? "text-foreground" : "text-foreground-secondary",
                  )}
                  numberOfLines={2}
                >
                  {label}
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Send only this one: ${{ label }}`}
                accessibilityState={{ disabled }}
                disabled={disabled}
                className={cn(
                  "h-12 w-12 items-center justify-center border-l active:opacity-70",
                  selected ? "border-primary/50" : "border-border",
                )}
                onPress={() => onSend(label)}
              >
                <SymbolView
                  name="arrow.up"
                  size={15}
                  tintColorClassName={selected ? "accent-icon" : "accent-icon-subtle"}
                  type="monochrome"
                />
              </Pressable>
            </View>
          );
        })}
      </View>
    </View>
  );
}
