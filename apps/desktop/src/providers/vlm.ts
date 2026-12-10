// VLMGrounderProvider (SPEC §H, D13).
// Supports 'openai-chat' (OpenAI-compatible /chat/completions) and 'anthropic-messages' (/messages).
// Sends the snapshot image as base64 (optionally downscaled via prepareImage), requests strict JSON,
// converts boxes via src/shared/coords using the declared bboxConvention, and rejects invalid boxes.

import type {
  BboxConvention,
  GroundedTarget,
  GroundingRequest,
  GroundingResult,
  VisionGrounder,
} from '../shared/contracts';
import { convertBbox, normBoxToGlobalRect, validateNormBox } from '../shared/coords';
import { ProviderError, createAbortError, isAbortError } from './errors';

export type VlmApiKind = 'openai-chat' | 'anthropic-messages';

export interface PreparedVlmImage {
  data: Buffer;
  mediaType: 'image/png' | 'image/jpeg';
  sizePx: { width: number; height: number };
}

export type PrepareVlmImageFn = (
  png: Buffer,
  sizePx: { width: number; height: number },
) => PreparedVlmImage;

export interface VLMGrounderOptions {
  id?: string;
  api: VlmApiKind;
  baseUrl: string;
  model: string;
  apiKey?: string;
  bboxConvention?: BboxConvention;
  prepareImage?: PrepareVlmImageFn;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

const DEFAULT_ANTHROPIC_VERSION = '2023-06-01';

function buildSystemPrompt(
  convention: BboxConvention,
  imageSizePx: { width: number; height: number },
  task: GroundingRequest['task'],
): string {
  const coordNote =
    convention === 'xyxy-abs-px'
      ? `Coordinates are absolute image pixels [x1, y1, x2, y2] within width=${imageSizePx.width}, height=${imageSizePx.height}.`
      : convention === 'xyxy-rel01'
        ? 'Coordinates are relative floats in [0, 1] as [x1, y1, x2, y2].'
        : convention === 'xywh-norm1000'
          ? 'Coordinates are normalized to 0..1000 as [x, y, width, height].'
          : convention === 'yxyx-norm1000'
            ? 'Coordinates are normalized to 0..1000 as [y1, x1, y2, x2].'
            : 'Coordinates are normalized to 0..1000 as [x1, y1, x2, y2].';

  if (task === 'reason') {
    return [
      'You are the visual eyes of a desktop tutor. Describe what is actually visible on the screen.',
      'Return ONLY a single valid JSON object with no markdown prose:',
      '{"targets":[],"answer":"<concise factual answer citing the active app, headings, and exact visible labels/buttons>"}',
      'Be concrete and factual; never invent elements that are not visible.',
    ].join('\n');
  }

  return [
    'You are a precise screen vision grounder for a desktop tutor.',
    'Return ONLY a single valid JSON object with no markdown prose:',
    '{"targets":[{"label":"<string>","bbox_2d":[a,b,c,d],"confidence":0.9}],"answer":"<optional short text>"}',
    coordNote,
    'Return a tight bounding box around the requested UI element or text.',
    'If the requested target is not visible, return {"targets":[],"answer":"<what is visible instead>"} and NEVER fabricate [0,0,0,0] or guessed corner boxes.',
  ].join('\n');
}

function buildUserPrompt(req: GroundingRequest): string {
  const parts = [`Task: ${req.task}`, `Target: ${req.prompt}`];
  if (req.domText) parts.push(`Visible text hint: ${req.domText}`);
  return parts.join('\n');
}

/** Extracts a JSON object from raw model output, tolerating fenced ```json blocks. */
export function parseStrictJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const tryParse = (s: string): Record<string, unknown> | null => {
    try {
      const v: unknown = JSON.parse(s);
      return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };

  const direct = tryParse(trimmed);
  if (direct) return direct;

  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenceMatch?.[1]) {
    const fenced = tryParse(fenceMatch[1].trim());
    if (fenced) return fenced;
  }

  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return tryParse(trimmed.slice(firstBrace, lastBrace + 1));
  }
  return null;
}

function extractRawBox(entry: Record<string, unknown>): number[] | null {
  const candidate = entry['bbox_2d'] ?? entry['bbox'] ?? entry['box_2d'];
  if (!Array.isArray(candidate) || candidate.length !== 4) return null;
  if (!candidate.every((v) => typeof v === 'number' && Number.isFinite(v))) return null;
  return candidate as number[];
}

export class VLMGrounderProvider implements VisionGrounder {
  readonly id: string;
  readonly bboxConvention: BboxConvention;
  private readonly api: VlmApiKind;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly apiKey?: string;
  private readonly prepareImage?: PrepareVlmImageFn;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  constructor(opts: VLMGrounderOptions) {
    this.id = opts.id ?? 'vlm';
    this.api = opts.api;
    this.baseUrl = opts.baseUrl.replace(/\/$/, '');
    this.model = opts.model;
    this.apiKey = opts.apiKey;
    this.bboxConvention =
      opts.bboxConvention ?? (opts.api === 'anthropic-messages' ? 'xyxy-abs-px' : 'xyxy-norm1000');
    this.prepareImage = opts.prepareImage;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.now = opts.now ?? (() => Date.now());
  }

  async ground(req: GroundingRequest, signal: AbortSignal): Promise<GroundingResult> {
    if (signal.aborted) {
      throw createAbortError('VLM grounding aborted before start');
    }

    const png = req.snapshot.imagePng;
    if (!png || png.length === 0) {
      throw new ProviderError({
        code: 'missing_image',
        providerId: this.id,
        message: 'ContextSnapshot has no imagePng for VLM grounding',
      });
    }

    const startedAt = this.now();
    const prepared: PreparedVlmImage = this.prepareImage
      ? this.prepareImage(png, req.snapshot.frame.imageSizePx)
      : { data: png, mediaType: 'image/png', sizePx: req.snapshot.frame.imageSizePx };
    const base64Image = prepared.data.toString('base64');
    const systemPrompt = buildSystemPrompt(this.bboxConvention, prepared.sizePx, req.task);
    const userPrompt = buildUserPrompt(req);

    const rawText =
      this.api === 'anthropic-messages'
        ? await this.callAnthropic(systemPrompt, userPrompt, base64Image, prepared.mediaType, signal)
        : await this.callOpenAIChat(systemPrompt, userPrompt, base64Image, prepared.mediaType, signal);

    const parsed = parseStrictJsonObject(rawText);
    if (!parsed) {
      throw new ProviderError({
        code: 'parse_error',
        providerId: this.id,
        message: `VLM grounder "${this.id}" returned non-JSON output`,
      });
    }

    const rawTargets = Array.isArray(parsed['targets']) ? parsed['targets'] : [];
    const targets: GroundedTarget[] = [];

    for (const item of rawTargets) {
      if (!item || typeof item !== 'object') continue;
      const entry = item as Record<string, unknown>;
      const rawCoords = extractRawBox(entry);
      if (!rawCoords) continue;

      let normBox;
      try {
        normBox = convertBbox(rawCoords, this.bboxConvention, prepared.sizePx);
      } catch {
        continue;
      }

      const validation = validateNormBox(normBox);
      if (!validation.ok) continue;

      const label =
        typeof entry['label'] === 'string' && entry['label'].trim()
          ? entry['label'].trim()
          : req.prompt;
      const confidence =
        typeof entry['confidence'] === 'number' && Number.isFinite(entry['confidence'])
          ? Math.min(1, Math.max(0, entry['confidence']))
          : undefined;

      targets.push({
        label,
        normBox: validation.box,
        globalRect: normBoxToGlobalRect(validation.box, req.snapshot.frame),
        source: 'vision',
        ...(confidence !== undefined ? { confidence } : {}),
      });
    }

    const answerText = typeof parsed['answer'] === 'string' ? parsed['answer'] : undefined;

    return {
      jobId: req.jobId,
      targets,
      ...(answerText !== undefined ? { answerText } : {}),
      rawModelOutput: rawText,
      latencyMs: Math.max(0, this.now() - startedAt),
      providerId: this.id,
      model: this.model,
    };
  }

  private async callOpenAIChat(
    systemPrompt: string,
    userPrompt: string,
    base64Image: string,
    mediaType: 'image/png' | 'image/jpeg',
    signal: AbortSignal,
  ): Promise<string> {
    const url = `${this.baseUrl}/chat/completions`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (this.apiKey) {
      headers['Authorization'] = `Bearer ${this.apiKey}`;
    }

    const body = {
      model: this.model,
      temperature: 0,
      messages: [
        { role: 'system', content: systemPrompt },
        {
          role: 'user',
          content: [
            { type: 'text', text: userPrompt },
            {
              type: 'image_url',
              image_url: { url: `data:${mediaType};base64,${base64Image}` },
            },
          ],
        },
      ],
    };

    const json = await this.postJson(url, headers, body, signal);
    const choices = (json as Record<string, unknown>)['choices'];
    const first = Array.isArray(choices) ? (choices[0] as Record<string, unknown> | undefined) : undefined;
    const message = first?.['message'] as Record<string, unknown> | undefined;
    const content = message?.['content'];
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content
        .map((part) => (part && typeof part === 'object' && typeof (part as Record<string, unknown>)['text'] === 'string' ? (part as Record<string, unknown>)['text'] : ''))
        .join('');
    }
    throw new ProviderError({
      code: 'parse_error',
      providerId: this.id,
      message: 'OpenAI-compatible chat/completions response missing choices[0].message.content',
    });
  }

  private async callAnthropic(
    systemPrompt: string,
    userPrompt: string,
    base64Image: string,
    mediaType: 'image/png' | 'image/jpeg',
    signal: AbortSignal,
  ): Promise<string> {
    const url = `${this.baseUrl}/messages`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'anthropic-version': DEFAULT_ANTHROPIC_VERSION,
    };
    if (this.apiKey) {
      headers['x-api-key'] = this.apiKey;
    }

    const body = {
      model: this.model,
      max_tokens: 1024,
      system: systemPrompt,
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'image',
              source: {
                type: 'base64',
                media_type: mediaType,
                data: base64Image,
              },
            },
            { type: 'text', text: userPrompt },
          ],
        },
      ],
    };

    const json = await this.postJson(url, headers, body, signal);
    const content = (json as Record<string, unknown>)['content'];
    if (Array.isArray(content)) {
      const textBlock = content.find(
        (b) => b && typeof b === 'object' && (b as Record<string, unknown>)['type'] === 'text',
      ) as Record<string, unknown> | undefined;
      if (typeof textBlock?.['text'] === 'string') return textBlock['text'];
    }
    throw new ProviderError({
      code: 'parse_error',
      providerId: this.id,
      message: 'Anthropic messages response missing text content block',
    });
  }

  private async postJson(
    url: string,
    headers: Record<string, string>,
    body: unknown,
    signal: AbortSignal,
  ): Promise<unknown> {
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      if (signal.aborted || isAbortError(err)) {
        throw createAbortError('VLM grounding request aborted');
      }
      throw new ProviderError({
        code: 'network_error',
        providerId: this.id,
        message: `VLM request to ${url} failed: ${(err as Error).message}`,
        cause: err,
      });
    }

    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new ProviderError({
        code: 'http_error',
        providerId: this.id,
        status: res.status,
        message: `VLM endpoint returned HTTP ${res.status}: ${detail.slice(0, 200)}`,
      });
    }

    try {
      return await res.json();
    } catch (err) {
      throw new ProviderError({
        code: 'parse_error',
        providerId: this.id,
        message: 'VLM endpoint returned invalid JSON',
        cause: err,
      });
    }
  }
}
