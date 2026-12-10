// K1: block snapping on the health app's real cards and rows (prefixed classes, cards that are links/buttons).
import { describe, expect, it } from "vitest";
import { chooseSnapIndex, hasBlockClass, isTooBigToFrame, meaningfulWords, pickRowInside } from "../src/focus-policy";

const vp = { width: 1440, height: 900 };
const span = { interactive: false, block: false, width: 40, height: 20 };

describe("hasBlockClass", () => {
  it("accepts the app's cards, tiles and rows", () => {
    for (const c of ["card", "med-row", "dv3-tile mz-card", "sx-row sx-row--gone", "fr-row fr-spec-coeur", "dr-card", "fr-next-card"]) {
      expect(hasBlockClass(c), c).toBe(true);
    }
  });
  it("rejects the parts of a card", () => {
    for (const c of ["dv3-card-title", "fr-row-date", "dv3-tile-head", "dr-card-body", "ui-statrow", "", null]) {
      expect(hasBlockClass(c), String(c)).toBe(false);
    }
  });
});

describe("chooseSnapIndex", () => {
  it("expands a value only when card scope is explicit", () => {
    const card = { interactive: true, block: true, width: 356, height: 244 };
    expect(chooseSnapIndex(span, [{ ...span, width: 120 }, card], vp)).toBe(-1);
    expect(chooseSnapIndex(span, [{ ...span, width: 120 }, card], vp, { scope: "card" })).toBe(1);
  });
  it("keeps a span inside a plain button", () => {
    const btn = { interactive: true, block: false, width: 120, height: 40 };
    expect(chooseSnapIndex(span, [btn, { interactive: false, block: true, width: 300, height: 200 }], vp)).toBe(-1);
  });
  it("keeps the target when a section (2+ rows) covers most of the screen", () => {
    expect(chooseSnapIndex(span, [{ interactive: true, block: true, width: 1400, height: 800, blocksInside: 5 }], vp)).toBe(-1);
  });
  it("frames the whole measurement card from its numeric span, even taller than 45% on a phone", () => {
    const phone = { width: 390, height: 844 };
    const card = { interactive: false, block: true, width: 370, height: 520, blocksInside: 0 };
    expect(chooseSnapIndex({ ...span, width: 60 }, [{ ...span, width: 120 }, card], phone, { scope: "card" })).toBe(1);
    expect(isTooBigToFrame(card, phone, 390)).toBe(false);
  });
});

describe("K1 frame the row, never the section", () => {
  const phone = { width: 390, height: 844 };
  it("a section taller than 45% of the screen is too big", () => {
    expect(isTooBigToFrame({ width: 1100, height: 520 }, vp, 1100)).toBe(true);
    expect(isTooBigToFrame({ width: 1100, height: 90 }, vp, 1100)).toBe(false);
    expect(isTooBigToFrame({ width: 380, height: 260 }, phone, 390)).toBe(true);
    expect(isTooBigToFrame({ width: 370, height: 72 }, phone, 390)).toBe(false);
  });
  const rows = [
    { text: "Symptômes · Poignet gauche · suivi depuis janvier 2026 · hypothèse · Épaule droite · disparu depuis mai", width: 1100, height: 600 },
    { text: "Épaule droite · disparu depuis mai 2026", width: 1100, height: 72 },
    { text: "Poignet gauche · suivi depuis janvier 2026 · hypothèse", width: 1100, height: 72 },
    { text: "Poignet gauche", width: 160, height: 20 },
    { text: "Poignet droit · ça me lance", width: 1100, height: 72 },
  ];
  it("« poignet gauche » picks the smallest matching row, not the section", () => {
    const i = pickRowInside(rows, [meaningfulWords("symptoms-section"), meaningfulWords("Montre-moi mon poignet gauche")], vp, 1100);
    expect(i).toBe(3);
  });
  it("prefers the row with more matching words", () => {
    const i = pickRowInside(rows.filter((r) => r.height !== 20), [meaningfulWords("et mon poignet gauche ?")], vp, 1100);
    expect(rows.filter((r) => r.height !== 20)[i]!.text).toMatch(/^Poignet gauche/);
  });
  it("target words come before the sentence", () => {
    const i = pickRowInside(rows, [meaningfulWords("épaule"), meaningfulWords("poignet")], vp, 1100);
    expect(rows[i]!.text).toMatch(/^Épaule/);
  });
  it("nothing matches → -1 (frame nothing, found:false)", () => {
    expect(pickRowInside(rows, [meaningfulWords("genou"), meaningfulWords("et le genou alors")], vp, 1100)).toBe(-1);
  });
  it("a tall single card inside a section stays a candidate", () => {
    const phone = { width: 390, height: 844 };
    const cands = [
      { text: "Tension · 128/82 mmHg · 8 mai", width: 370, height: 500, blocksInside: 0 },
      { text: "Poids · 64 kg", width: 370, height: 120, blocksInside: 0 },
    ];
    expect(pickRowInside(cands, [meaningfulWords("Montre ma tension")], phone, 390)).toBe(0);
  });
  it("filler and ids never pick a row", () => {
    expect(meaningfulWords("el-12")).toEqual([]);
    expect(meaningfulWords("Tu peux me montrer mon poignet gauche ?")).toEqual(["poignet", "gauche"]);
  });
});
