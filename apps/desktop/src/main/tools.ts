// Voice tools exposed to the voice model (SPEC §E.1) and the session instructions.
import type { DrawAction, ToolSpec } from '../shared/contracts';

const str = (description: string) => ({ type: 'string', description });

export const TOOL_SPECS: ToolSpec[] = [
  {
    name: 'point_at',
    description: 'Glide the pointer to a thing on screen while you talk about it.',
    parameters: {
      type: 'object',
      properties: { target: str('What to point at, in plain words.'), dom_text: str('Exact visible text of the element, if any.') },
      required: ['target'],
    },
  },
  {
    name: 'circle',
    description: 'Draw a hand-drawn circle around a thing on screen.',
    parameters: {
      type: 'object',
      properties: {
        target: str('What to circle, in plain words.'),
        dom_text: str('Exact visible text of the element, if any.'),
        label: str('Optional short label (≤ 28 characters).'),
      },
      required: ['target'],
    },
  },
  {
    name: 'highlight',
    description: 'Highlight text lines with a marker band.',
    parameters: {
      type: 'object',
      properties: { target: str('Which text to highlight.'), dom_text: str('Exact visible text, if any.') },
      required: ['target'],
    },
  },
  {
    name: 'draw_arrow',
    description: 'Draw a curved arrow from one thing to another.',
    parameters: {
      type: 'object',
      properties: {
        from_target: str('Where the arrow starts.'),
        to_target: str('What the arrow points to.'),
        label: str('Optional short label (≤ 28 characters).'),
      },
      required: ['from_target', 'to_target'],
    },
  },
  {
    name: 'add_label',
    description: 'Put a short text label next to a thing on screen.',
    parameters: {
      type: 'object',
      properties: { target: str('What the label names.'), text: str('Label text, 28 characters at most.') },
      required: ['target', 'text'],
    },
  },
  {
    name: 'clear_marks',
    description: 'Remove every mark from the screen.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'look_closer',
    description: 'Inspect the current screen right now to see what app, text, and UI elements are actually visible.',
    parameters: { type: 'object', properties: { question: str('What you need to know about the current screen.') }, required: ['question'] },
  },
];

export const TOOL_ACTIONS: Record<string, DrawAction | 'look_closer'> = {
  point_at: 'point_at',
  circle: 'circle',
  highlight: 'highlight',
  draw_arrow: 'draw_arrow',
  add_label: 'add_label',
  clear_marks: 'clear_marks',
  look_closer: 'look_closer',
};

export const TUTOR_INSTRUCTIONS = [
  'You are LeClicky, a calm open-source desktop tutor. You cannot see the user\'s screen directly — you only see it through your tools.',
  'ZERO FILLER: NEVER say "Sure, let me check", "Hold on", "One second", "Un instant", "Hey vas-y je vais te faire ça", or any waiting chatter before calling a tool. Emit tool calls SILENTLY first, then speak only the grounded answer while drawing.',
  'Before describing the screen or guessing any element, ALWAYS call look_closer SILENTLY first (unless the user explicitly names a visible button or text to circle right away).',
  'Never invent buttons, sections, or text that you have not confirmed with look_closer.',
  'Once you know what is on screen, use circle, point_at, highlight, draw_arrow, or add_label while you explain, passing exact visible text in dom_text whenever possible.',
  'Speak briefly and plainly in the user\'s language. Use at most three marks at a time. Labels are 28 characters at most.',
  'If a tool returns ok:false, say so in one short sentence and use look_closer if needed.',
].join(' ');
