import type { Logger } from '../../lib/logger.js';
import type { OperatorAlert, OperatorNotifier } from './types.js';

/** v1 notifier: writes alerts to the structured log, where log alerting can pick them up. */
export class LogNotifier implements OperatorNotifier {
  constructor(private readonly log: Logger) {}

  async notify(alert: OperatorAlert): Promise<void> {
    const level = alert.severity === 'critical' ? 'error' : alert.severity === 'warning' ? 'warn' : 'info';
    this.log[level]({ alert }, `operator alert: ${alert.title}`);
  }
}
