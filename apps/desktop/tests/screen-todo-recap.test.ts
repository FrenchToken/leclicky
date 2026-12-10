import { describe, expect, it } from 'vitest';
import { renderAnimatedFlowSvg } from '../../../packages/web/src/animated-diagram';
import {
  redactSecrets,
  SessionRecapEngine,
  type ScreenObservation,
  type TranscriptTurn,
} from '../src/recap/screen-todo-recap';

const fixtureTokens = {
  api: 'sk-proj-' + 'example'.repeat(4),
  bearer: ['eyJ' + 'example'.repeat(2), 'example'.repeat(2), 'unsigned'].join('.'),
  github: 'ghp_' + 'example'.repeat(4),
  slack: 'xoxb-' + '1234567890'.repeat(3),
};

describe('Secret Redaction Guardrail', () => {
  it('redacts API keys, bearer tokens, JWTs, GitHub/Slack tokens, and password fields', () => {
    const raw = [
      `OPENAI_API_KEY=${fixtureTokens.api}`,
      `Authorization: Bearer ${fixtureTokens.bearer}`,
      fixtureTokens.github,
      fixtureTokens.slack,
      'password=MyUltraSecretPass!99',
    ].join('\n');

    const safe = redactSecrets(raw);
    expect(safe).not.toContain(fixtureTokens.api);
    expect(safe).not.toContain(fixtureTokens.bearer);
    expect(safe).not.toContain(fixtureTokens.github);
    expect(safe).not.toContain(fixtureTokens.slack);
    expect(safe).not.toContain('MyUltraSecretPass!99');
    expect(safe).toContain('[REDACTED]');
    expect(safe).toContain('password=[REDACTED]');
  });
});

describe('Proactive Screen-to-Todo Digest (SessionRecapEngine)', () => {
  const baseTs = Date.UTC(2026, 10, 30, 14, 0, 0);

  const observations: ScreenObservation[] = [
    {
      appName: 'Slack',
      windowTitle: '#product-launch — Slack',
      timestamp: baseTs,
      visibleText: [
        '@alex Please send the updated Q4 telemetry deck before 5pm today (deadline).',
        `Also can you review PR #412 before EOD? Token used in staging: ${fixtureTokens.api}`,
      ].join('\n'),
    },
    {
      appName: 'Terminal',
      windowTitle: 'zsh — leclicky',
      timestamp: baseTs + 30_000,
      visibleText: [
        'Running vitest suite...',
        'FAIL tests/unit/auth.test.ts > OAuth token refresh',
        `AssertionError: expected 401 to be 200 (Bearer ${fixtureTokens.bearer})`,
        'Command failed with exit code 1',
      ].join('\n'),
    },
    {
      appName: 'Google Chrome',
      windowTitle: 'Fix OAuth refresh · Pull Request #412 · GitHub',
      url: 'https://github.com/org/repo/pull/412',
      timestamp: baseTs + 60_000,
      visibleText: [
        'sarah requested your review on PR #412: Fix OAuth refresh race condition',
        'All 12 lint checks passed',
      ].join('\n'),
    },
  ];

  it('extracts, deduplicates, ranks by priority, preserves source quotes, redacts secrets, and never auto-approves', async () => {
    const engine = new SessionRecapEngine();
    const todos = await engine.extractTodosFromScreen(observations);

    // Expect at least 3 distinct high-signal items: failing test, Q4 telemetry deadline, PR #412 (deduplicated!)
    expect(todos.length).toBeGreaterThanOrEqual(3);

    // PR #412 appeared in BOTH Slack and GitHub — must be deduplicated into a single proposal!
    const pr412Items = todos.filter((t) => /#412/.test(`${t.title} ${t.sourceQuote}`));
    expect(pr412Items).toHaveLength(1);
    expect(pr412Items[0]!.dueHint).toBeTruthy();

    // Failing test from Terminal must be captured as high priority
    const failItem = todos.find((t) => /auth\.test\.ts|failing test|build\/CI/i.test(t.title));
    expect(failItem).toBeDefined();
    expect(failItem!.priority).toBe('high');
    expect(failItem!.sourceApp).toBe('Terminal');

    // Slack deadline must be captured with dueHint
    const deckItem = todos.find((t) => /telemetry deck/i.test(`${t.title} ${t.sourceQuote}`));
    expect(deckItem).toBeDefined();
    expect(deckItem!.priority).toBe('high');
    expect(deckItem!.dueHint).toBeTruthy();

    // Priority ordering: all high before medium before low
    const order = { high: 0, medium: 1, low: 2 } as const;
    for (let i = 1; i < todos.length; i++) {
      expect(order[todos[i]!.priority]).toBeGreaterThanOrEqual(order[todos[i - 1]!.priority]);
    }

    // Strict non-mutation guardrail: every proposal starts as 'proposed'
    for (const t of todos) {
      expect(t.status).toBe('proposed');
      expect(t.sourceQuote.length).toBeGreaterThan(5);
      expect(t.suggestedAction.length).toBeGreaterThan(5);
      // Zero secret leakage across all fields
      const serialized = JSON.stringify(t);
      expect(serialized).not.toContain(fixtureTokens.api);
      expect(serialized).not.toContain(fixtureTokens.bearer);
    }

    // Explicit approval / dismissal lifecycle
    const approved = engine.approveTodo(todos[0]!.id);
    expect(approved?.status).toBe('approved');
    const dismissed = engine.dismissTodo(todos[1]!.id);
    expect(dismissed?.status).toBe('dismissed');
  });

  it('passes only redacted observations to an optional pluggable todoRefiner', async () => {
    let seenByRefiner = '';
    const engine = new SessionRecapEngine({
      todoRefiner: {
        async refineTodos(candidates, obs) {
          seenByRefiner = JSON.stringify(obs);
          return candidates;
        },
      },
    });

    await engine.extractTodosFromScreen(observations);
    expect(seenByRefiner).not.toContain(fixtureTokens.api);
    expect(seenByRefiner).not.toContain(fixtureTokens.bearer);
    expect(seenByRefiner).toContain('[REDACTED]');
  });
});

describe('One-Shot Vocal Meeting / Session Recap (SessionRecapEngine)', () => {
  const start = Date.UTC(2026, 10, 30, 15, 0, 0);

  const transcript: TranscriptTurn[] = [
    {
      speaker: 'Alex',
      timestamp: start,
      text: 'We reviewed the latency numbers and we decided to ship the zero-dependency 3D canvas engine in v1.',
    },
    {
      speaker: 'Claire',
      timestamp: start + 5 * 60_000,
      text: 'Agreed on using the local deterministic todo extractor first. I will share the benchmark report by Friday.',
    },
    {
      speaker: 'Alex',
      timestamp: start + 11 * 60_000,
      text: 'Open question: should we enable auto-orbit by default on mobile screens? Also password=TopSecret42 should never be logged.',
    },
    {
      speaker: 'Claire',
      timestamp: start + 14 * 60_000,
      text: 'Let’s keep auto-orbit opt-in on touch devices. Who owns the Master Board export webhook?',
    },
  ];

  const observations: ScreenObservation[] = [
    {
      appName: 'VS Code',
      windowTitle: 'scene-3d.ts — leclicky',
      timestamp: start + 2 * 60_000,
      visibleText: 'TODO: Add touch drag-to-orbit support before release tomorrow.',
    },
    {
      appName: 'GitHub',
      windowTitle: 'PR #508: Visual Studio Canvas',
      timestamp: start + 9 * 60_000,
      visibleText: 'alex requested your review on PR #508: Visual Studio Canvas',
    },
  ];

  it('generates a complete one-shot recap with <=4-sentence zero-filler spokenBrief, decisions, openQuestions, todos, valid Whiteboard AnimatedFlowSpec, and Markdown export', async () => {
    const engine = new SessionRecapEngine();
    const recap = await engine.generateSessionRecap({
      title: 'Architecture Review — Visual Studio',
      startedAt: start,
      endedAt: start + 14 * 60_000,
      transcript,
      observations,
      language: 'en',
    });

    expect(recap.title).toBe('Architecture Review — Visual Studio');
    expect(recap.durationLabel).toBe('14 min');

    // Spoken brief: <= 4 sentences, crisp, zero filler
    const sentences = recap.spokenBrief
      .split(/(?<=[.!?])\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
    expect(sentences.length).toBeGreaterThanOrEqual(1);
    expect(sentences.length).toBeLessThanOrEqual(4);
    expect(recap.spokenBrief).not.toMatch(/^(?:sure|certainly|here is|here's|as an ai|in summary|bien sûr|voici)/i);

    // Decisions, open questions, TODOs, key moments
    expect(recap.decisions.length).toBeGreaterThanOrEqual(2);
    expect(recap.openQuestions.length).toBeGreaterThanOrEqual(1);
    expect(recap.todos.length).toBeGreaterThanOrEqual(2);
    expect(recap.todos.every((t) => t.status === 'proposed')).toBe(true);
    expect(recap.keyMoments.length).toBeGreaterThanOrEqual(2);

    // Secret redaction across entire recap
    const fullSerialized = JSON.stringify(recap);
    expect(fullSerialized).not.toContain('TopSecret42');

    // Valid Whiteboard AnimatedFlowSpec that renders cleanly via @leclicky/web
    expect(recap.whiteboardSpec.nodes.length).toBeGreaterThanOrEqual(3);
    expect(recap.whiteboardSpec.edges.length).toBeGreaterThanOrEqual(2);
    const svg = renderAnimatedFlowSvg(recap.whiteboardSpec, { instanceId: 'recap_wb' });
    expect(svg.startsWith('<svg ')).toBe(true);
    expect(svg).toContain('Architecture Review');

    // Clean Markdown export
    expect(recap.markdownExport).toContain('# Architecture Review — Visual Studio');
    expect(recap.markdownExport).toContain('## Spoken Brief');
    expect(recap.markdownExport).toContain('## Decisions');
    expect(recap.markdownExport).toContain('## Proposed Action Items');
    expect(recap.markdownExport).toContain('- [ ] **[');
    expect(recap.markdownExport).toContain('## Open Questions');
    expect(recap.markdownExport).not.toContain('TopSecret42');
  });
});
