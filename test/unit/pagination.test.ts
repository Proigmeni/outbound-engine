import { describe, expect, it } from 'vitest';
import { pageArgs, paginationQuery, toPage } from '../../src/api/pagination.js';

describe('pagination', () => {
  it('defaults and bounds the limit', () => {
    expect(paginationQuery.parse({})).toEqual({ limit: 50 });
    expect(paginationQuery.parse({ limit: '10' }).limit).toBe(10);
    expect(paginationQuery.safeParse({ limit: '0' }).success).toBe(false);
    expect(paginationQuery.safeParse({ limit: '201' }).success).toBe(false);
    expect(paginationQuery.safeParse({ cursor: 'nope' }).success).toBe(false);
  });

  it('fetches one extra row and skips the cursor row', () => {
    const cursor = '11111111-1111-4111-8111-111111111111';
    expect(pageArgs({ limit: 10, cursor })).toMatchObject({ take: 11, cursor: { id: cursor }, skip: 1 });
    expect(pageArgs({ limit: 10 })).not.toHaveProperty('cursor');
  });

  it('sets nextCursor only when there is another page', () => {
    const rows = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    expect(toPage(rows, 2)).toEqual({ data: [{ id: 'a' }, { id: 'b' }], nextCursor: 'b' });
    expect(toPage(rows, 3)).toEqual({ data: rows, nextCursor: null });
  });
});
