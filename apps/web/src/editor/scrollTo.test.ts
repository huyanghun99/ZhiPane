import { describe, expect, it } from 'vitest';
import {
  consumeBlockScroll, consumePendingScroll, isUuid, parseBlockTarget, setBlockScroll, setPendingScroll
} from './scrollTo';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const PAGE = '33333333-3333-4333-8333-333333333333';

describe('block scroll targets', () => {
  it('parses only valid anchors bound to a page', () => {
    expect(parseBlockTarget(`?blockId=${A}`, PAGE)).toEqual({ pageId: PAGE, blockId: A });
    expect(parseBlockTarget(`blockId=${B}`, PAGE)?.blockId).toBe(B);
    expect(parseBlockTarget('?blockId=not-a-uuid', PAGE)).toBeNull();
    expect(parseBlockTarget('?blockId=', PAGE)).toBeNull();
    expect(parseBlockTarget(`?blockId=${A}`)).toBeNull();
    expect(parseBlockTarget('?blockId=%ZZ', PAGE)).toBeNull();
    expect(isUuid(A)).toBe(true);
    expect(isUuid('')).toBe(false);
  });

  it('never lets a target queued for one page be consumed by another', () => {
    setBlockScroll(PAGE, A);
    expect(consumeBlockScroll(B)).toBeNull();
    expect(consumeBlockScroll(PAGE)).toBe(A);
    expect(consumeBlockScroll(PAGE)).toBeNull();
    setBlockScroll(PAGE, 'bad');
    expect(consumeBlockScroll(PAGE)).toBeNull();
  });

  it('keeps text citations separate from block anchors', () => {
    setPendingScroll('会议纪要片段');
    setBlockScroll(PAGE, A);
    expect(consumeBlockScroll(PAGE)).toBe(A);
    expect(consumePendingScroll()).toBe('会议纪要片段');
    expect(consumePendingScroll()).toBeNull();
  });
});
