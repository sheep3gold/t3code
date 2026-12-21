export interface HardwareKeyPress {
  readonly phase: "down" | "up" | "cancel";
  /** `UIPress.PressType` raw value. */
  readonly pressType: number;
  /** Milliseconds on the system uptime clock. */
  readonly timestamp: number;
  /** HID keyboard usage, present when the press came from a key. */
  readonly usage?: number;
  readonly characters?: string;
  readonly modifiers?: number;
}

export interface HardwareKeyProbeProps {
  readonly onPress: (press: HardwareKeyPress) => void;
}
