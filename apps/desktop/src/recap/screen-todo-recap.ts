// Proactive Screen-to-Todo Digest & One-Shot Vocal Meeting/Session Recap Engine.
// Runs locally at $0 with deterministic heuristics, supports optional pluggable LLM refinement,
// enforces strict secret redaction, and never mutates external systems without explicit approval.

export type AnimatedFlowAccent = 'blue' | 'teal' | 'ember' | 'violet' | 'live';
export type AnimatedFlowLayout = 'horizontal' | 'vertical' | 'radial';

export interface AnimatedFlowNode {
  id: string;
  label: string;
  sublabel?: string;
  badge?: string;
  accent?: AnimatedFlowAccent;
  group?: string;
}

export interface AnimatedFlowEdge {
  from: string;
  to: string;
  label?: string;
  animated?: boolean;
  dashed?: boolean;
}

export interface AnimatedFlowStep {
  highlightNodes: string[];
  caption: string;
}

export interface AnimatedFlowSpec {
  title: string;
  subtitle?: string;
  layout?: AnimatedFlowLayout;
  nodes: AnimatedFlowNode[];
  edges: AnimatedFlowEdge[];
  steps?: AnimatedFlowStep[];
  caption?: string;
}

export interface ScreenObservation {
  appName: string;
  windowTitle: string;
  visibleText: string;
  timestamp: number;
  url?: string;
}

export interface TranscriptTurn {
  speaker: string;
  text: string;
  timestamp: number;
}

export type TodoPriority = 'high' | 'medium' | 'low';
export type TodoStatus = 'proposed' | 'approved' | 'dismissed';

export interface TodoProposal {
  id: string;
  title: string;
  priority: TodoPriority;
  sourceApp: string;
  sourceQuote: string;
  suggestedAction: string;
  dueHint?: string;
  status: TodoStatus;
}

export interface SessionKeyMoment {
  timestamp: number;
  appName: string;
  takeaway: string;
}

export interface SessionRecapInput {
  title?: string;
  startedAt?: number;
  endedAt?: number;
  transcript: TranscriptTurn[];
  observations?: ScreenObservation[];
  language?: 'fr' | 'en';
}

export interface SessionRecap {
  title: string;
  durationLabel: string;
  spokenBrief: string;
  decisions: string[];
  openQuestions: string[];
  todos: TodoProposal[];
  keyMoments: SessionKeyMoment[];
  whiteboardSpec: AnimatedFlowSpec;
  markdownExport: string;
}

export interface TodoRefiner {
  refineTodos(
    candidates: TodoProposal[],
    observations: ScreenObservation[],
  ): Promise<TodoProposal[]>;
}

export interface RecapSynthesizer {
  synthesizeRecap(
    draft: SessionRecap,
    input: SessionRecapInput,
  ): Promise<Partial<SessionRecap>>;
}

export interface SessionRecapEngineOptions {
  todoRefiner?: TodoRefiner;
  recapSynthesizer?: RecapSynthesizer;
}

const PRIORITY_RANK: Record<TodoPriority, number> = {
  high: 0,
  medium: 1,
  low: 2,
};

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'this', 'that', 'from', 'your', 'you', 'can', 'could', 'please',
  'have', 'has', 'was', 'are', 'will', 'need', 'needs', 'before', 'after', 'into', 'about',
  'les', 'des', 'une', 'pour', 'avec', 'dans', 'sur', 'par', 'est', 'sont', 'peux', 'faut',
  'avant', 'apres', 'nous', 'vous', 'mais', 'plus', 'tout', 'tous', 'cette', 'faire',
]);

/**
 * Redacts API keys, bearer tokens, JWTs, cloud credentials, and password/secret assignments.
 */
export function redactSecrets(raw: string): string {
  let s = String(raw ?? '');
  if (!s) return s;

  // Authorization / Bearer headers
  s = s.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}\b/gi, '$1[REDACTED]');
  s = s.replace(/\b(Authorization\s*:\s*(?:Basic|Token|Bearer)\s+)[^\s,;'"\n]+/gi, '$1[REDACTED]');

  // Provider API keys & personal access tokens
  s = s.replace(/\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g, '[REDACTED]');
  s = s.replace(/\b(?:pk|rk)_(?:live|test)_[A-Za-z0-9]{12,}\b/g, '[REDACTED]');
  s = s.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g, '[REDACTED]');
  s = s.replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[REDACTED]');
  s = s.replace(/\bxox[baprs]-[A-Za-z0-9-]{12,}\b/g, '[REDACTED]');
  s = s.replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]');
  s = s.replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[REDACTED]');

  // JWT tokens (3 dot-separated base64url segments starting with eyJ)
  s = s.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]');

  // Key-value secrets (password=..., api_key: ..., token=..., secret=...)
  s = s.replace(
    /\b(password|passwd|pwd|secret|client_secret|api[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key)\b(\s*[:=]\s*)(["']?)[^\s,;'"\n]{3,}\3/gi,
    '$1$2$3[REDACTED]$3',
  );

  return s;
}

function normalizeWhitespace(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

function clipText(s: string, maxLen: number): string {
  const clean = normalizeWhitespace(s);
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function stableId(prefix: string, seed: string): string {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${prefix}_${(h >>> 0).toString(36)}`;
}

function extractEntityKey(text: string): string | null {
  const pr = text.match(/\b(?:pr|pull request|issue|#)\s*#?(\d{2,6})\b/i);
  if (pr) return `ref_${pr[1]}`;
  const jira = text.match(/\b([A-Z]{2,6}-\d{1,5})\b/);
  if (jira) return `ticket_${jira[1]!.toLowerCase()}`;
  return null;
}

function tokenSet(text: string): Set<string> {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9\u00c0-\u024f#\s-]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w));
  return new Set(words);
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const w of a) {
    if (b.has(w)) inter++;
  }
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

function extractDueHint(line: string): string | undefined {
  const patterns: RegExp[] = [
    /\b(?:by|before|due)\s+(?:eod|end of day|today|tomorrow|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday|\d{1,2}(?::\d{2})?\s?(?:am|pm|h\d{0,2})|\d{4}-\d{2}-\d{2}|[A-Z][a-z]{2,8}\s+\d{1,2})/i,
    /\b(?:avant|pour|d['’]ici)\s+(?:ce soir|demain|midi|lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche|\d{1,2}h\d{0,2}|\d{1,2}\/\d{1,2})/i,
    /\b(?:deadline|échéance)\s*[:\-]?\s*([^.;,\n]{3,28})/i,
    /\b(eod|today|tomorrow|asap|urgent|ce soir|demain)\b/i,
  ];
  for (const re of patterns) {
    const m = line.match(re);
    if (m) {
      return clipText((m[1] ?? m[0]).trim(), 32);
    }
  }
  return undefined;
}

interface CandidateMatch {
  title: string;
  priority: TodoPriority;
  suggestedAction: string;
  dueHint?: string;
}

function classifyScreenLine(line: string, obs: ScreenObservation): CandidateMatch | null {
  const clean = normalizeWhitespace(line);
  if (clean.length < 8) return null;

  // Ignore pure passing/healthy status noise
  if (/\b(?:all \d+ checks? passed|0 failed|0 errors|build succeeded|compiled successfully)\b/i.test(clean)) {
    return null;
  }

  const appLower = obs.appName.toLowerCase();
  const dueHint = extractDueHint(clean);

  // 1. Failed CI / Build / Test / Runtime errors
  const isFailure =
    /\b(?:build failed|ci failed|pipeline failed|tests? failed|exit code [1-9]\d*|FAIL\b|TypeError:|ReferenceError:|SyntaxError:|TS\d{4}:|ERR!|AssertionError)\b/.test(
      clean,
    );
  if (isFailure) {
    const testName = clean.match(/FAIL\s+([^\s]+)/)?.[1];
    const title = testName
      ? `Fix failing test ${testName}`
      : `Fix build/CI failure: ${clipText(clean.replace(/^.*?error:\s*/i, ''), 64)}`;
    return {
      title,
      priority: 'high',
      suggestedAction: `Inspect failure in ${obs.appName} (${clipText(obs.windowTitle, 40)}) and run the failing check locally.`,
      dueHint: dueHint ?? 'Now',
    };
  }

  // 2. PR Review requests / Merge conflicts / Approvals
  const isPrReview =
    /\b(?:requested your review|review requested|waiting for your review|needs? review|please review|merge conflict|approve pr|pr\s*#\d+|pull request\s*#\d+)\b/i.test(
      clean,
    );
  if (isPrReview) {
    const prRef = clean.match(/\b(?:pr|pull request)\s*#?(\d+)/i)?.[1] ?? clean.match(/#(\d{2,6})/)?.[1];
    const title = prRef
      ? `Review PR #${prRef}: ${clipText(clean.replace(/.*?(?:pr|pull request)\s*#?\d+\s*[:\-–—]?\s*/i, '') || obs.windowTitle, 56)}`
      : `Review pull request: ${clipText(clean, 60)}`;
    return {
      title: title.replace(/:\s*$/, ''),
      priority: dueHint || /\b(?:urgent|blocking|blocker|today|eod|merge conflict)\b/i.test(clean) ? 'high' : 'medium',
      suggestedAction: `Open ${obs.url ? obs.url : obs.appName} to review diff and leave feedback.`,
      dueHint,
    };
  }

  // 3. Explicit TODO / FIXME / Action items / Unchecked boxes
  const explicitTodo = clean.match(/^(?:[-*]\s*)?(?:\[\s?\]|TODO|FIXME|ACTION(?:\s+ITEM)?)\s*[:\-]?\s*(.+)$/i);
  if (explicitTodo && explicitTodo[1] && explicitTodo[1].trim().length >= 5) {
    const body = clipText(explicitTodo[1], 72);
    const high = Boolean(dueHint && /\b(?:urgent|asap|today|eod|ce soir|demain|tomorrow)\b/i.test(dueHint));
    return {
      title: body,
      priority: high || /FIXME/i.test(clean) ? 'high' : 'medium',
      suggestedAction: `Complete action item captured from ${obs.appName}.`,
      dueHint,
    };
  }

  // 4. Deadlines & direct asks (Slack / Mail / Messaging / Docs)
  const isDeadlineOrAsk =
    Boolean(dueHint) &&
    /\b(?:send|submit|ship|finish|deliver|review|reply|confirm|update|prepare|share|finalize|sign|envoyer|valider|finaliser|répondre|livrer|préparer|relancer|deadline|due|échéance)\b/i.test(
      clean,
    );
  if (isDeadlineOrAsk) {
    const urgent = /\b(?:urgent|asap|eod|today|tonight|ce soir|before \d|avant \d)\b/i.test(clean);
    return {
      title: clipText(clean.replace(/^@[a-z0-9._-]+\s*[:,]?\s*/i, ''), 76),
      priority: urgent ? 'high' : 'medium',
      suggestedAction: `Follow up in ${obs.appName} (${clipText(obs.windowTitle, 38)}).`,
      dueHint,
    };
  }

  // 5. Direct unanswered question or request in chat/email
  const isDirectRequest =
    /\b(?:can you|could you|would you|please\s+(?:check|send|update|fix|confirm|reply|share)|peux[- ]tu|tu peux|pourrais[- ]tu|merci de)\b/i.test(
      clean,
    ) ||
    ((appLower.includes('slack') || appLower.includes('mail') || appLower.includes('teams') || appLower.includes('discord')) &&
      /\?\s*$/.test(clean) &&
      clean.length >= 16);
  if (isDirectRequest) {
    const urgent = Boolean(dueHint) || /\b(?:urgent|asap|blocker|blocked|bloqué)\b/i.test(clean);
    return {
      title: clipText(clean.replace(/^@[a-z0-9._-]+\s*[:,]?\s*/i, ''), 76),
      priority: urgent ? 'high' : 'medium',
      suggestedAction: `Reply or act on request in ${obs.appName}.`,
      dueHint,
    };
  }

  return null;
}

function deduplicateAndRankTodos(candidates: TodoProposal[]): TodoProposal[] {
  const kept: Array<{ proposal: TodoProposal; tokens: Set<string>; entity: string | null }> = [];

  for (const raw of candidates) {
    const proposal: TodoProposal = {
      ...raw,
      title: redactSecrets(normalizeWhitespace(raw.title)),
      sourceQuote: redactSecrets(clipText(raw.sourceQuote, 160)),
      suggestedAction: redactSecrets(normalizeWhitespace(raw.suggestedAction)),
      dueHint: raw.dueHint ? redactSecrets(normalizeWhitespace(raw.dueHint)) : undefined,
      status: 'proposed', // Never auto-approve extracted proposals
    };
    const tokens = tokenSet(`${proposal.title} ${proposal.sourceQuote}`);
    const entity = extractEntityKey(`${proposal.title} ${proposal.sourceQuote}`);

    const dup = kept.find((existing) => {
      if (entity && existing.entity && entity === existing.entity) return true;
      if (existing.proposal.title.toLowerCase() === proposal.title.toLowerCase()) return true;
      return jaccard(existing.tokens, tokens) >= 0.52;
    });

    if (dup) {
      // Merge: keep highest priority, preserve dueHint, prefer more informative title/quote
      if (PRIORITY_RANK[proposal.priority] < PRIORITY_RANK[dup.proposal.priority]) {
        dup.proposal.priority = proposal.priority;
      }
      if (!dup.proposal.dueHint && proposal.dueHint) {
        dup.proposal.dueHint = proposal.dueHint;
      }
      if (proposal.sourceQuote.length > dup.proposal.sourceQuote.length) {
        dup.proposal.sourceQuote = proposal.sourceQuote;
      }
      for (const t of tokens) dup.tokens.add(t);
    } else {
      kept.push({ proposal, tokens, entity });
    }
  }

  return kept
    .map((k) => k.proposal)
    .sort((a, b) => {
      const pDiff = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
      if (pDiff !== 0) return pDiff;
      const dueDiff = (b.dueHint ? 1 : 0) - (a.dueHint ? 1 : 0);
      if (dueDiff !== 0) return dueDiff;
      return a.title.localeCompare(b.title);
    });
}

function formatDurationLabel(startedAt?: number, endedAt?: number, timestamps: number[] = []): string {
  let start = startedAt;
  let end = endedAt;
  const finiteTs = timestamps.filter((t) => Number.isFinite(t));
  if (typeof start !== 'number' && finiteTs.length > 0) start = Math.min(...finiteTs);
  if (typeof end !== 'number' && finiteTs.length > 0) end = Math.max(...finiteTs);

  if (typeof start !== 'number' || typeof end !== 'number' || end <= start) {
    return '< 1 min';
  }
  const totalSec = Math.round((end - start) / 1000);
  if (totalSec < 60) return '< 1 min';
  const totalMin = Math.round(totalSec / 60);
  if (totalMin < 60) return `${totalMin} min`;
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  return mins === 0 ? `${hours} h` : `${hours} h ${String(mins).padStart(2, '0')}`;
}

function extractDecisionsFromTranscript(transcript: TranscriptTurn[]): string[] {
  const decisions: string[] = [];
  const seen = new Set<string>();
  const decisionRe =
    /\b(?:we(?:'ll| will)?\s+(?:go with|use|ship|keep|adopt|move|switch|launch)|decided\s+to|agreed\s+(?:to|on)|let['’]s\s+(?:go with|ship|use|keep|lock|proceed)|final decision|approved|on part sur|on décide|on retient|c['’]est validé|c['’]est acté|décision\s*:)\b/i;

  for (const turn of transcript) {
    const clean = redactSecrets(normalizeWhitespace(turn.text));
    const sentences = clean.split(/(?<=[.!?])\s+/);
    for (const sentence of sentences) {
      if (sentence.length < 12) continue;
      if (!decisionRe.test(sentence)) continue;
      const normalized = sentence.toLowerCase();
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      decisions.push(clipText(sentence, 140));
    }
  }
  return decisions;
}

function extractOpenQuestionsFromTranscript(transcript: TranscriptTurn[]): string[] {
  const openQuestions: string[] = [];
  const seen = new Set<string>();
  const explicitOpenRe =
    /\b(?:open question|still need to check|need to verify|tbd|to be confirmed|not sure (?:yet|whether|if)|question ouverte|à vérifier|à confirmer|pas encore tranché|qui s['’]occupe)\b/i;

  for (let i = 0; i < transcript.length; i++) {
    const turn = transcript[i]!;
    const clean = redactSecrets(normalizeWhitespace(turn.text));
    const sentences = clean.split(/(?<=[.!?])\s+/);

    for (const sentence of sentences) {
      if (sentence.length < 10) continue;
      const isQuestion = sentence.endsWith('?') || explicitOpenRe.test(sentence);
      if (!isQuestion) continue;
      // Skip pure greetings/small-talk questions
      if (/^(?:how are you|can you hear me|ça va|tu m['’]entends|ready)\??$/i.test(sentence.trim())) {
        continue;
      }

      // Check if the immediately following turn explicitly confirms/resolves it
      const nextTurn = transcript[i + 1]?.text ?? '';
      const resolvedByNext =
        !explicitOpenRe.test(sentence) &&
        /^(?:yes|yeah|yep|exact|oui|tout à fait|confirmed|c['’]est bon|already done)\b/i.test(nextTurn.trim());
      if (resolvedByNext) continue;

      const key = sentence.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      openQuestions.push(clipText(sentence, 140));
    }
  }
  return openQuestions;
}

function extractTranscriptTodos(transcript: TranscriptTurn[]): TodoProposal[] {
  const todos: TodoProposal[] = [];
  const actionRe =
    /\b(?:i(?:'ll| will)\s+(?:send|fix|open|create|update|review|share|follow up|prepare|deploy|check|schedule)|we need to|action item|make sure to|don['’]t forget to|je vais\s+(?:envoyer|corriger|ouvrir|créer|mettre à jour|relancer|préparer|vérifier)|il faut\s+(?:envoyer|corriger|vérifier|préparer|relancer|finaliser)|pense à)\b/i;

  for (const turn of transcript) {
    const clean = redactSecrets(normalizeWhitespace(turn.text));
    const sentences = clean.split(/(?<=[.!?])\s+/);
    for (const sentence of sentences) {
      if (sentence.length < 12) continue;
      if (!actionRe.test(sentence)) continue;
      const dueHint = extractDueHint(sentence);
      const urgent = Boolean(dueHint && /\b(?:today|eod|urgent|asap|tonight|ce soir|demain|tomorrow)\b/i.test(dueHint));
      todos.push({
        id: stableId('todo_tr', `${turn.speaker}:${sentence.toLowerCase()}`),
        title: clipText(sentence.replace(/^(?:action item\s*[:\-]?\s*)/i, ''), 80),
        priority: urgent ? 'high' : 'medium',
        sourceApp: `Transcript (${turn.speaker})`,
        sourceQuote: clipText(sentence, 150),
        suggestedAction: `Confirm owner (${turn.speaker}) and track completion.`,
        dueHint,
        status: 'proposed',
      });
    }
  }
  return todos;
}

function buildKeyMoments(
  observations: ScreenObservation[],
  transcript: TranscriptTurn[],
): SessionKeyMoment[] {
  const moments: SessionKeyMoment[] = [];
  const seenApps = new Set<string>();

  for (const obs of observations) {
    const key = `${obs.appName.toLowerCase()}::${obs.windowTitle.toLowerCase()}`;
    if (seenApps.has(key)) continue;
    seenApps.add(key);
    const firstLine = obs.visibleText
      .split(/\r?\n/)
      .map((l) => normalizeWhitespace(l))
      .find((l) => l.length >= 10);
    const takeaway = redactSecrets(
      clipText(firstLine ? `${obs.windowTitle} — ${firstLine}` : obs.windowTitle, 110),
    );
    moments.push({
      timestamp: obs.timestamp,
      appName: obs.appName,
      takeaway,
    });
  }

  if (moments.length === 0 && transcript.length > 0) {
    const first = transcript[0]!;
    moments.push({
      timestamp: first.timestamp,
      appName: 'Session vocale',
      takeaway: redactSecrets(clipText(first.text, 110)),
    });
  }

  return moments.sort((a, b) => a.timestamp - b.timestamp).slice(0, 6);
}

/**
 * Strips conversational filler and caps the spoken brief to at most 4 crisp sentences.
 */
function enforceSpokenBriefBudget(raw: string): string {
  let clean = redactSecrets(normalizeWhitespace(raw));
  clean = clean.replace(
    /^(?:(?:sure|certainly|of course|here(?:'s| is) (?:your|the|a) (?:quick )?(?:recap|summary)|in summary|to summarize|as an ai|bien sûr|voici le récapitulatif|en résumé)[^.!?:]*[:.,!]?\s*)+/i,
    '',
  );
  const sentences = clean
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 4);
  return sentences.join(' ');
}

function buildSpokenBrief(
  title: string,
  durationLabel: string,
  decisions: string[],
  todos: TodoProposal[],
  openQuestions: string[],
  language: 'fr' | 'en',
): string {
  const parts: string[] = [];
  const highCount = todos.filter((t) => t.priority === 'high').length;

  if (language === 'fr') {
    parts.push(`${title} (${durationLabel}) : ${decisions.length} décision(s), ${todos.length} action(s) proposée(s).`);
    if (decisions.length > 0) {
      parts.push(`Décision clé : ${clipText(decisions[0]!, 95)}.`);
    }
    if (todos.length > 0) {
      const top = todos[0]!;
      const due = top.dueHint ? ` (${top.dueHint})` : '';
      parts.push(`Priorité immédiate (${highCount} haute) : ${clipText(top.title, 85)}${due}.`);
    }
    if (openQuestions.length > 0) {
      parts.push(`Point ouvert : ${clipText(openQuestions[0]!, 90)}`);
    }
  } else {
    parts.push(`${title} (${durationLabel}): ${decisions.length} decision(s) and ${todos.length} proposed action(s).`);
    if (decisions.length > 0) {
      parts.push(`Key decision: ${clipText(decisions[0]!, 95)}.`);
    }
    if (todos.length > 0) {
      const top = todos[0]!;
      const due = top.dueHint ? ` (${top.dueHint})` : '';
      parts.push(`Top priority (${highCount} high): ${clipText(top.title, 85)}${due}.`);
    }
    if (openQuestions.length > 0) {
      parts.push(`Open question: ${clipText(openQuestions[0]!, 90)}`);
    }
  }

  return enforceSpokenBriefBudget(parts.join(' '));
}

function buildRecapWhiteboardSpec(
  title: string,
  durationLabel: string,
  decisions: string[],
  todos: TodoProposal[],
  openQuestions: string[],
): AnimatedFlowSpec {
  const nodes: AnimatedFlowNode[] = [
    {
      id: 'session',
      label: clipText(title, 26),
      sublabel: durationLabel,
      badge: 'Session',
      accent: 'blue',
    },
  ];
  const edges: AnimatedFlowEdge[] = [];
  const steps: AnimatedFlowStep[] = [];

  const decisionIds: string[] = [];
  decisions.slice(0, 3).forEach((d, idx) => {
    const id = `dec_${idx + 1}`;
    decisionIds.push(id);
    nodes.push({
      id,
      label: clipText(d, 26),
      badge: `Décision ${idx + 1}`,
      accent: 'teal',
      group: 'Décisions',
    });
    edges.push({ from: 'session', to: id, animated: true });
  });

  const todoIds: string[] = [];
  todos.slice(0, 3).forEach((t, idx) => {
    const id = `todo_${idx + 1}`;
    todoIds.push(id);
    nodes.push({
      id,
      label: clipText(t.title, 26),
      sublabel: t.dueHint ? `${t.sourceApp} · ${t.dueHint}` : t.sourceApp,
      badge: t.priority.toUpperCase(),
      accent: t.priority === 'high' ? 'ember' : 'violet',
      group: 'Actions proposées',
    });
    const sourceId = decisionIds[idx % Math.max(1, decisionIds.length)] ?? 'session';
    edges.push({
      from: sourceId,
      to: id,
      label: t.dueHint ? clipText(t.dueHint, 16) : undefined,
      animated: true,
    });
  });

  const qIds: string[] = [];
  openQuestions.slice(0, 2).forEach((q, idx) => {
    const id = `q_${idx + 1}`;
    qIds.push(id);
    nodes.push({
      id,
      label: clipText(q, 26),
      badge: 'Question',
      accent: 'live',
      group: 'Questions ouvertes',
    });
    edges.push({ from: 'session', to: id, dashed: true, animated: false });
  });

  // Ensure a meaningful diagram even on minimal sessions
  if (nodes.length === 1) {
    nodes.push({
      id: 'status_clear',
      label: 'Aucun blocage ouvert',
      sublabel: 'Session clôturée',
      badge: 'OK',
      accent: 'live',
    });
    edges.push({ from: 'session', to: 'status_clear', animated: true });
  }

  if (decisionIds.length > 0) {
    steps.push({
      highlightNodes: ['session', ...decisionIds],
      caption: `${decisionIds.length} décision(s) actée(s) pendant ${title}.`,
    });
  }
  if (todoIds.length > 0) {
    steps.push({
      highlightNodes: todoIds,
      caption: `${todos.length} action(s) proposée(s) en attente de validation.`,
    });
  }
  if (qIds.length > 0) {
    steps.push({
      highlightNodes: qIds,
      caption: `${openQuestions.length} question(s) ouverte(s) à trancher.`,
    });
  }

  return {
    title: `Recap · ${title}`,
    subtitle: `${durationLabel} · ${decisions.length} décisions · ${todos.length} actions`,
    layout: 'horizontal',
    nodes,
    edges,
    steps: steps.length > 0 ? steps : undefined,
    caption: 'Synthèse interactive générée en un clic (secrets filtrés).',
  };
}

function buildMarkdownExport(recap: Omit<SessionRecap, 'markdownExport'>): string {
  const lines: string[] = [
    `# ${recap.title}`,
    '',
    `- **Duration:** ${recap.durationLabel}`,
    `- **Decisions:** ${recap.decisions.length} · **Proposed Actions:** ${recap.todos.length} · **Open Questions:** ${recap.openQuestions.length}`,
    '',
    '## Spoken Brief',
    '',
    recap.spokenBrief,
    '',
  ];

  lines.push('## Decisions', '');
  if (recap.decisions.length > 0) {
    for (const d of recap.decisions) lines.push(`- ${d}`);
  } else {
    lines.push('- None recorded.');
  }
  lines.push('');

  lines.push('## Proposed Action Items', '');
  if (recap.todos.length > 0) {
    for (const t of recap.todos) {
      const due = t.dueHint ? ` _(due: ${t.dueHint})_` : '';
      lines.push(`- [ ] **[${t.priority.toUpperCase()}]** ${t.title}${due} — _${t.sourceApp}_`);
      lines.push(`  - Quote: "${t.sourceQuote}"`);
      lines.push(`  - Suggested action: ${t.suggestedAction}`);
    }
  } else {
    lines.push('- No action items detected.');
  }
  lines.push('');

  lines.push('## Open Questions', '');
  if (recap.openQuestions.length > 0) {
    for (const q of recap.openQuestions) lines.push(`- ${q}`);
  } else {
    lines.push('- None.');
  }
  lines.push('');

  if (recap.keyMoments.length > 0) {
    lines.push('## Key Moments', '');
    for (const m of recap.keyMoments) {
      const iso = Number.isFinite(m.timestamp) ? new Date(m.timestamp).toISOString().slice(11, 16) : '--:--';
      lines.push(`- \`${iso}\` **${m.appName}** — ${m.takeaway}`);
    }
    lines.push('');
  }

  return redactSecrets(lines.join('\n').trimEnd() + '\n');
}

export class SessionRecapEngine {
  private readonly todoRefiner?: TodoRefiner;
  private readonly recapSynthesizer?: RecapSynthesizer;
  private readonly proposals = new Map<string, TodoProposal>();

  constructor(options: SessionRecapEngineOptions = {}) {
    this.todoRefiner = options.todoRefiner;
    this.recapSynthesizer = options.recapSynthesizer;
  }

  /**
   * Fast $0 synchronous local screen-to-todo extractor with deduplication,
   * priority ranking, and automatic secret redaction.
   */
  extractTodosFromScreenSync(observations: ScreenObservation[]): TodoProposal[] {
    const rawCandidates: TodoProposal[] = [];

    for (const obs of observations) {
      const redactedText = redactSecrets(obs.visibleText ?? '');
      const redactedTitle = redactSecrets(obs.windowTitle ?? '');
      const safeObs: ScreenObservation = {
        ...obs,
        windowTitle: redactedTitle,
        visibleText: redactedText,
      };

      const lines = redactedText
        .split(/\r?\n|(?<=[.!?])\s+/)
        .map((l) => l.trim())
        .filter((l) => l.length >= 8);

      for (const line of lines) {
        const match = classifyScreenLine(line, safeObs);
        if (!match) continue;
        rawCandidates.push({
          id: stableId('todo', `${safeObs.appName}:${match.title.toLowerCase()}`),
          title: match.title,
          priority: match.priority,
          sourceApp: safeObs.appName,
          sourceQuote: clipText(line, 150),
          suggestedAction: match.suggestedAction,
          dueHint: match.dueHint,
          status: 'proposed',
        });
      }
    }

    const deduped = deduplicateAndRankTodos(rawCandidates);
    for (const item of deduped) {
      if (!this.proposals.has(item.id)) {
        this.proposals.set(item.id, { ...item });
      }
    }
    return deduped;
  }

  /**
   * Proactive Screen-to-Todo Digest: runs deterministic local extraction immediately,
   * then optionally passes redacted candidates through a pluggable LLM refiner.
   * Never auto-mutates external systems; all items remain `status: 'proposed'` until approved.
   */
  async extractTodosFromScreen(observations: ScreenObservation[]): Promise<TodoProposal[]> {
    const localTodos = this.extractTodosFromScreenSync(observations);
    if (!this.todoRefiner) return localTodos;

    const redactedObs: ScreenObservation[] = observations.map((o) => ({
      ...o,
      windowTitle: redactSecrets(o.windowTitle),
      visibleText: redactSecrets(o.visibleText),
      url: o.url ? redactSecrets(o.url) : undefined,
    }));

    const refined = await this.todoRefiner.refineTodos(localTodos, redactedObs);
    const safeRefined = deduplicateAndRankTodos(refined);
    for (const item of safeRefined) {
      this.proposals.set(item.id, { ...item, status: 'proposed' });
    }
    return safeRefined;
  }

  approveTodo(id: string): TodoProposal | null {
    const existing = this.proposals.get(id);
    if (!existing) return null;
    const updated: TodoProposal = { ...existing, status: 'approved' };
    this.proposals.set(id, updated);
    return updated;
  }

  dismissTodo(id: string): TodoProposal | null {
    const existing = this.proposals.get(id);
    if (!existing) return null;
    const updated: TodoProposal = { ...existing, status: 'dismissed' };
    this.proposals.set(id, updated);
    return updated;
  }

  getProposals(): TodoProposal[] {
    return Array.from(this.proposals.values()).map((p) => ({ ...p }));
  }

  /**
   * Synchronous one-shot session recap generator.
   */
  generateSessionRecapSync(input: SessionRecapInput): SessionRecap {
    const transcript = (input.transcript ?? []).map((t) => ({
      ...t,
      text: redactSecrets(t.text),
    }));
    const observations = (input.observations ?? []).map((o) => ({
      ...o,
      windowTitle: redactSecrets(o.windowTitle),
      visibleText: redactSecrets(o.visibleText),
      url: o.url ? redactSecrets(o.url) : undefined,
    }));

    const language: 'fr' | 'en' = input.language ?? 'en';
    const title = redactSecrets(
      input.title?.trim() ||
        observations[0]?.windowTitle ||
        (language === 'fr' ? 'Synthèse de session' : 'Session Recap'),
    );

    const allTimestamps = [
      ...transcript.map((t) => t.timestamp),
      ...observations.map((o) => o.timestamp),
    ];
    const durationLabel = formatDurationLabel(input.startedAt, input.endedAt, allTimestamps);

    const decisions = extractDecisionsFromTranscript(transcript);
    const openQuestions = extractOpenQuestionsFromTranscript(transcript);
    const screenTodos = this.extractTodosFromScreenSync(observations);
    const transcriptTodos = extractTranscriptTodos(transcript);
    const todos = deduplicateAndRankTodos([...screenTodos, ...transcriptTodos]);
    for (const item of todos) {
      if (!this.proposals.has(item.id)) this.proposals.set(item.id, { ...item });
    }

    const keyMoments = buildKeyMoments(observations, transcript);
    const spokenBrief = buildSpokenBrief(title, durationLabel, decisions, todos, openQuestions, language);
    const whiteboardSpec = buildRecapWhiteboardSpec(title, durationLabel, decisions, todos, openQuestions);

    const base = {
      title,
      durationLabel,
      spokenBrief,
      decisions,
      openQuestions,
      todos,
      keyMoments,
      whiteboardSpec,
    };

    return {
      ...base,
      markdownExport: buildMarkdownExport(base),
    };
  }

  /**
   * One-shot vocal meeting / interview / session recap generator.
   * Produces spokenBrief (<= 4 sentences, zero filler), decisions, openQuestions,
   * deduplicated proposed TODOs, keyMoments, Whiteboard AnimatedFlowSpec, and Markdown export.
   */
  async generateSessionRecap(input: SessionRecapInput): Promise<SessionRecap> {
    const draft = this.generateSessionRecapSync(input);
    if (!this.recapSynthesizer) return draft;

    const redactedInput: SessionRecapInput = {
      ...input,
      title: input.title ? redactSecrets(input.title) : undefined,
      transcript: (input.transcript ?? []).map((t) => ({ ...t, text: redactSecrets(t.text) })),
      observations: (input.observations ?? []).map((o) => ({
        ...o,
        windowTitle: redactSecrets(o.windowTitle),
        visibleText: redactSecrets(o.visibleText),
      })),
    };

    const patch = await this.recapSynthesizer.synthesizeRecap(draft, redactedInput);
    const mergedTodos = patch.todos ? deduplicateAndRankTodos(patch.todos) : draft.todos;
    const mergedDecisions = (patch.decisions ?? draft.decisions).map((d) => redactSecrets(d));
    const mergedQuestions = (patch.openQuestions ?? draft.openQuestions).map((q) => redactSecrets(q));
    const mergedTitle = redactSecrets(patch.title ?? draft.title);
    const mergedBrief = enforceSpokenBriefBudget(patch.spokenBrief ?? draft.spokenBrief);

    const merged = {
      title: mergedTitle,
      durationLabel: patch.durationLabel ?? draft.durationLabel,
      spokenBrief: mergedBrief,
      decisions: mergedDecisions,
      openQuestions: mergedQuestions,
      todos: mergedTodos,
      keyMoments: (patch.keyMoments ?? draft.keyMoments).map((m) => ({
        ...m,
        takeaway: redactSecrets(m.takeaway),
      })),
      whiteboardSpec:
        patch.whiteboardSpec ??
        buildRecapWhiteboardSpec(
          mergedTitle,
          patch.durationLabel ?? draft.durationLabel,
          mergedDecisions,
          mergedTodos,
          mergedQuestions,
        ),
    };

    return {
      ...merged,
      markdownExport: buildMarkdownExport(merged),
    };
  }
}
