export interface OperatorAlert {
  severity: 'info' | 'warning' | 'critical';
  /** Same dotted verb as the matching AuditLog.action, e.g. "mailbox.paused". */
  action: string;
  clientId?: string;
  title: string;
  detail?: string;
}

/** Pushes alerts to the operator (Slack, email, ...). Every alert also has an AuditLog row. */
export interface OperatorNotifier {
  notify(alert: OperatorAlert): Promise<void>;
}
