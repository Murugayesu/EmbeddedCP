/**
 * Doctor reports.
 *
 * A setup problem in embedded work is usually one of a small number of things:
 * a tool that is not installed, a tool that is installed where the server
 * cannot see it, a driver that is missing, or a permission the operating system
 * has quietly withheld. Each check therefore carries the remediation with it,
 * so the model can tell the user what to do rather than only what is wrong.
 */

export type CheckStatus = 'ok' | 'warn' | 'fail' | 'skip';

export interface DoctorCheck {
  id: string;
  title: string;
  status: CheckStatus;
  summary: string;
  detail?: string;
  remediation?: string[];
  durationMs?: number;
}

export interface DoctorReport {
  /** Adapter id, or 'core' for the server's own checks. */
  scope: string;
  status: 'ok' | 'degraded' | 'unusable';
  checks: DoctorCheck[];
}

/** Worst status wins: any failure makes the scope unusable. */
export function summarize(checks: DoctorCheck[]): DoctorReport['status'] {
  if (checks.some((c) => c.status === 'fail')) return 'unusable';
  if (checks.some((c) => c.status === 'warn')) return 'degraded';
  return 'ok';
}

export function check(
  id: string,
  title: string,
  status: CheckStatus,
  summary: string,
  extra: Omit<DoctorCheck, 'id' | 'title' | 'status' | 'summary'> = {},
): DoctorCheck {
  return { id, title, status, summary, ...extra };
}

/** Runs a check, converting an unexpected throw into a failed check. */
export async function timedCheck(
  id: string,
  title: string,
  fn: () => Promise<Omit<DoctorCheck, 'id' | 'title' | 'durationMs'>>,
): Promise<DoctorCheck> {
  const started = Date.now();
  try {
    const result = await fn();
    return { id, title, ...result, durationMs: Date.now() - started };
  } catch (err) {
    return {
      id,
      title,
      status: 'fail',
      summary: 'The check itself failed to run.',
      detail: err instanceof Error ? err.message : String(err),
      durationMs: Date.now() - started,
    };
  }
}
