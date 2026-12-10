// K1-B: unit tests for do_steps runner (fake router + fake DOM), DOM settle wait, and compact snapshot.
import { afterEach, describe, expect, it, vi } from "vitest";
import { runDoSteps, waitForDomSettle, type DoStep, type DoStepsEnv } from "../src/do-steps";
import { formatCompactSnapshot, type DomSnapshot } from "../src/dom-snapshot";

interface FakeNode {
  id: string;
  tag: string;
  text: string;
  clickable: boolean;
  href?: string;
  disabled?: boolean;
  protected?: boolean;
  parent?: FakeNode;
  children: FakeNode[];
  onClick?: () => void;
}

function makeFakeElement(node: FakeNode): Element {
  const self = {
    id: node.id,
    tagName: node.tag.toUpperCase(),
    textContent: node.text,
    disabled: Boolean(node.disabled),
    matches: () => node.clickable,
    closest: (selector: string) => {
      if (selector === "label") return null;
      for (let p: FakeNode | undefined = node; p; p = p.parent) {
        if (selector.includes("data-guide-protected") ? p.protected : p.clickable) return makeFakeElement(p);
      }
      return null;
    },
    querySelectorAll: () => {
      const walk = (n: FakeNode): FakeNode[] => n.children.flatMap((c) => [c, ...walk(c)]);
      return walk(node)
        .filter((c) => c.clickable)
        .map(makeFakeElement);
    },
    getAttribute: (attr: string) => {
      if (attr === "href") return node.href ?? null;
      if (attr === "aria-disabled") return node.disabled ? "true" : null;
      return null;
    },
    click: () => {
      node.onClick?.();
    },
    scrollIntoView: vi.fn(),
  };
  return self as unknown as Element;
}

function makeFakeApp() {
  let route = "/";
  const listeners = new Set<() => void>();
  let domText = "Accueil";
  let targets = new Map<string, FakeNode>();
  const events: string[] = [];

  const emitMutation = () => {
    for (const cb of listeners) cb();
  };

  const setPage = (nextRoute: string, text: string, pageTargets: Record<string, FakeNode>) => {
    route = nextRoute;
    domText = text;
    targets = new Map(Object.entries(pageTargets));
    emitMutation();
  };

  const makeSnapshot = (): DomSnapshot => ({
    route,
    title: "Carnet",
    viewport: { width: 390, height: 844, isMobile: true },
    scroll: { x: 0, y: 0 },
    elements: Array.from(targets.entries()).map(([k, n]) => ({
      id: n.id || k,
      tag: n.tag,
      label: n.text,
      text: n.text,
      rect: { x: 0, y: 0, width: 300, height: 48 },
      inViewport: true,
      interactive: n.clickable,
      block: !n.clickable,
    })),
    cleanHtml: "",
    capturedAtMs: Date.now(),
  });

  const makeEnv = (overrides: Partial<DoStepsEnv> = {}): DoStepsEnv => ({
    getRoute: () => route,
    navigate: async (to) => {
      events.push(`navigate:${to}`);
      if (to === "/medicaments") {
        // Simulate async Next.js route transition + two DOM render mutations
        setTimeout(() => {
          setPage("/medicaments", "Médicaments — Ibuprofène 400 mg", {
            ibuprofène: {
              id: "med-ibuprofene",
              tag: "div",
              text: "Ibuprofène 400 mg · Soir",
              clickable: false,
              children: [],
            },
          });
        }, 40);
        setTimeout(() => {
          emitMutation();
        }, 90);
        return true;
      }
      if (to === "/documents") {
        setTimeout(() => {
          const span: FakeNode = {
            id: "bilan-title",
            tag: "strong",
            text: "Bilan sanguin complet",
            clickable: false,
            children: [],
          };
          const row: FakeNode = {
            id: "doc-bilan-1",
            tag: "div",
            text: "Bilan sanguin complet · 18 nov.",
            clickable: true,
            children: [span],
            onClick: () => {
              events.push("click-handler:doc-bilan-1");
              setTimeout(() => {
                setPage("/documents", "Aperçu — Bilan sanguin complet · LDL 1,42 g/L", {
                  preview: {
                    id: "documents-preview",
                    tag: "section",
                    text: "Bilan sanguin complet · LDL 1,42 g/L",
                    clickable: false,
                    children: [],
                  },
                });
              }, 30);
            },
          };
          span.parent = row;
          setPage("/documents", "Documents — Bilan sanguin complet", {
            "Bilan sanguin complet": span,
            "doc-bilan-1": row,
          });
        }, 50);
        return true;
      }
      return false;
    },
    resolveTarget: (t) => {
      const node = targets.get(t);
      return node ? makeFakeElement(node) : null;
    },
    pulseClick: (el) => {
      events.push(`pulse:${el.id}`);
    },
    performClick: (el) => {
      events.push(`click:${el.id}`);
      (el as HTMLElement).click();
    },
    focus: async (items) => {
      events.push(`focus:${items.map((x) => x.target).join(",")}`);
      const allFound = items.every((x) => targets.has(x.target));
      if (!allFound) return { ok: true, found: false, shown: [], missing: items.map((x) => x.target) };
      return { ok: true, found: true, shown: items.map((x) => ({ target: x.target })) };
    },
    getPageText: () => domText,
    captureSnapshot: makeSnapshot,
    observeMutations: (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    ...overrides,
  });

  return { makeEnv, events, emitMutation, setPage, getRoute: () => route };
}

describe("K1-B do_steps runner", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("runs steps in order, waits for route change + 150 ms DOM quiet, then resolves click on fresh DOM", async () => {
    vi.useFakeTimers();
    const app = makeFakeApp();
    const env = app.makeEnv();

    const steps: DoStep[] = [
      { navigate: "/documents" },
      { click: "Bilan sanguin complet" },
      { wait_for: "LDL 1,42" },
    ];

    const promise = runDoSteps({ goal: "ouvrir mon dernier bilan", steps }, env);

    // At 49 ms route has not changed yet -> click must NOT have run
    await vi.advanceTimersByTimeAsync(49);
    expect(app.events).toEqual(["navigate:/documents"]);

    // At 50 ms route changes; settle requires 150 ms quiet (until 200 ms)
    await vi.advanceTimersByTimeAsync(100); // t=149 ms
    expect(app.events).toEqual(["navigate:/documents"]);

    // Advance past quiet window + click settle
    await vi.advanceTimersByTimeAsync(400);
    const res = await promise;

    expect(res.ok).toBe(true);
    expect(res.failed).toBeNull();
    expect(res.done).toHaveLength(3);
    // Notice click climbed from `bilan-title` span to nearest clickable `doc-bilan-1`
    expect(app.events).toEqual([
      "navigate:/documents",
      "pulse:doc-bilan-1",
      "click:doc-bilan-1",
      "click-handler:doc-bilan-1",
    ]);
    expect(res.page).toContain("Route: /documents");
    expect(res.page).toContain("documents-preview");
    expect(res.page.length).toBeLessThanOrEqual(1500);
  });

  it("resets the 150 ms quiet timer on late DOM mutations and caps settle wait at 2 s max", async () => {
    vi.useFakeTimers();
    let route = "/";
    const listeners = new Set<() => void>();
    const mutate = () => listeners.forEach((cb) => cb());

    // Part 1: mutation at 100 ms delays settle until 250 ms
    const p1 = waitForDomSettle({
      getRoute: () => route,
      beforeRoute: "/",
      expectRouteChange: true,
      expectedRoute: "/medicaments",
      quietMs: 150,
      maxMs: 2000,
      observeMutations: (cb) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
    });
    let p1Done = false;
    void p1.then(() => {
      p1Done = true;
    });

    await vi.advanceTimersByTimeAsync(40);
    route = "/medicaments";
    mutate();
    await vi.advanceTimersByTimeAsync(100); // t=140 -> 100 ms since change -> mutate again
    mutate();
    await vi.advanceTimersByTimeAsync(100); // t=240 -> only 100 ms quiet since last mutation
    expect(p1Done).toBe(false);
    await vi.advanceTimersByTimeAsync(60); // t=300 -> >150 ms quiet
    const r1 = await p1;
    expect(r1.settled).toBe(true);
    expect(r1.timedOut).toBe(false);
    expect(r1.routeChanged).toBe(true);

    // Part 2: constant mutations cap at 2000 ms max
    const p2 = waitForDomSettle({
      getRoute: () => "/medicaments",
      beforeRoute: "/medicaments",
      expectRouteChange: false,
      quietMs: 150,
      maxMs: 2000,
      observeMutations: (cb) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
    });
    const spam = setInterval(mutate, 50);
    await vi.advanceTimersByTimeAsync(2050);
    clearInterval(spam);
    const r2 = await p2;
    expect(r2.timedOut).toBe(true);
    expect(r2.settled).toBe(false);
  });

  it("stops the chain immediately on failure and reports done + failed + compact page", async () => {
    vi.useFakeTimers();
    const app = makeFakeApp();
    const env = app.makeEnv();

    const steps: DoStep[] = [
      { navigate: "/medicaments" },
      { click: "bouton-inexistant" },
      { focus: ["ibuprofène"] },
    ];

    const promise = runDoSteps({ goal: "tester un échec", steps }, env);
    await vi.advanceTimersByTimeAsync(500);
    const res = await promise;

    expect(res.ok).toBe(false);
    expect(res.done).toHaveLength(1);
    expect(res.done[0]!.step).toEqual({ navigate: "/medicaments" });
    expect(res.failed).not.toBeNull();
    expect(res.failed!.index).toBe(1);
    expect(res.failed!.step).toEqual({ click: "bouton-inexistant" });
    expect(res.failed!.reason).toContain("introuvable");
    // Step 3 (focus) must never have run
    expect(app.events.some((e) => e.startsWith("focus:"))).toBe(false);
    expect(res.page).toContain("Route: /medicaments");
    expect(res.page).toContain("med-ibuprofene");
  });

  it("formatCompactSnapshot keeps route, blocks and clickables within 1500 chars", () => {
    const bigSnap: DomSnapshot = {
      route: "/documents",
      title: "Documents",
      viewport: { width: 1440, height: 900, isMobile: false },
      scroll: { x: 0, y: 0 },
      elements: [
        ...Array.from({ length: 30 }, (_, i) => ({
          id: `doc-card-${i}`,
          tag: "div",
          label: `Bilan ${i}`,
          text: `Bilan sanguin complet numéro ${i} avec de nombreux détails médicaux pour tester la troncature propre`,
          rect: { x: 0, y: i * 60, width: 400, height: 50 },
          inViewport: i < 8,
          interactive: false,
          block: true,
        })),
        ...Array.from({ length: 30 }, (_, i) => ({
          id: `btn-${i}`,
          tag: "button",
          label: `Ouvrir le document numéro ${i} de Camille`,
          text: `Ouvrir ${i}`,
          rect: { x: 0, y: i * 60, width: 120, height: 32 },
          inViewport: i < 8,
          interactive: true,
        })),
      ],
      cleanHtml: "",
      capturedAtMs: Date.now(),
    };

    const compact = formatCompactSnapshot(bigSnap, 1500);
    expect(compact.length).toBeLessThanOrEqual(1500);
    expect(compact).toContain("Route: /documents");
    expect(compact).toContain("Blocs:");
    expect(compact).toContain("doc-card-0");
    expect(compact).toContain("Cliquables:");
    expect(compact).toContain("btn-0");
  });
});


it("blocks a protected clickable ancestor before triggering a click", async () => {
  const app = makeFakeApp();
  const parent: FakeNode = { id: "confirm", tag: "button", text: "Confirmer", clickable: true, protected: true, children: [] };
  const child: FakeNode = { id: "label", tag: "span", text: "Confirmer", clickable: false, parent, children: [] };
  app.setPage("/", "Confirmer", { label: child });
  const result = await runDoSteps({ steps: [{ click: "label" }] }, app.makeEnv({ acknowledgedNavigation: true }));
  expect(result.ok).toBe(false);
  expect(result.failed?.reason).toMatch(/réservée/);
  expect(app.events).toEqual([]);
});

it("continues as soon as an acknowledged navigation resolves", async () => {
  const app = makeFakeApp();
  const env = app.makeEnv({
    acknowledgedNavigation: true,
    navigate: async () => { app.setPage('/documents', 'Document prêt', {}); return true; },
  });
  const result = await runDoSteps({ steps: [{ navigate: "/documents" }, { wait_for: "Document prêt" }] }, env);
  expect(result.ok).toBe(true);
  expect(result.done).toHaveLength(2);
});
