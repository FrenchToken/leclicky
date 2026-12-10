import { afterEach, describe, expect, it, vi } from 'vitest';
import { bindGuideSession, matchesGuideSession } from '../src/adapter';
import { RealtimeCropChannel } from '../src/crop-channel';
import { resolveTextRangeRects } from '../src/dom-snapshot';
import { polygonHitsRect, UserDraw } from '../src/user-draw';

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it('uses exact Range offsets for a repeated substring and keeps wrapped rectangles separate', () => {
  const parentElement = { tagName: 'SPAN', hasAttribute: () => false, closest: () => null };
  const node = { textContent: '120 mmHg puis 120 mmHg', parentElement };
  const range = {
    setStart: vi.fn(), setEnd: vi.fn(),
    getClientRects: () => [
      { left: 80, top: 20, width: 18, height: 10 },
      { left: 4, top: 32, width: 24, height: 10 },
    ],
  };
  const createTreeWalker = () => {
    const nextNode = vi.fn().mockReturnValueOnce(node).mockReturnValue(null);
    return { nextNode };
  };
  const el = { ownerDocument: { createTreeWalker, createRange: () => range } } as unknown as Element;
  expect(resolveTextRangeRects(el, '120 mmHg', 1)).toEqual([
    { x: 80, y: 20, width: 18, height: 10 }, { x: 4, y: 32, width: 24, height: 10 },
  ]);
  expect(range.setStart).toHaveBeenCalledWith(node, 14);
  expect(range.setEnd).toHaveBeenCalledWith(node, 22);
  expect(resolveTextRangeRects(el, '120 mmHg', 2)).toEqual([]);
});

it('tests the actual polygon including segment crossings and concave cutouts', () => {
  const lasso = [{ x: 0, y: 0 }, { x: 40, y: 0 }, { x: 0, y: 40 }];
  expect(polygonHitsRect(lasso, { x: 27, y: 29, width: 4, height: 4 })).toBe(false);
  expect(polygonHitsRect(lasso, { x: 9, y: 9, width: 4, height: 4 })).toBe(true);
  expect(polygonHitsRect(lasso, { x: 18, y: 19, width: 6, height: 6 })).toBe(true);
});

it('captures one pointer and clears cancellation before accepting fresh ink', () => {
  vi.stubGlobal('window', new EventTarget());
  let pointer: number | null = null;
  const canvas = Object.assign(new EventTarget(), {
    style: {}, width: 0, height: 0, getContext: () => null,
    getBoundingClientRect: () => ({ width: 100, height: 100, left: 0, top: 0 }),
    setPointerCapture: vi.fn((value: number) => { pointer = value; }),
    releasePointerCapture: vi.fn(() => { pointer = null; }),
    hasPointerCapture: (value: number) => pointer === value,
  });
  const stroke = vi.fn();
  const pen = new UserDraw(canvas as unknown as HTMLCanvasElement, stroke);
  const event = (type: string, pointerId: number) => canvas.dispatchEvent(Object.assign(new Event(type),
    { pointerId, button: 0, clientX: 10, clientY: 10 }));
  expect(canvas.style).toMatchObject({ pointerEvents: 'none', touchAction: 'auto' });
  event('pointerdown', 1);
  expect(canvas.setPointerCapture).not.toHaveBeenCalled();
  pen.setPenMode(true);
  event('pointerdown', 1);
  event('pointerdown', 2);
  event('pointercancel', 1);
  event('pointerup', 1);
  expect(stroke).not.toHaveBeenCalled();
  event('pointerdown', 2);
  event('lostpointercapture', 2);
  event('pointerup', 2);
  expect(stroke).not.toHaveBeenCalled();
  event('pointerdown', 3);
  event('pointerup', 3);
  expect(stroke).toHaveBeenCalledOnce();
  expect(canvas.releasePointerCapture).toHaveBeenCalledTimes(3);
  pen.destroy();
  expect(canvas.style).toMatchObject({ pointerEvents: 'none', touchAction: 'auto' });
});

describe('Realtime crop channel', () => {
  const binding = bindGuideSession(1, 'person-a', 'thread-a');
  const selection = { ...binding, selectionId: 'sel_test', targetIds: ['one'], matchedText: ['Sélection'],
    imageUrl: 'data:image/jpeg;base64,AA==' };

  it('keeps immutable binding and drops a crop after subject rotation', async () => {
    expect(Object.isFrozen(binding)).toBe(true);
    expect(matchesGuideSession(binding, bindGuideSession(2, 'person-b', 'thread-b'))).toBe(false);
    expect(matchesGuideSession(binding, bindGuideSession(2, binding.personId, binding.threadId))).toBe(false);
    const ctrl = new AbortController();
    const send = vi.fn();
    const crops = new RealtimeCropChannel();
    const result = crops.submit({ readyState: 'open', send }, selection, undefined, ctrl.signal);
    ctrl.abort();
    crops.receive({ type: 'conversation.item.done', item: { id: selection.selectionId } });
    expect(await result).toBe(false);
    expect(send).toHaveBeenCalledOnce();
  });

  it.each(['conversation.item.added', 'conversation.item.done', 'conversation.item.created'])('matches the exact selection id for %s', async (type) => {
    const crops = new RealtimeCropChannel();
    const send = vi.fn();
    const result = crops.submit({ readyState: 'open', send }, selection, undefined, new AbortController().signal);
    crops.receive({ type, item: { id: 'sel_other' } });
    expect(JSON.parse(send.mock.calls[0]![0]).item).toMatchObject({
      id: selection.selectionId, content: [{ type: 'input_text' }, { type: 'input_image', image_url: selection.imageUrl }],
    });
    crops.receive({ type, item: { id: selection.selectionId } });
    expect(await result).toBe(true);
  });

  it('uses a UTF-8 payload budget and falls back to text when an image is too large', async () => {
    const send = vi.fn();
    const crops = new RealtimeCropChannel();
    const text = 'é'.repeat(100);
    const input = { ...selection, matchedText: [text], imageUrl: 'data:image/jpeg;base64,' + 'a'.repeat(140) };
    const result = await crops.submit({ readyState: 'open', send }, input, 600, new AbortController().signal);
    expect(result).toBe(false);
    const events = send.mock.calls.map(([raw]) => JSON.parse(raw));
    const sent = events.filter((event) => event.type === 'conversation.item.create');
    expect(sent).toHaveLength(1);
    expect(sent[0].item.content).toEqual([{ type: 'input_text', text: expect.stringContaining('image indisponible') }]);
  });

  it('discloses a missing image after 1200 ms without an acknowledgement', async () => {
    vi.useFakeTimers();
    const send = vi.fn();
    const result = new RealtimeCropChannel().submit({ readyState: 'open', send }, selection, undefined, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(1200);
    expect(await result).toBe(false);
    expect(send.mock.calls.at(-1)?.[0]).toContain('image indisponible');
  });
});
