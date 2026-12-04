import type { OperatorAlert, OperatorNotifier } from './types.js';

/** Records alerts in memory for assertions. */
export class MockNotifier implements OperatorNotifier {
  readonly alerts: OperatorAlert[] = [];

  async notify(alert: OperatorAlert): Promise<void> {
    this.alerts.push(alert);
  }

  clear(): void {
    this.alerts.length = 0;
  }
}
