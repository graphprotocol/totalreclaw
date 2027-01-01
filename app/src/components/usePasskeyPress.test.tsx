// @vitest-environment jsdom
import { describe, it, expect, afterEach } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AskPasskey } from "../lib/auth/passkey";
import { usePasskeyPress } from "./usePasskeyPress";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
afterEach(async () => act(async () => root.unmount()));

const refusal = () => new DOMException("no", "NotAllowedError");
/** A question that is refused once and then answers. */
const onceRefused = (answer: string) => {
  let asked = 0;
  return async () => {
    if (asked++ === 0) throw refusal();
    return answer;
  };
};

describe("usePasskeyPress", () => {
  it("a second refused question ends the first, which then hangs nowhere", async () => {
    let ask!: AskPasskey;
    const host = document.createElement("div");
    root = createRoot(host);
    function Probe() {
      const press = usePasskeyPress();
      ask = press.ask;
      return <>{press.prompt}</>;
    }
    await act(async () => root.render(<Probe />));
    const settled: string[] = [];
    await act(async () => {
      void ask(onceRefused("first")).then((v) => settled.push(v), (e: Error) => settled.push(e.name));
    });
    await act(async () => {
      void ask(onceRefused("second")).then((v) => settled.push(v), (e: Error) => settled.push(e.name));
    });
    expect(settled).toEqual(["NotAllowedError"]);
    const buttons = [...host.querySelectorAll("button")].filter((b) => b.textContent === "Continue with passkey");
    expect(buttons).toHaveLength(1);
    await act(async () => buttons[0].click());
    expect(settled).toEqual(["NotAllowedError", "second"]);
  });
});
