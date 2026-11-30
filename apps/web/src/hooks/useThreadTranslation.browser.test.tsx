import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { useThreadTranslation } from "./useThreadTranslation";

vi.mock("../environments/primary/target", () => ({
  resolvePrimaryEnvironmentHttpUrl: (path: string) => `http://primary.test${path}`,
}));
vi.mock("../environments/primary/desktopAuth", () => ({
  readDesktopPrimaryBearerToken: () => Promise.resolve(null),
}));

function Probe(props: { readonly text: string }) {
  const translation = useThreadTranslation({ threadKey: "thread-1" });
  return (
    <>
      <button type="button" onClick={() => translation.translateMessage("message-1", props.text)}>
        translate
      </button>
      <output>{translation.translationFor("message-1", props.text) ?? "untranslated"}</output>
    </>
  );
}

describe("useThreadTranslation", () => {
  it("translates the text the row shows, which the thread structure does not carry", async () => {
    using fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(Response.json({ translations: ["计划是最新的。"] }));
    // A bare hook probe; nothing here navigates.
    await using screen = await render(<Probe text="Plan is up-to-date." />, { router: false });

    await userEvent.click(screen.getByRole("button", { name: "translate" }));

    await expect.element(screen.getByText("计划是最新的。")).toBeInTheDocument();
    const [, init] = fetchSpy.mock.calls[0]!;
    expect(JSON.parse(String(init?.body))).toEqual({ texts: ["Plan is up-to-date."] });

    // Edited text needs its own translation.
    await screen.rerender(<Probe text="Plan changed." />);
    await expect.element(screen.getByText("untranslated")).toBeInTheDocument();
  });
});
