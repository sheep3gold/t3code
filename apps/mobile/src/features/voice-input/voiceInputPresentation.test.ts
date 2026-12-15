import { describe, expect, it } from "vite-plus/test";
import { mSource as m } from "gt-react-native";
import { resolveVoiceComposerPresentation } from "./voiceInputPresentation";

describe("resolveVoiceComposerPresentation", () => {
  it("keeps the mic presentation while a finger holds it", () => {
    expect(
      resolveVoiceComposerPresentation(
        { phase: "recording", error: null, errorAction: null },
        m,
        true,
      ),
    ).toMatchObject({ statusLabel: null });
  });
});
