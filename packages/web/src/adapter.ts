import type { ToolSpec } from '@leclicky/core/contracts';
import type { LeClickyProposal } from '@leclicky/core/types';
import type { DomSnapshot, ViewportRect } from './dom-snapshot.js';

export interface GuideSessionBinding {
  readonly sessionGen: number;
  readonly personId: string;
  readonly threadId: string;
}

export function bindGuideSession(sessionGen: number, personId: string, threadId: string): GuideSessionBinding {
  return Object.freeze({ sessionGen, personId, threadId });
}

export function matchesGuideSession(a: GuideSessionBinding, b: GuideSessionBinding): boolean {
  return a.sessionGen === b.sessionGen && a.personId === b.personId && a.threadId === b.threadId;
}

export interface GuideSelection extends GuideSessionBinding {
  readonly selectionId: string;
  readonly targetIds: string[];
  readonly matchedText: string[];
  readonly imageUrl?: string;
}

export interface SuperClickyHostAdapter<TProposal extends LeClickyProposal = LeClickyProposal> {
  readonly binding: GuideSessionBinding;
  readonly signal: AbortSignal;
  readonly tools?: ToolSpec[];
  openSession(request: { voice?: string; binding: GuideSessionBinding; signal: AbortSignal }): Promise<Record<string, unknown>>;
  getRoute?(): string;
  instructions?(snapshot: DomSnapshot, memoryBrief: string): string;
  navigate?(target: string, signal: AbortSignal): Promise<boolean>;
  runTool?(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown> | null>;
  resolveTarget?(target: string): Element | null;
  captureTargets?(): DomSnapshot;
  runStreamUrl?(runId: string): string;
  onRunProposal?(proposal: TProposal): void;
  onVerifiedText?(text: string): void;
  setPenMode?(enabled: boolean): void;
  captureCrop?(rect: ViewportRect, signal: AbortSignal): Promise<string | undefined>;
  onSelection?(selection: GuideSelection): void;
  clearDrawings?(): void;
}

export type LeClickyHostAdapter<TProposal extends LeClickyProposal = LeClickyProposal> = SuperClickyHostAdapter<TProposal>;
