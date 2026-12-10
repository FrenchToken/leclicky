// K1: Checks 5 & 6 — tool-call timing (arguments.done, 1 output per call_id, 1 continuation after response.done + all tools)
// and the demo-record disclaimer gating on NEXT_PUBLIC_REAL_RECORD.
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebRealtimeGuide, buildGuideInstructions } from "../src/realtime-guide";
import type { WebOverlayEngine } from "../src/overlay-engine";
import type { WebWhiteboard } from "../src/whiteboard";
import { AsyncTaskManager } from "../src/async-tasks";
const HOST_TOOLS = [{ name: "rdv_action", description: "Fixture host tool", parameters: { type: "object", properties: {} } }];

interface SentEvent {
  type: string;
  item?: { type?: string; call_id?: string; output?: string };
  [key: string]: unknown;
}

function makeFakeDataChannel() {
  const sent: SentEvent[] = [];
  const dc = {
    readyState: "open" as RTCDataChannelState,
    onmessage: null as ((ev: MessageEvent) => void) | null,
    onclose: null as (() => void) | null,
    send(payload: string) {
      sent.push(JSON.parse(payload) as SentEvent);
    },
    close() {
      dc.readyState = "closed";
    },
    receive(ev: Record<string, unknown>) {
      dc.onmessage?.({ data: JSON.stringify(ev) } as MessageEvent);
    },
  };
  return { dc, sent };
}

function makeStubOverlay(): WebOverlayEngine {
  return {
    beginTurn: vi.fn(),
    setDimmed: vi.fn(),
    pauseLinger: vi.fn(),
    startLinger: vi.fn(),
    finishInFlight: vi.fn(),
    setSpeechHint: vi.fn(),
    clear: vi.fn(),
    focusMany: vi.fn(async () => ({ ok: true, found: true, shown: [], missing: [] })),
  } as unknown as WebOverlayEngine;
}

function makeStubWhiteboard(): WebWhiteboard {
  return {
    clear: vi.fn(),
    hide: vi.fn(),
  } as unknown as WebWhiteboard;
}

describe("WebRealtimeGuide — tool timing (Check 5)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("starts first action on arguments.done before response.done, emits 1 output per call_id, then 1 continuation after 500ms second tool", async () => {
    vi.useFakeTimers();
    const events: string[] = [];

    const guide = new WebRealtimeGuide({
      overlay: makeStubOverlay(),
      whiteboard: makeStubWhiteboard(),
      enableVisualCapture: false,
      onExtraTool: async (name, args) => {
        events.push(`start:${name}:${String(args.tag ?? "")}`);
        if (name === "tool_fast") {
          events.push("end:tool_fast");
          return { ok: true, step: 1 };
        }
        if (name === "tool_slow") {
          await new Promise((r) => setTimeout(r, 500));
          events.push("end:tool_slow");
          return { ok: true, step: 2 };
        }
        return null;
      },
    });

    const { dc, sent } = makeFakeDataChannel();
    guide.attachDataChannel(dc);

    // 1. Response starts
    dc.receive({ type: "response.created", response: { id: "resp_1" } });

    // 2. First function call arguments.done — must start BEFORE response.done
    dc.receive({
      type: "response.function_call_arguments.done",
      call_id: "call_1",
      name: "tool_fast",
      arguments: JSON.stringify({ tag: "first" }),
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(events).toEqual(["start:tool_fast:first", "end:tool_fast"]);
    expect(sent.filter((e) => e.type === "conversation.item.create" && e.item?.call_id === "call_1")).toHaveLength(1);
    // Response is still active -> no continuation yet
    expect(sent.filter((e) => e.type === "response.create")).toHaveLength(0);

    // 3. Second function call arguments.done — delayed 500 ms
    dc.receive({
      type: "response.function_call_arguments.done",
      call_id: "call_2",
      name: "tool_slow",
      arguments: JSON.stringify({ tag: "second" }),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toContain("start:tool_slow:second");

    // 4. response.done arrives BEFORE the 500 ms tool completes
    events.push("server:response.done");
    dc.receive({ type: "response.done", response: { id: "resp_1", status: "completed" } });
    await vi.advanceTimersByTimeAsync(0);

    // First tool started before response.done
    expect(events.indexOf("start:tool_fast:first")).toBeLessThan(events.indexOf("server:response.done"));
    // Still waiting for call_2 -> zero response.create so far
    expect(sent.filter((e) => e.type === "response.create")).toHaveLength(0);

    // 5. Advance 499 ms: still waiting
    await vi.advanceTimersByTimeAsync(499);
    expect(sent.filter((e) => e.type === "response.create")).toHaveLength(0);

    // 6. Advance final 1 ms -> call_2 resolves, posts output, then exactly ONE continuation follows
    await vi.advanceTimersByTimeAsync(1);
    expect(events).toContain("end:tool_slow");

    const outputs = sent.filter((e) => e.type === "conversation.item.create" && e.item?.type === "function_call_output");
    expect(outputs.map((o) => o.item?.call_id)).toEqual(["call_1", "call_2"]);

    const continuations = sent.filter((e) => e.type === "response.create");
    expect(continuations).toHaveLength(1);
    // Continuation must come strictly AFTER both outputs
    const lastOutputIdx = sent.findLastIndex((e) => e.item?.type === "function_call_output");
    const contIdx = sent.findIndex((e) => e.type === "response.create");
    expect(contIdx).toBeGreaterThan(lastOutputIdx);
  });

  it("ignores duplicate call_id deliveries (still one output per call_id)", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const guide = new WebRealtimeGuide({
      overlay: makeStubOverlay(),
      whiteboard: makeStubWhiteboard(),
      enableVisualCapture: false,
      onExtraTool: async () => {
        calls += 1;
        return { ok: true };
      },
    });
    const { dc, sent } = makeFakeDataChannel();
    guide.attachDataChannel(dc);

    dc.receive({ type: "response.created", response: { id: "resp_dup" } });
    const ev = { type: "response.function_call_arguments.done", call_id: "call_dup", name: "t", arguments: "{}" };
    dc.receive(ev);
    dc.receive(ev);
    dc.receive({ type: "response.done", response: { id: "resp_dup", status: "completed" } });
    await vi.advanceTimersByTimeAsync(0);

    expect(calls).toBe(1);
    expect(sent.filter((e) => e.item?.call_id === "call_dup")).toHaveLength(1);
    expect(sent.filter((e) => e.type === "response.create")).toHaveLength(1);
  });

  it("does not emit a stale continuation if response.done is cancelled while a tool is still running", async () => {
    vi.useFakeTimers();
    const guide = new WebRealtimeGuide({
      overlay: makeStubOverlay(),
      whiteboard: makeStubWhiteboard(),
      enableVisualCapture: false,
      onExtraTool: async () => {
        await new Promise((r) => setTimeout(r, 500));
        return { ok: true };
      },
    });
    const { dc, sent } = makeFakeDataChannel();
    guide.attachDataChannel(dc);

    dc.receive({ type: "response.created", response: { id: "resp_cancel" } });
    dc.receive({ type: "response.function_call_arguments.done", call_id: "call_c", name: "slow", arguments: "{}" });
    dc.receive({ type: "response.done", response: { id: "resp_cancel", status: "cancelled" } });
    await vi.advanceTimersByTimeAsync(500);

    expect(sent.filter((e) => e.item?.call_id === "call_c")).toHaveLength(1);
    expect(sent.filter((e) => e.type === "response.create")).toHaveLength(0);
  });
});

describe("buildGuideInstructions — demo disclaimer gating (Check 6)", () => {
  const prev = process.env.NEXT_PUBLIC_REAL_RECORD;

  afterEach(() => {
    if (prev === undefined) delete process.env.NEXT_PUBLIC_REAL_RECORD;
    else process.env.NEXT_PUBLIC_REAL_RECORD = prev;
  });

  it("includes « Les données de démonstration sont fictives » when NEXT_PUBLIC_REAL_RECORD is unset or not '1'", () => {
    delete process.env.NEXT_PUBLIC_REAL_RECORD;
    expect(buildGuideInstructions()).toContain("Les données de démonstration sont fictives");

    process.env.NEXT_PUBLIC_REAL_RECORD = "0";
    expect(buildGuideInstructions()).toContain("Les données de démonstration sont fictives");
  });

  it("omits « Les données de démonstration sont fictives » when NEXT_PUBLIC_REAL_RECORD is '1'", () => {
    process.env.NEXT_PUBLIC_REAL_RECORD = "1";
    const prompt = buildGuideInstructions();
    expect(prompt).not.toContain("Les données de démonstration sont fictives");
    expect(prompt).not.toContain("fictives");
  });
});

describe("K1-B chained tool rounds, barge-in, and agentic prompt", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("chains two tool rounds in one user turn with tool_choice auto, then emits ONE spoken response", async () => {
    vi.useFakeTimers();
    const spokenLogs: string[] = [];
    const guide = new WebRealtimeGuide({
      overlay: makeStubOverlay(),
      whiteboard: makeStubWhiteboard(),
      enableVisualCapture: false,
      onLog: (e) => {
        if (e.role === "assistant") spokenLogs.push(e.text);
      },
      onExtraTool: async (name) => ({ ok: true, tool: name }),
    });

    const { dc, sent } = makeFakeDataChannel();
    guide.attachDataChannel(dc);

    // Round 1: model calls tool_1
    dc.receive({ type: "response.created", response: { id: "resp_r1" } });
    dc.receive({
      type: "response.function_call_arguments.done",
      call_id: "call_r1",
      name: "step_one",
      arguments: "{}",
    });
    dc.receive({ type: "response.done", response: { id: "resp_r1", status: "completed" } });
    await vi.advanceTimersByTimeAsync(0);

    // Round 1 finished -> 1 continuation with tool_choice: "auto"
    const contAfterR1 = sent.filter((e) => e.type === "response.create");
    expect(contAfterR1).toHaveLength(1);
    expect((contAfterR1[0] as { response?: { tool_choice?: string } }).response?.tool_choice).toBe("auto");

    // Round 2: model calls tool_2 without asking the user
    dc.receive({ type: "response.created", response: { id: "resp_r2" } });
    dc.receive({
      type: "response.function_call_arguments.done",
      call_id: "call_r2",
      name: "step_two",
      arguments: "{}",
    });
    dc.receive({ type: "response.done", response: { id: "resp_r2", status: "completed" } });
    await vi.advanceTimersByTimeAsync(0);

    // Round 2 finished -> 2nd continuation with tool_choice: "auto"
    const contAfterR2 = sent.filter((e) => e.type === "response.create");
    expect(contAfterR2).toHaveLength(2);
    expect((contAfterR2[1] as { response?: { tool_choice?: string } }).response?.tool_choice).toBe("auto");

    // Final spoken response (no tool call)
    dc.receive({ type: "response.created", response: { id: "resp_final" } });
    dc.receive({ type: "response.audio_transcript.delta", delta: "C’est ouvert sur votre dernier bilan." });
    dc.receive({ type: "output_audio_buffer.started" });
    dc.receive({ type: "response.done", response: { id: "resp_final", status: "completed" } });
    dc.receive({ type: "output_audio_buffer.stopped" });
    await vi.advanceTimersByTimeAsync(0);

    // Still exactly 2 continuations (no extra response.create after speaking) and ONE spoken log
    expect(sent.filter((e) => e.type === "response.create")).toHaveLength(2);
    expect(spokenLogs).toEqual(["C’est ouvert sur votre dernier bilan."]);
  });

  it("stops the chain immediately on user barge-in between rounds", async () => {
    vi.useFakeTimers();
    const guide = new WebRealtimeGuide({
      overlay: makeStubOverlay(),
      whiteboard: makeStubWhiteboard(),
      enableVisualCapture: false,
      onExtraTool: async (name) => {
        if (name === "slow_round_2") {
          await new Promise((r) => setTimeout(r, 300));
        }
        return { ok: true, tool: name };
      },
    });

    const { dc, sent } = makeFakeDataChannel();
    guide.attachDataChannel(dc);

    // Round 1 completes -> continuation 1
    dc.receive({ type: "response.created", response: { id: "resp_b1" } });
    dc.receive({
      type: "response.function_call_arguments.done",
      call_id: "call_b1",
      name: "fast_round_1",
      arguments: "{}",
    });
    dc.receive({ type: "response.done", response: { id: "resp_b1", status: "completed" } });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent.filter((e) => e.type === "response.create")).toHaveLength(1);

    // Round 2 starts a slow tool
    dc.receive({ type: "response.created", response: { id: "resp_b2" } });
    dc.receive({
      type: "response.function_call_arguments.done",
      call_id: "call_b2",
      name: "slow_round_2",
      arguments: "{}",
    });
    await vi.advanceTimersByTimeAsync(50);

    // User barges in before round 2 finishes
    dc.receive({ type: "input_audio_buffer.speech_started" });
    dc.receive({ type: "response.done", response: { id: "resp_b2", status: "completed" } });
    await vi.advanceTimersByTimeAsync(300);

    // The stale tool result and its continuation are both dropped after barge-in.
    expect(sent.filter((e) => e.item?.call_id === "call_b2")).toHaveLength(0);
    expect(sent.filter((e) => e.type === "response.create")).toHaveLength(1);
  });

  it("caps chained tool rounds at 6 per user turn by switching tool_choice to none", async () => {
    vi.useFakeTimers();
    const guide = new WebRealtimeGuide({
      overlay: makeStubOverlay(),
      whiteboard: makeStubWhiteboard(),
      enableVisualCapture: false,
      onExtraTool: async () => ({ ok: true }),
    });

    const { dc, sent } = makeFakeDataChannel();
    guide.attachDataChannel(dc);

    for (let r = 1; r <= 6; r++) {
      dc.receive({ type: "response.created", response: { id: `resp_cap_${r}` } });
      dc.receive({
        type: "response.function_call_arguments.done",
        call_id: `call_cap_${r}`,
        name: "step",
        arguments: "{}",
      });
      dc.receive({ type: "response.done", response: { id: `resp_cap_${r}`, status: "completed" } });
      await vi.advanceTimersByTimeAsync(0);
    }

    const conts = sent.filter((e) => e.type === "response.create") as Array<{
      response?: { tool_choice?: string };
    }>;
    expect(conts).toHaveLength(6);
    expect(conts.slice(0, 5).map((c) => c.response?.tool_choice)).toEqual(["auto", "auto", "auto", "auto", "auto"]);
    expect(conts[5]?.response?.tool_choice).toBe("none");
  });

  it("includes the four agentic French prompt rules in buildGuideInstructions", () => {
    const prompt = buildGuideInstructions();
    expect(prompt).toContain(
      "Quand la demande demande plusieurs actions, fais-les toutes d'un coup avec do_steps, sans demander de confirmation.",
    );
    expect(prompt).toContain(
      "Si le but n'est pas atteint après une action, continue avec l'outil suivant, sans attendre qu'on te le redemande.",
    );
    expect(prompt).toContain(
      "Demande une confirmation seulement avant une action irréversible : envoyer, supprimer, payer, valider un remboursement.",
    );
    expect(prompt).toContain("Parle une seule fois, à la fin, en une phrase.");
  });
});

it("aborts turn tools and clears WebRTC output while the user interrupts", async () => {
  let signal: AbortSignal | undefined;
  const guide = new WebRealtimeGuide({
    overlay: makeStubOverlay(), whiteboard: makeStubWhiteboard(), mode: "hands-free",
    onExtraTool: async (_name, _args, turnSignal) => {
      signal = turnSignal;
      return new Promise((resolve) => signal?.addEventListener("abort", () => resolve({ ok: true }), { once: true }));
    },
  });
  const { dc, sent } = makeFakeDataChannel();
  guide.attachDataChannel(dc);
  dc.receive({ type: "response.created", response: { id: "old-turn" } });
  dc.receive({ type: "output_audio_buffer.started", response_id: "old-turn" });
  dc.receive({ type: "response.function_call_arguments.done", response_id: "old-turn", call_id: "old-call",
    name: "long_task", arguments: "{}" });
  expect(signal?.aborted).toBe(false);
  dc.receive({ type: "input_audio_buffer.speech_started", item_id: "new-speech" });
  expect(signal?.aborted).toBe(true);
  expect(sent.some((event) => event.type === "output_audio_buffer.clear")).toBe(true);
  await Promise.resolve();
  expect(sent.some((event) => event.item?.call_id === "old-call")).toBe(false);
});

describe("hosted clinical routing", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("routes unmatched typed and spoken questions to the durable run without creating a Realtime reply", async () => {
    const runTool = vi.fn(async () => ({ ok: true, runId: "run-1" }));
    const guide = new WebRealtimeGuide({
      overlay: makeStubOverlay(), whiteboard: makeStubWhiteboard(), enableVisualCapture: false,
      adapter: {
        binding: { personId: "synthetic", threadId: "thread-1", sessionGen: 1 },
        signal: new AbortController().signal,
        openSession: async () => ({}),
        captureTargets: () => ({ route: "/", title: "", viewport: { width: 390, height: 844, isMobile: true },
          elements: [], scroll: { x: 0, y: 0 }, cleanHtml: "", capturedAtMs: 0 }),
        runTool,
      },
    });
    vi.spyOn(guide, "isConnected").mockReturnValue(true);
    const { dc, sent } = makeFakeDataChannel();
    guide.attachDataChannel(dc);
    const spoken = "Est-ce que je peux en reprendre un autre ?";
    dc.receive({ type: "input_audio_buffer.speech_started", item_id: "item-1" });
    dc.receive({ type: "conversation.item.input_audio_transcription.completed", item_id: "item-1", transcript: spoken });
    await vi.waitFor(() => expect(runTool).toHaveBeenCalledWith("launch_agent", { prompt: spoken }, expect.any(AbortSignal)));
    const typed = "Ouvre les médicaments et dis-moi combien j’en prends.";
    await guide.sendText(typed);
    expect(runTool).toHaveBeenCalledWith("launch_agent", { prompt: typed }, expect.any(AbortSignal));
    expect(sent.filter((event) => event.type === "response.create")).toEqual([]);
    await guide.sendText("Ouvre les médicaments.");
    expect(sent.filter((event) => event.type === "response.create")).toHaveLength(1);
    guide.disconnect();
  });

  it("dispatches an explicit RDV edit for review and sends clinical questions to verification", async () => {
    const runTool = vi.fn(async () => ({ ok: true, confirmationRequired: true }));
    const guide = new WebRealtimeGuide({
      overlay: makeStubOverlay(), whiteboard: makeStubWhiteboard(), enableVisualCapture: false,
      adapter: {
        binding: { personId: "synthetic", threadId: "thread-1", sessionGen: 1 },
        signal: new AbortController().signal, openSession: async () => ({}), runTool, tools: HOST_TOOLS,
        captureTargets: () => ({ route: "/rendez-vous", title: "", viewport: { width: 390, height: 844, isMobile: true },
          elements: [], scroll: { x: 0, y: 0 }, cleanHtml: "", capturedAtMs: 0 }),
      },
    });
    vi.spyOn(guide, "isConnected").mockReturnValue(true);
    const { dc, sent } = makeFakeDataChannel();
    guide.attachDataChannel(dc);
    dc.receive({ type: "input_audio_buffer.speech_started", item_id: "item-1" });
    dc.receive({ type: "conversation.item.input_audio_transcription.completed", item_id: "item-1",
      transcript: "Ajoute une question à mon prochain rendez-vous : je dois venir à jeun ?" });
    expect(sent.find((event) => event.type === "response.create")?.response).toMatchObject({
      output_modalities: ["text"], tools: expect.arrayContaining([expect.objectContaining({ name: "rdv_action" })]),
    });
    const args = { action: "add_question", target: "visit-1", text: "Je dois venir à jeun ?" };
    dc.receive({ type: "response.created", response: { id: "ui-response" } });
    const call = (callId: string, actionArgs: object) => dc.receive({
      type: "response.function_call_arguments.done", response_id: "ui-response", call_id: callId,
      name: "rdv_action", arguments: JSON.stringify(actionArgs),
    });
    call("unsafe-call", { action: "prepare", target: "visit-1" });
    call("review-call", args);
    expect(runTool).toHaveBeenCalledExactlyOnceWith("rdv_action", args, expect.any(AbortSignal));
    const question = "Ouvre le dernier document et dis-moi si je dois venir à jeun.";
    await guide.sendText(question);
    expect(runTool).toHaveBeenLastCalledWith("launch_agent", { prompt: question }, expect.any(AbortSignal));
    guide.disconnect();
  });

  it("suppresses an interrupted run and plays the current replayed summary verbatim exactly once", async () => {
    const streams = new Map<string, RunStream>();
    class RunStream extends EventTarget {
      constructor(url: string) { super(); streams.set(url, this); }
      close = vi.fn();
    }
    const spoken = vi.fn();
    const cancel = vi.fn();
    class Utterance {
      constructor(readonly text: string) {}
    }
    vi.stubGlobal("window", {
      speechSynthesis: { speak: spoken, cancel },
      SpeechSynthesisUtterance: Utterance,
    });
    vi.stubGlobal("EventSource", RunStream);
    const display = vi.fn();
    const onRunProposal = vi.fn();
    const launch = vi.fn()
      .mockResolvedValueOnce({ ok: true, runId: "run-1" })
      .mockResolvedValueOnce({ ok: true, runId: "run-2" });
    const guide = new WebRealtimeGuide({
      overlay: makeStubOverlay(), whiteboard: makeStubWhiteboard(), enableVisualCapture: false,
      adapter: {
        binding: { personId: "synthetic", threadId: "thread-1", sessionGen: 1 },
        signal: new AbortController().signal,
        openSession: async () => ({}),
        captureTargets: () => ({ route: "/", title: "", viewport: { width: 390, height: 844, isMobile: true },
          elements: [], scroll: { x: 0, y: 0 }, cleanHtml: "", capturedAtMs: 0 }),
        runTool: launch,
        runStreamUrl: (id) => `/test-run/${id}`,
        onRunProposal,
        onVerifiedText: display,
      },
    });
    vi.spyOn(guide, "isConnected").mockReturnValue(true);
    const { dc, sent } = makeFakeDataChannel();
    guide.attachDataChannel(dc);
    await guide.sendText("Que dit le dernier compte rendu ?");
    dc.receive({ type: "input_audio_buffer.speech_started", item_id: "item-2" });
    dc.receive({ type: "input_audio_buffer.speech_stopped", item_id: "item-2" });
    dc.receive({ type: "conversation.item.input_audio_transcription.completed", item_id: "item-2",
      transcript: "Que dit la dernière ordonnance ?" });
    await vi.waitFor(() => expect(streams.has("/test-run/run-2")).toBe(true));
    const emit = (runId: string, type: string, payload: object) =>
      streams.get(`/test-run/${runId}`)!.dispatchEvent(new MessageEvent("run_event", { data: JSON.stringify({
        type, runId, personId: "synthetic", threadId: "thread-1", replayed: true,
        createdAt: new Date().toISOString(), payload,
      }) }));
    emit("run-1", "done", { spokenSummary: "Ancienne réponse." });
    expect(guide.getBackgroundTasks()).toContainEqual(expect.objectContaining({ id: "run-1", status: "completed" }));
    expect(spoken).not.toHaveBeenCalled();
    expect(display).not.toHaveBeenCalled();

    const proposal = { personId: "synthetic", threadId: "thread-1", runId: "run-2", status: "pending",
      kind: "intake", proposalId: "proposal-1", revision: 1 };
    emit("run-2", "proposal", { ...proposal, threadId: "other-thread" });
    expect(onRunProposal).not.toHaveBeenCalled();
    emit("run-2", "proposal", proposal);
    expect(onRunProposal).toHaveBeenCalledExactlyOnceWith(proposal);
    const exact = "  Le document ne mentionne pas de prise de 10 mg.\nAucune dose n’est confirmée.  ";
    emit("run-2", "done", { spokenSummary: exact });
    emit("run-2", "done", { spokenSummary: exact });
    expect(display).toHaveBeenCalledExactlyOnceWith(exact);
    expect(spoken).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: exact }));
    expect(sent.filter((event) => event.type === "response.create")).toEqual([]);
    expect(JSON.stringify(sent)).not.toContain("10 mg");
    dc.receive({ type: "input_audio_buffer.speech_started", item_id: "item-3" });
    expect(cancel).toHaveBeenCalledOnce();
    guide.disconnect();
  });

  it("records unsolicited background replays without announcing them", () => {
    const stream = new EventTarget();
    vi.stubGlobal("EventSource", class {
      addEventListener = stream.addEventListener.bind(stream);
      close() {}
    });
    const onTerminal = vi.fn();
    const manager = new AsyncTaskManager({ onTerminal });
    manager.ensureStream();
    const emit = (id: string, replayed: boolean) => stream.dispatchEvent(new MessageEvent("task", {
      data: JSON.stringify({ id, sessionId: manager.sessionId, status: "completed", replayed }),
    }));
    emit("historical-task", true);
    expect(manager.getTasks()).toContainEqual(expect.objectContaining({ id: "historical-task", status: "completed" }));
    expect(onTerminal).not.toHaveBeenCalled();
    emit("live-task", false);
    expect(onTerminal).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "live-task" }));
    manager.dispose();
  });
});

describe("WebRealtimeGuide — Live Visual Studio v2 (Phase 1 gates)", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function makeVisualWhiteboardStub() {
    let seq = 0;
    const applied: Array<{ cmd: unknown; blockId?: string }> = [];
    const created: Array<{ id: string; title: string; firstFact: string }> = [];
    return {
      applied,
      created,
      wb: {
        clear: vi.fn(),
        hide: vi.fn(),
        close: vi.fn(),
        openInstant: vi.fn(),
        pauseAllPlayback: vi.fn(),
        createPendingVisual: vi.fn((opts: { title: string; firstFact: string }) => {
          const id = `wb_${++seq}`;
          created.push({ id, title: opts.title, firstFact: opts.firstFact });
          return id;
        }),
        commitVisualArtifact: vi.fn(() => true),
        failPendingVisual: vi.fn(() => true),
        removeBlock: vi.fn(() => true),
        apply: vi.fn(async (cmd: unknown, blockId?: string) => {
          applied.push({ cmd, blockId });
          return { ok: true as const, blockId: blockId ?? "wb_1", revision: applied.length };
        }),
        getSnapshot: vi.fn(() => null),
        subscribe: vi.fn(() => () => {}),
        onLifecycle: vi.fn(() => () => {}),
      } as unknown as WebWhiteboard,
    };
  }

  it("deduplicates duplicate response.function_call_arguments.done for same call_id to exactly 1 function_call_output", async () => {
    const { wb } = makeVisualWhiteboardStub();
    const slowFetch = vi.fn(() => new Promise<Response>(() => {}));
    const guide = new WebRealtimeGuide({
      overlay: makeStubOverlay(),
      whiteboard: wb,
      enableVisualCapture: false,
      visualEndpoint: "/api/leclicky/visual",
      visualFetch: slowFetch as unknown as typeof fetch,
    });
    const { dc, sent } = makeFakeDataChannel();
    guide.attachDataChannel(dc);

    const args = JSON.stringify({
      title: "Backprop",
      firstFact: "Output error gives last layer gradient.",
      goal: "Show chain rule",
      prefer: "flow",
    });
    dc.receive({ type: "response.created", response: { id: "r_dup" } });
    dc.receive({ type: "response.function_call_arguments.done", call_id: "c_dup", name: "request_whiteboard_visual", arguments: args });
    dc.receive({ type: "response.function_call_arguments.done", call_id: "c_dup", name: "request_whiteboard_visual", arguments: args });

    await vi.waitFor(() => {
      const outs = sent.filter((e) => e.type === "conversation.item.create" && e.item?.type === "function_call_output");
      expect(outs).toHaveLength(1);
    });
    expect(slowFetch).toHaveBeenCalledTimes(1);
    guide.disconnect();
  });

  it("returns immediate pending ACK despite slow visual HTTP and triggers 1 narration continuation on tool-only turn", async () => {
    const { wb, created } = makeVisualWhiteboardStub();
    let resolveFetch!: (res: Response) => void;
    const slowFetch = vi.fn(() => new Promise<Response>((r) => { resolveFetch = r; }));

    const guide = new WebRealtimeGuide({
      overlay: makeStubOverlay(),
      whiteboard: wb,
      enableVisualCapture: false,
      visualEndpoint: "/api/leclicky/visual",
      visualFetch: slowFetch as unknown as typeof fetch,
    });
    const { dc, sent } = makeFakeDataChannel();
    guide.attachDataChannel(dc);

    dc.receive({ type: "response.created", response: { id: "r_slow" } });
    dc.receive({
      type: "response.function_call_arguments.done",
      call_id: "c_slow",
      name: "request_whiteboard_visual",
      arguments: JSON.stringify({
        title: "Attention",
        firstFact: "Query dotted with Key sets weights.",
        goal: "Explain scaled dot-product attention",
        prefer: "flow",
      }),
    });

    // Immediate pending card and ACK BEFORE fetch resolves
    await vi.waitFor(() => {
      const outs = sent.filter((e) => e.type === "conversation.item.create" && e.item?.type === "function_call_output");
      expect(outs).toHaveLength(1);
      const parsed = JSON.parse(outs[0]!.item!.output!);
      expect(parsed).toMatchObject({ ok: true, status: "pending", blockId: "wb_1", generation: 1 });
    });
    expect(created).toHaveLength(1);
    expect(resolveFetch).toBeTypeOf("function");

    // Tool-only turn ends -> triggers exactly 1 narration continuation
    dc.receive({ type: "response.done", response: { id: "r_slow", status: "completed", output: [] } });
    expect(sent.filter((e) => e.type === "response.create")).toHaveLength(1);

    guide.disconnect();
  });

  it("executes whiteboard_control during speaking without leaving speaking state, clearing audio, or sending extra response.create", async () => {
    const { wb, applied } = makeVisualWhiteboardStub();
    const states: string[] = [];
    const guide = new WebRealtimeGuide({
      overlay: makeStubOverlay(),
      whiteboard: wb,
      enableVisualCapture: false,
      visualEndpoint: "/api/leclicky/visual",
      onState: (s) => states.push(s),
    });
    const { dc, sent } = makeFakeDataChannel();
    guide.attachDataChannel(dc);

    // Put guide into active speaking state
    dc.receive({ type: "response.created", response: { id: "r_speak" } });
    dc.receive({ type: "output_audio_buffer.started" });
    expect(guide.getState()).toBe("speaking");
    states.length = 0;

    // Issue whiteboard_control while speaking
    dc.receive({
      type: "response.function_call_arguments.done",
      call_id: "c_ctrl",
      name: "whiteboard_control",
      arguments: JSON.stringify({ kind: "flow", command: { op: "next" } }),
    });

    await vi.waitFor(() => {
      const outs = sent.filter((e) => e.type === "conversation.item.create" && e.item?.type === "function_call_output");
      expect(outs).toHaveLength(1);
    });

    expect(applied).toHaveLength(1);
    expect(guide.getState()).toBe("speaking");
    expect(states).not.toContain("thinking");
    expect(sent.filter((e) => e.type === "output_audio_buffer.clear")).toHaveLength(0);
    expect(sent.filter((e) => e.type === "response.create")).toHaveLength(0);

    // Response finishes after spoken output -> zero extra continuation
    dc.receive({ type: "response.done", response: { id: "r_speak", status: "completed", output: [] } });
    expect(sent.filter((e) => e.type === "response.create")).toHaveLength(0);

    guide.disconnect();
  });

  it("delivers distinct equal-length visual summaries with identical 140-char prefixes and deduplicates identical keys", () => {
    const { wb } = makeVisualWhiteboardStub();
    const guide = new WebRealtimeGuide({
      overlay: makeStubOverlay(),
      whiteboard: wb,
      enableVisualCapture: false,
      visualEndpoint: "/api/leclicky/visual",
    });
    const { dc, sent } = makeFakeDataChannel();
    guide.attachDataChannel(dc);

    const prefix = "A".repeat(150);
    const s1 = `${prefix} value=10`;
    const s2 = `${prefix} value=20`;
    expect(s1.length).toBe(s2.length);

    expect(guide.publishSilentVisualContext("1:wb_1:1:1", s1)).toBe(true);
    expect(guide.publishSilentVisualContext("1:wb_1:1:1", s1)).toBe(false); // same key deduplicated
    expect(guide.publishSilentVisualContext("1:wb_1:1:2", s2)).toBe(true);  // distinct revision arrives!

    const msgs = sent.filter((e) => e.type === "conversation.item.create");
    expect(msgs).toHaveLength(2);
    expect(sent.filter((e) => e.type === "response.create")).toHaveLength(0);
    guide.disconnect();
  });

  it("excludes VISUAL_DIRECTOR_TOOLS when unconfigured or in adapter mode, and registers them on mode change when visualEndpoint is configured", () => {
    vi.stubGlobal("window", { innerWidth: 1280, innerHeight: 800, scrollX: 0, scrollY: 0, location: { pathname: "/", search: "", hash: "", origin: "http://localhost" } });
    vi.stubGlobal("document", { title: "Test", documentElement: { clientWidth: 1280, clientHeight: 800 }, body: { querySelectorAll: () => [], innerText: "" } });
    const getToolNames = (sent: SentEvent[]): string[] => {
      const upd = sent.find((e) => e.type === "session.update") as { session?: { tools?: Array<{ name: string }> } } | undefined;
      return (upd?.session?.tools ?? []).map((t) => t.name);
    };

    // 1. Unconfigured host (no visualEndpoint)
    const gUnconf = new WebRealtimeGuide({ overlay: makeStubOverlay(), whiteboard: makeStubWhiteboard(), enableVisualCapture: false });
    const c1 = makeFakeDataChannel();
    gUnconf.attachDataChannel(c1.dc);
    gUnconf.setMode("toggle");
    const namesUnconf = getToolNames(c1.sent);
    expect(namesUnconf).not.toContain("request_whiteboard_visual");
    expect(namesUnconf).not.toContain("whiteboard_control");
    gUnconf.disconnect();

    // 2. Adapter mode (even if visualEndpoint is supplied, strict adapter allowlist wins)
    const gAdapt = new WebRealtimeGuide({
      overlay: makeStubOverlay(),
      whiteboard: makeStubWhiteboard(),
      enableVisualCapture: false,
      visualEndpoint: "/api/leclicky/visual",
      adapter: {
        binding: { personId: "p1", threadId: "t1", sessionGen: 1 },
        signal: new AbortController().signal,
        openSession: async () => ({}),
        captureTargets: () => ({
          route: "/", title: "", viewport: { width: 390, height: 844, isMobile: true },
          elements: [], scroll: { x: 0, y: 0 }, cleanHtml: "", capturedAtMs: 0,
        }),
        runTool: async () => ({ ok: true, runId: "r1" }),
        runStreamUrl: (id) => `/runs/${id}`,
        tools: HOST_TOOLS,
      },
    });
    const c2 = makeFakeDataChannel();
    gAdapt.attachDataChannel(c2.dc);
    gAdapt.setMode("toggle");
    const namesAdapt = getToolNames(c2.sent);
    expect(namesAdapt).not.toContain("request_whiteboard_visual");
    expect(namesAdapt).not.toContain("whiteboard_control");
    gAdapt.disconnect();

    // 3. Configured host with visualEndpoint
    const { wb } = makeVisualWhiteboardStub();
    const gConf = new WebRealtimeGuide({
      overlay: makeStubOverlay(),
      whiteboard: wb,
      enableVisualCapture: false,
      visualEndpoint: "/api/leclicky/visual",
    });
    const c3 = makeFakeDataChannel();
    gConf.attachDataChannel(c3.dc);
    gConf.setMode("toggle");
    const namesConf = getToolNames(c3.sent);
    expect(namesConf).toContain("request_whiteboard_visual");
    expect(namesConf).toContain("whiteboard_control");
    gConf.disconnect();
  });
});
