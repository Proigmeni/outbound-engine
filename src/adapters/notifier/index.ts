import { logger } from '../../lib/logger.js';
import { LogNotifier } from './log.js';
import { MockNotifier } from './mock.js';
import type { OperatorNotifier } from './types.js';

export type NotifierKind = 'log' | 'mock';

export function createNotifier(kind: NotifierKind): OperatorNotifier {
  switch (kind) {
    case 'log':
      return new LogNotifier(logger);
    case 'mock':
      return new MockNotifier();
  }
}

export { LogNotifier, MockNotifier };
export type * from './types.js';
