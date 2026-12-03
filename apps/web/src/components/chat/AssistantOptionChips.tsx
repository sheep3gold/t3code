/**
 * `[OPTIONS: a | b | c]` 的候选渲染，位置与 KiroCrew 一致：贴在输入框上方而不是留在消息气泡里
 * （候选是「接下来要发什么」，属于输入区而非历史记录）。点 chip 本体追加到输入框、再点同一个撤销；
 * 点右侧箭头只发送这一条，不动已有草稿。
 * 选中态直接从输入框内容推导，不另存 state：用户手动删掉那段文字，chip 自动回到未选中。
 */
import { T, useGT } from "gt-react";
import { ArrowUpIcon } from "lucide-react";

import { isOptionSelected } from "@t3tools/client-runtime/assistantOptions";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

export interface AssistantOptionChipsProps {
  readonly options: ReadonlyArray<string>;
  /** 当前输入框内容，用于推导每个 chip 的选中态。 */
  readonly prompt: string;
  /** 点 chip 本体：追加或撤销。 */
  readonly onToggle: (label: string) => void;
  /** 点箭头：只发送这一条。 */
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
  return (
    <div className="flex flex-wrap gap-1.5 px-1 pb-1.5" data-testid="assistant-option-chips">
      {options.map((label) => {
        const selected = isOptionSelected(prompt, label);
        const toggleButton = (
          <button
            type="button"
            disabled={disabled}
            onClick={() => onToggle(label)}
            aria-pressed={selected}
            className={[
              "max-w-[26rem] truncate px-3 py-1 text-left",
              selected ? "text-foreground" : "text-muted-foreground",
              disabled ? "cursor-not-allowed" : "cursor-pointer hover:text-foreground",
            ].join(" ")}
          >
            {label}
          </button>
        );
        const sendButton = (
          <button
            type="button"
            disabled={disabled}
            onClick={() => onSend(label)}
            aria-label={gt`Send only this one: ${{ label }}`}
            className={[
              "flex items-center border-l px-1.5",
              selected ? "border-primary/60" : "border-border",
              disabled
                ? "cursor-not-allowed"
                : "cursor-pointer text-muted-foreground hover:bg-accent hover:text-foreground",
            ].join(" ")}
          >
            <ArrowUpIcon size={12} strokeWidth={2.5} />
          </button>
        );
        return (
          <div
            key={label}
            className={[
              "inline-flex items-stretch overflow-hidden rounded-full border text-xs transition-colors",
              selected ? "border-primary bg-accent/60" : "border-border bg-muted/30",
              disabled ? "opacity-50" : "",
            ].join(" ")}
          >
            <Tooltip>
              <TooltipTrigger render={toggleButton} />
              <TooltipPopup side="top">
                {selected ? gt`Click to undo` : gt`Add to composer`}
              </TooltipPopup>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger render={sendButton} />
              <TooltipPopup side="top">
                <T>Send only this one</T>
              </TooltipPopup>
            </Tooltip>
          </div>
        );
      })}
    </div>
  );
}
