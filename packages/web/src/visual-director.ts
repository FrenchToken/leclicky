// Two-Speed Visual Director: synchronous instant first-fact card + async strong-model visual synthesis,
// strict monotonic generation/epoch cancellation, inline retry, and coalesced silent context publishing.

import {
  validateVisualBrief,
  validateVisualResponse,
  type ControlResult,
  type VisualBrief,
  type VisualCommand,
  type VisualRequest,
  type VisualSnapshot,
} from '@leclicky/core/visual';
import type { WebWhiteboard } from './whiteboard.js';

export type VisualInvalidationReason =
  | 'supersede'
  | 'barge_in'
  | 'toggle_interrupt'
  | 'typed_turn'
  | 'route_change'
  | 'close'
  | 'clear'
  | 'disconnect'
  | 'adapter_abort'
  | 'destroy'
  | 'direct_draw';

export interface VisualDirectorSessionState {
  sessionSeq: number;
  turnToken: number;
  connected: boolean;
}

export interface VisualDirectorOptions {
  whiteboard: WebWhiteboard;
  visualEndpoint: string;
  sessionHeaders?: Record<string, string>;
  fetchImpl?: typeof fetch;
  getSessionState: () => VisualDirectorSessionState;
  /** Publishes silent visual context to the active voice session. Must NEVER trigger response.create. */
  publishSilentVisualContext: (dedupKey: string, text: string) => boolean;
  /** Coalesce window for rapid slider/camera updates (default 120ms). */
  coalesceMs?: number;
}

export interface RequestVisualAck {
  ok: true;
  status: 'pending';
  blockId: string;
  generation: number;
}

export interface RequestVisualError {
  ok: false;
  error: string;
}

interface PendingVisualJob {
  sessionSeq: number;
  turnToken: number;
  generation: number;
  requestId: string;
  blockId: string;
  brief: VisualBrief;
  abortController: AbortController;
  invalidated: boolean;
}

function generateRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `vis_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export function isSameOriginEndpoint(endpoint: string): boolean {
  const trimmed = endpoint.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return true;
  if (typeof window === 'undefined' || !window.location?.origin) return false;
  try {
    const resolved = new URL(trimmed, window.location.origin);
    return resolved.origin === window.location.origin;
  } catch {
    return false;
  }
}

export function formatVisualSnapshotForContext(snapshot: VisualSnapshot): string {
  const { blockId, generation, revision, manifest } = snapshot;
  const header = `Bloc actif ${blockId} (gen=${generation}, rev=${revision}, kind=${manifest.kind})`;
  if (manifest.kind === 'sketch') {
    const beats = manifest.beats.map((b, i) => `[${i}] ${b.id}("${b.title}")`).join(', ');
    return [
      header,
      `Layout dessin: ${manifest.layout}, lignes tableau=${manifest.rowCount}`,
      beats ? `Vignettes (index 0-based): ${beats}` : 'Vignettes: aucune',
      `État: revealedCount=${manifest.revealedCount}, activeIndex=${manifest.activeIndex === null ? 'vue globale' : manifest.activeIndex}, playing=${manifest.playing}`,
    ].join('\n');
  }
  if (manifest.kind === 'flow') {
    const nodes = manifest.nodes.map((n) => `${n.id}("${n.label}")`).join(', ');
    const steps = manifest.steps
      .map((s, i) => `[${i}] ${s.caption} (nodes: ${s.highlightNodes.join(',')})`)
      .join(' | ');
    return [
      header,
      `Nœuds: ${nodes}`,
      steps ? `Étapes (index 0-based): ${steps}` : 'Étapes: aucune',
      `État: activeStep=${manifest.activeStep === null ? 'vue globale' : manifest.activeStep}, playing=${manifest.playing}`,
    ].join('\n');
  }
  if (manifest.kind === '3d') {
    const objs = manifest.objects.map((o) => (o.label ? `${o.id}("${o.label}")` : o.id)).join(', ');
    const presets = manifest.presets.map((p, i) => `[${i}] ${p.label}`).join(', ');
    const cam = manifest.camera;
    return [
      header,
      `Objets 3D: ${objs}`,
      `Presets caméra (index 0-based): ${presets}`,
      `Caméra: yaw=${cam.yaw.toFixed(2)}, pitch=${cam.pitch.toFixed(2)}, zoom=${cam.zoom.toFixed(2)}, autoRotate=${cam.autoRotate}`,
      `Focus: focusedId=${manifest.focusedId ?? 'aucun'}, highlightedIds=[${manifest.highlightedIds.join(',')}]`,
    ].join('\n');
  }
  const ctrls = manifest.controls
    .map((c) =>
      c.kind === 'range'
        ? `${c.id}(range ${c.min}..${c.max} step ${c.step} = ${manifest.values[c.id]})`
        : `${c.id}(toggle = ${manifest.values[c.id]})`,
    )
    .join(', ');
  const steps = manifest.steps.map((cap, i) => `[${i}] ${cap}`).join(' | ');
  return [
    header,
    `Contrôles sandbox: ${ctrls || 'aucun'}`,
    steps ? `Étapes (index 0-based): ${steps}` : 'Étapes: aucune',
    `État: activeStep=${manifest.activeStep === null ? 'aucune' : manifest.activeStep}, highlightedId=${manifest.highlightedId ?? 'aucun'}`,
  ].join('\n');
}

export class VisualDirector {
  private generation = 0;
  private pendingJob: PendingVisualJob | null = null;
  private destroyed = false;
  private readonly unsubVisual: () => void;
  private readonly unsubLifecycle: () => void;
  private lastPublishedKey = '';
  private coalesceTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingSnapshot: { snapshot: VisualSnapshot; sessionSeq: number } | null = null;
  private retainedDisconnectedSnapshot: { snapshot: VisualSnapshot; sessionSeq: number } | null = null;
  private readonly coalesceMs: number;

  constructor(private readonly opts: VisualDirectorOptions) {
    this.coalesceMs = opts.coalesceMs ?? 120;

    this.unsubVisual = opts.whiteboard.subscribe((snapshot) => {
      if (this.destroyed) return;
      this.scheduleSnapshotPublish(snapshot);
    });

    this.unsubLifecycle = opts.whiteboard.onLifecycle((ev) => {
      if (this.destroyed) return;
      if (ev === 'close') this.invalidate('close');
      else if (ev === 'clear') this.invalidate('clear');
      else if (ev === 'destroy') this.invalidate('destroy');
      else if (ev === 'direct-draw') this.invalidate('direct_draw');
    });
  }

  /**
   * Synchronously creates the immediate first-fact pending card, starts async System 2 generation,
   * and returns the immediate pending ACK without waiting for network I/O.
   */
  requestVisual(rawBrief: unknown): RequestVisualAck | RequestVisualError {
    if (this.destroyed) return { ok: false, error: 'VisualDirector destroyed' };
    if (!isSameOriginEndpoint(this.opts.visualEndpoint)) {
      return { ok: false, error: 'visualEndpoint must be same-origin' };
    }
    const validated = validateVisualBrief(rawBrief);
    if (!validated.ok) return { ok: false, error: validated.error };

    // Supersede any existing pending generation (invalidate BEFORE abort)
    this.invalidate('supersede');

    const brief = validated.value;
    const { sessionSeq, turnToken } = this.opts.getSessionState();
    const generation = ++this.generation;
    const requestId = generateRequestId();
    const blockId = this.opts.whiteboard.createPendingVisual({
      title: brief.title,
      firstFact: brief.firstFact,
      generation,
    });

    const job: PendingVisualJob = {
      sessionSeq,
      turnToken,
      generation,
      requestId,
      blockId,
      brief,
      abortController: new AbortController(),
      invalidated: false,
    };
    this.pendingJob = job;

    void this.executeJob(job);

    return {
      ok: true,
      status: 'pending',
      blockId,
      generation,
    };
  }

  /**
   * Applies a live visual control command against the mounted whiteboard.
   */
  async applyControl(command: VisualCommand, blockId?: string): Promise<ControlResult> {
    if (this.destroyed) return { ok: false, code: 'closed' };
    return this.opts.whiteboard.apply(command, blockId);
  }

  /**
   * Flushes any retained live visual snapshot once the voice DataChannel reconnects
   * within the same session ownership.
   */
  flushRetainedContext(): void {
    if (this.destroyed || !this.retainedDisconnectedSnapshot) return;
    const state = this.opts.getSessionState();
    if (!state.connected) return;
    if (this.retainedDisconnectedSnapshot.sessionSeq !== state.sessionSeq) {
      this.retainedDisconnectedSnapshot = null;
      return;
    }
    const snap = this.retainedDisconnectedSnapshot.snapshot;
    this.retainedDisconnectedSnapshot = null;
    this.publishSnapshotNow(snap, state.sessionSeq);
  }

  /**
   * Invalidates the active pending job (always invalidating BEFORE aborting), removes any
   * interrupted pending card silently, and updates playback/context state per reason.
   */
  invalidate(reason: VisualInvalidationReason): void {
    const job = this.pendingJob;
    if (job) {
      // Invalidate BEFORE aborting so even synchronous abort handlers observe invalidated=true
      job.invalidated = true;
      this.pendingJob = null;
      try {
        job.abortController.abort();
      } catch {
        // ignore abort errors
      }
      if (reason !== 'clear') {
        this.opts.whiteboard.removeBlock(job.blockId);
      }
    }

    if (reason === 'barge_in' || reason === 'toggle_interrupt') {
      // Keep completed cards on ordinary barge-in, pause voice-started playback
      this.opts.whiteboard.pauseAllPlayback();
    }

    if (
      reason === 'route_change' ||
      reason === 'disconnect' ||
      reason === 'clear' ||
      reason === 'destroy' ||
      reason === 'adapter_abort'
    ) {
      this.clearPendingContextTimers();
      this.retainedDisconnectedSnapshot = null;
      if (reason === 'route_change' || reason === 'clear' || reason === 'destroy') {
        this.lastPublishedKey = '';
      }
    }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.invalidate('destroy');
    this.destroyed = true;
    this.clearPendingContextTimers();
    this.unsubVisual();
    this.unsubLifecycle();
  }

  private clearPendingContextTimers(): void {
    if (this.coalesceTimer !== null) {
      clearTimeout(this.coalesceTimer);
      this.coalesceTimer = null;
    }
    this.pendingSnapshot = null;
  }

  private isJobCurrent(job: PendingVisualJob): boolean {
    if (this.destroyed || job.invalidated || job.abortController.signal.aborted) return false;
    if (this.pendingJob !== job) return false;
    const state = this.opts.getSessionState();
    if (state.sessionSeq !== job.sessionSeq || state.turnToken !== job.turnToken) return false;
    return true;
  }

  private retryBlock(failedBlockId: string, brief: VisualBrief): void {
    if (this.destroyed) return;
    this.opts.whiteboard.removeBlock(failedBlockId);
    this.requestVisual(brief);
  }

  private async executeJob(job: PendingVisualJob): Promise<void> {
    const fetchFn = this.opts.fetchImpl ?? globalThis.fetch;
    const reqPayload: VisualRequest = {
      version: 1,
      requestId: job.requestId,
      generation: job.generation,
      brief: job.brief,
    };

    try {
      const response = await fetchFn(this.opts.visualEndpoint, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: {
          'Content-Type': 'application/json',
          ...(this.opts.sessionHeaders ?? {}),
        },
        body: JSON.stringify(reqPayload),
        signal: job.abortController.signal,
      });

      if (!this.isJobCurrent(job)) return;

      if (!response.ok) {
        this.handleJobFailure(job, `Erreur génération visuelle (${response.status}).`);
        return;
      }

      let rawJson: unknown;
      try {
        rawJson = await response.json();
      } catch {
        if (!this.isJobCurrent(job)) return;
        this.handleJobFailure(job, 'Réponse visuelle invalide.');
        return;
      }

      if (!this.isJobCurrent(job)) return;

      const validated = validateVisualResponse(rawJson, job.brief.prefer);
      if (!validated.ok) {
        this.handleJobFailure(job, 'Spécification visuelle rejetée.');
        return;
      }

      // Strict correlation check — reject wrong echoed requestId or generation
      if (
        validated.value.requestId !== job.requestId ||
        validated.value.generation !== job.generation
      ) {
        this.handleJobFailure(job, 'Corrélation visuelle incohérente.');
        return;
      }

      if (!this.isJobCurrent(job)) return;

      const capturedSessionSeq = job.sessionSeq;
      const capturedGeneration = job.generation;
      const capturedBlockId = job.blockId;

      try {
        const commitRes = this.opts.whiteboard.commitPendingVisual(
          job.blockId,
          job.generation,
          validated.value.artifact,
          {
            onSandboxReady: () => {
              if (this.destroyed) return;
              const cur = this.opts.getSessionState();
              if (cur.sessionSeq !== capturedSessionSeq) return;
              const snap = this.opts.whiteboard.getSnapshot(capturedBlockId);
              if (!snap || snap.generation !== capturedGeneration) return;
              this.publishSnapshotNow(snap, capturedSessionSeq);
            },
          },
        );
        if (!commitRes.ok) {
          this.handleJobFailure(job, `Impossible d’afficher le visuel (${commitRes.code}).`);
        }
      } catch {
        // Guard against unexpected mount throw: degrade cleanly to retryable failure card
        this.handleJobFailure(job, 'Erreur lors du rendu du visuel.');
      }
    } catch {
      if (!this.isJobCurrent(job)) return;
      this.handleJobFailure(job, 'Connexion interrompue pendant la génération.');
    } finally {
      // Stale finally can release ONLY its own job
      if (this.pendingJob === job) {
        this.pendingJob = null;
      }
    }
  }

  private handleJobFailure(job: PendingVisualJob, message: string): void {
    if (!this.isJobCurrent(job)) return;
    if (this.pendingJob === job) {
      this.pendingJob = null;
    }
    this.opts.whiteboard.failPendingVisual(job.blockId, job.generation, message, () => {
      this.retryBlock(job.blockId, job.brief);
    });
  }

  private scheduleSnapshotPublish(snapshot: VisualSnapshot): void {
    const state = this.opts.getSessionState();
    if (!state.connected) {
      this.retainedDisconnectedSnapshot = { snapshot, sessionSeq: state.sessionSeq };
      return;
    }

    // Immediate publish for first revision (newly committed visual), coalesced for rapid slider/camera updates
    if (snapshot.revision <= 1 && this.coalesceTimer === null) {
      this.publishSnapshotNow(snapshot, state.sessionSeq);
      return;
    }

    this.pendingSnapshot = { snapshot, sessionSeq: state.sessionSeq };
    if (this.coalesceTimer === null) {
      this.coalesceTimer = setTimeout(() => {
        this.coalesceTimer = null;
        const item = this.pendingSnapshot;
        this.pendingSnapshot = null;
        if (!item || this.destroyed) return;
        const cur = this.opts.getSessionState();
        if (!cur.connected) {
          this.retainedDisconnectedSnapshot = item;
          return;
        }
        if (cur.sessionSeq !== item.sessionSeq) return;
        this.publishSnapshotNow(item.snapshot, cur.sessionSeq);
      }, this.coalesceMs);
    }
  }

  private publishSnapshotNow(snapshot: VisualSnapshot, sessionSeq: number): void {
    const dedupKey = `${sessionSeq}:${snapshot.blockId}:${snapshot.generation}:${snapshot.revision}`;
    if (dedupKey === this.lastPublishedKey) return;
    const text = formatVisualSnapshotForContext(snapshot);
    if (this.opts.publishSilentVisualContext(dedupKey, text)) {
      this.lastPublishedKey = dedupKey;
    }
  }
}
