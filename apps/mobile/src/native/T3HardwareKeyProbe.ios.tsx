import { requireNativeView } from "expo";
import type { NativeSyntheticEvent, ViewProps } from "react-native";

import type { HardwareKeyPress, HardwareKeyProbeProps } from "./T3HardwareKeyProbe.types";

const NativeHardwareKeyProbe = requireNativeView<
  ViewProps & { readonly onPress: (event: NativeSyntheticEvent<HardwareKeyPress>) => void }
>("T3HardwareKeyProbe");

export function HardwareKeyProbe(props: HardwareKeyProbeProps) {
  return (
    <NativeHardwareKeyProbe
      onPress={(event) => props.onPress(event.nativeEvent)}
      style={{ width: 0, height: 0 }}
    />
  );
}

export const hardwareKeyProbeSupported = true;
