import { T, useGT, Var } from "gt-react-native";
import { View } from "react-native";
import { AppText } from "../../components/ui/AppText";

interface SessionModelIndicatorProps {
  /** `provider/model` as the model gateway reports it, e.g. `minimax/MiniMax-M3.1-Flash`. */
  readonly model: string;
}

export function SessionModelIndicator({ model }: SessionModelIndicatorProps) {
  const gt = useGT();
  return (
    <View
      accessibilityLabel={gt`Model actually used for auto: ${{ model }}`}
      className="max-w-full self-start"
    >
      <AppText className="text-xs text-foreground" numberOfLines={1}>
        <T>
          auto → <Var>{model}</Var>
        </T>
      </AppText>
    </View>
  );
}
