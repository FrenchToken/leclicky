import { afterEach, describe, expect, it } from 'vitest';
import type { ContextSnapshot, GroundingRequest, VoiceEvent } from '../../../src/shared/contracts';
import {
  OpenSourceVLLMProvider,
  ProviderError,
  VLLMOmniVoiceProvider,
  VLMGrounderProvider,
} from '../../../src/providers';
import { start, type MockVllmServerHandle } from '../../fixtures/mock-vllm-server';

function makeSnapshot(): ContextSnapshot {
  return {
    snapshotId: 'snap_vlm',
    frameId: 'frame_vlm',
    capturedAtMs: 2_000,
    mode: 'screen',
    overlayMarksVisible: 0,
    imagePng: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    frame: {
      frameId: 'frame_vlm',
      displayId: 'disp_1',
      captureRectGlobalPt: { x: 200, y: 100, width: 1000, height: 500 },
      imageSizePx: { width: 2000, height: 1000 },
      scaleFactor: 2,
    },
  };
}

function makeRequest(prompt = 'gradient'): GroundingRequest {
  return {
    jobId: 'job_vlm_1',
    epoch: 1,
    task: 'locate',
    prompt,
    snapshot: makeSnapshot(),
  };
}

describe('VLMGrounderProvider & OpenSourceVLLMProvider against mock-vllm-server', () => {
  const servers: MockVllmServerHandle[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.stop();
    }
  });

  it('round-trips Qwen3-VL xyxy-norm1000 boxes through OpenSourceVLLMProvider', async () => {
    const srv = await start({
      port: 0,
      targets: { gradient: [250, 200, 550, 600] },
    });
    servers.push(srv);

    const grounder = new OpenSourceVLLMProvider({ baseUrl: srv.baseUrl });
    expect(grounder.bboxConvention).toBe('xyxy-norm1000');

    const result = await grounder.ground(makeRequest('montre le gradient'), new AbortController().signal);
    expect(result.providerId).toBe('vllm');
    expect(result.targets).toHaveLength(1);
    expect(result.targets[0]?.normBox).toEqual({ x1: 250, y1: 200, x2: 550, y2: 600 });
    // captureRectGlobalPt = { x:200, y:100, width:1000, height:500 }
    expect(result.targets[0]?.globalRect).toEqual({ x: 450, y: 200, width: 300, height: 200 });
    expect(result.targets[0]?.source).toBe('vision');
    expect(srv.requests).toHaveLength(1);
  });

  it('converts xywh-norm1000, yxyx-norm1000, and xyxy-rel01 conventions via VLMGrounderProvider', async () => {
    // xywh-norm1000: [100, 200, 300, 400] -> xyxy [100, 200, 400, 600]
    const srvXywh = await start({ port: 0, targets: { box: [100, 200, 300, 400] } });
    servers.push(srvXywh);
    const gXywh = new VLMGrounderProvider({
      api: 'openai-chat',
      baseUrl: srvXywh.baseUrl,
      model: 'test-vlm',
      bboxConvention: 'xywh-norm1000',
    });
    const r1 = await gXywh.ground(makeRequest('box'), new AbortController().signal);
    expect(r1.targets[0]?.normBox).toEqual({ x1: 100, y1: 200, x2: 400, y2: 600 });

    // yxyx-norm1000: [200, 100, 600, 400] -> xyxy [100, 200, 400, 600]
    const srvYxyx = await start({ port: 0, targets: { box: [200, 100, 600, 400] } });
    servers.push(srvYxyx);
    const gYxyx = new VLMGrounderProvider({
      api: 'openai-chat',
      baseUrl: srvYxyx.baseUrl,
      model: 'test-vlm',
      bboxConvention: 'yxyx-norm1000',
    });
    const r2 = await gYxyx.ground(makeRequest('box'), new AbortController().signal);
    expect(r2.targets[0]?.normBox).toEqual({ x1: 100, y1: 200, x2: 400, y2: 600 });

    // xyxy-rel01: [0.1, 0.2, 0.4, 0.6] -> xyxy [100, 200, 400, 600]
    const srvRel = await start({ port: 0, targets: { box: [0.1, 0.2, 0.4, 0.6] } });
    servers.push(srvRel);
    const gRel = new VLMGrounderProvider({
      api: 'openai-chat',
      baseUrl: srvRel.baseUrl,
      model: 'test-vlm',
      bboxConvention: 'xyxy-rel01',
    });
    const r3 = await gRel.ground(makeRequest('box'), new AbortController().signal);
    expect(r3.targets[0]?.normBox).toEqual({ x1: 100, y1: 200, x2: 400, y2: 600 });
  });

  it('supports anthropic-messages API with xyxy-abs-px conversion', async () => {
    let seenHeaders: Headers | null = null;
    const fakeFetch: typeof fetch = async (_url, init) => {
      seenHeaders = new Headers(init?.headers);
      return new Response(
        JSON.stringify({
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                targets: [{ label: 'button', bbox_2d: [400, 200, 1000, 500] }],
                answer: 'Found button',
              }),
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const grounder = new VLMGrounderProvider({
      api: 'anthropic-messages',
      baseUrl: 'https://api.anthropic.com/v1',
      model: 'claude-sonnet',
      apiKey: 'sk-ant-test-1234',
      fetchImpl: fakeFetch,
    });
    expect(grounder.bboxConvention).toBe('xyxy-abs-px');

    const res = await grounder.ground(makeRequest('button'), new AbortController().signal);
    expect(seenHeaders!.get('x-api-key')).toBe('sk-ant-test-1234');
    // imageSizePx is 2000x1000, so [400,200,1000,500] px -> norm [200,200,500,500]
    expect(res.targets[0]?.normBox).toEqual({ x1: 200, y1: 200, x2: 500, y2: 500 });
    expect(res.answerText).toBe('Found button');
  });

  it('scales xyxy-abs-px coordinates using prepareImage dimensions and mediaType', async () => {
    let seenMediaType = '';
    let seenSystem = '';
    const fakeFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      seenSystem = String(body['system'] ?? '');
      const messages = body['messages'] as Array<{ content: Array<{ source?: { media_type?: string } }> }>;
      seenMediaType = messages[0]?.content[0]?.source?.media_type ?? '';
      return new Response(
        JSON.stringify({
          content: [{ type: 'text', text: JSON.stringify({ targets: [{ label: 'btn', bbox_2d: [500, 250, 750, 500] }] }) }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const grounder = new VLMGrounderProvider({
      id: 'anthropic-vlm',
      api: 'anthropic-messages',
      baseUrl: 'https://api.anthropic.com/v1',
      model: 'claude-sonnet-5-5',
      apiKey: 'sk-ant-test-1234',
      prepareImage: () => ({ data: Buffer.from([0xff, 0xd8, 0xff]), mediaType: 'image/jpeg', sizePx: { width: 1000, height: 500 } }),
      fetchImpl: fakeFetch,
    });

    const res = await grounder.ground(makeRequest('btn'), new AbortController().signal);
    expect(seenMediaType).toBe('image/jpeg');
    expect(seenSystem).toContain('width=1000, height=500');
    // [500,250,750,500] in 1000x500 -> norm [500,500,750,1000] -> GlobalRect on {x:200,y:100,w:1000,h:500} = {x:700,y:350,w:250,h:250}
    expect(res.targets[0]?.normBox).toEqual({ x1: 500, y1: 500, x2: 750, y2: 1000 });
    expect(res.targets[0]?.globalRect).toEqual({ x: 700, y: 350, width: 250, height: 250 });
  });

  it('rejects inverted and oversized (>90%) boxes without crashing', async () => {
    const srv = await start({
      port: 0,
      customHandler: () => ({
        content: JSON.stringify({
          targets: [
            { label: 'inverted', bbox_2d: [500, 500, 200, 200] },
            { label: 'too-big', bbox_2d: [0, 0, 990, 990] },
            { label: 'valid', bbox_2d: [100, 100, 250, 250] },
          ],
        }),
      }),
    });
    servers.push(srv);

    const grounder = new OpenSourceVLLMProvider({ baseUrl: srv.baseUrl });
    const res = await grounder.ground(makeRequest('any'), new AbortController().signal);
    expect(res.targets).toHaveLength(1);
    expect(res.targets[0]?.label).toBe('valid');
  });

  it('returns typed ProviderError on HTTP failure or malformed JSON and AbortError on abort', async () => {
    const srv = await start({
      port: 0,
      customHandler: () => ({ status: 503, rawBody: JSON.stringify({ error: 'busy' }) }),
    });
    servers.push(srv);

    const grounder = new OpenSourceVLLMProvider({ baseUrl: srv.baseUrl });
    await expect(grounder.ground(makeRequest(), new AbortController().signal)).rejects.toMatchObject({
      name: 'ProviderError',
      code: 'http_error',
      status: 503,
    });

    const aborted = new AbortController();
    aborted.abort();
    await expect(grounder.ground(makeRequest(), aborted.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });

    const noImageReq = makeRequest();
    delete noImageReq.snapshot.imagePng;
    await expect(grounder.ground(noImageReq, new AbortController().signal)).rejects.toBeInstanceOf(
      ProviderError,
    );
  });

  it('runs VLLMOmniVoiceProvider half-duplex text skeleton against mock server', async () => {
    const srv = await start({
      port: 0,
      customHandler: () => ({ content: 'Bonjour depuis Qwen-Omni.' }),
    });
    servers.push(srv);

    const voice = new VLLMOmniVoiceProvider({ baseUrl: srv.baseUrl });
    expect(voice.capabilities.duplex).toBe(false);
    const events: VoiceEvent[] = [];
    voice.onEvent((e) => events.push(e));

    await voice.connect({ model: 'Qwen/Qwen3-Omni-30B-A3B-Instruct', instructions: '', mode: 'toggle', tools: [] });
    await voice.sendText('Explique softmax');

    expect(events.map((e) => e.type)).toEqual([
      'session.ready',
      'user.transcript',
      'assistant.audio_started',
      'assistant.text_delta',
      'assistant.audio_done',
      'assistant.response_done',
    ]);
    const delta = events.find((e) => e.type === 'assistant.text_delta');
    expect(delta?.type === 'assistant.text_delta' && delta.delta).toBe('Bonjour depuis Qwen-Omni.');
  });
});
