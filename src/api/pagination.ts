import { z } from 'zod';

/**
 * Cursor pagination convention for every list endpoint:
 *   GET /things?limit=50&cursor=<id of the last item on the previous page>
 *   → { data: [...], nextCursor: string | null }
 * Newest first, ties broken by id, so pages are stable while rows are inserted.
 */
export const paginationQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.uuid().optional(),
});

export type PaginationQuery = z.infer<typeof paginationQuery>;

export interface Page<T> {
  data: T[];
  nextCursor: string | null;
}

type SortOrder = 'asc' | 'desc';

/** Prisma findMany arguments for one page. Fetches one extra row to detect a next page. */
export function pageArgs(
  q: PaginationQuery,
  orderBy: Array<Record<string, SortOrder>> = [{ createdAt: 'desc' }, { id: 'desc' }],
) {
  return {
    take: q.limit + 1,
    orderBy,
    ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
  };
}

export function toPage<T extends { id: string }>(rows: T[], limit: number): Page<T> {
  const hasMore = rows.length > limit;
  const data = hasMore ? rows.slice(0, limit) : rows;
  return { data, nextCursor: hasMore ? (data[data.length - 1]?.id ?? null) : null };
}
