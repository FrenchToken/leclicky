// K1: click_element clicks the nearest clickable element of what the text resolved to (node: tiny fake elements).
import { describe, expect, it } from "vitest";
import { clickableFor } from "../src/realtime-guide";

type Fake = { id: string; clickable: boolean; parent?: Fake; kids: Fake[] };
const mk = (id: string, clickable: boolean, kids: Fake[] = []): Fake => {
  const f: Fake = { id, clickable, kids };
  kids.forEach((k) => (k.parent = f));
  return f;
};
const all = (f: Fake): Fake[] => f.kids.flatMap((k) => [k, ...all(k)]);
const el = (f: Fake): Element =>
  ({
    id: f.id,
    matches: () => f.clickable,
    closest: () => {
      for (let p: Fake | undefined = f; p; p = p.parent) if (p.clickable) return el(p);
      return null;
    },
    querySelectorAll: () => all(f).filter((k) => k.clickable).map(el),
  }) as unknown as Element;

describe("K1 clickableFor", () => {
  it("climbs from a text span to its link", () => {
    const span = mk("s", false);
    mk("l", true, [span]);
    expect(clickableFor(el(span)).id).toBe("l");
  });
  it("goes down from a card to its button", () => {
    const card = mk("c", false, [mk("h", false), mk("b", true)]);
    expect(clickableFor(el(card)).id).toBe("b");
  });
  it("keeps a button", () => expect(clickableFor(el(mk("b", true))).id).toBe("b"));
});
