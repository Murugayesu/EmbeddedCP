/**
 * Turning an ssh or scp failure into something a person can fix.
 *
 * Patterns are real captures from OpenSSH 9.7p1 (Git for Windows) and
 * OpenSSH_for_Windows 9.5p1, against a closed port and a loopback sshd. The two
 * clients disagree: a refused connection is `connect to host ... Connection
 * refused` on one and `banner exchange: ... Connection refused` on the other, so
 * only the tail of the sentence is matched.
 *
 * The remediation never suggests weakening host-key checking. A changed key is
 * what an attacker in the middle looks like, so it gets told to the user rather
 * than worked around.
 */

import { EmbeddedError } from '../../core/errors.js';

export interface FailureContext {
  operation: string;
  /** `user@host` as given. */
  target: string;
  tool: 'ssh' | 'scp';
  code: number | null;
}

export function sshFailure(stderr: string, context: FailureContext): EmbeddedError {
  const { target, operation } = context;
  const base = { stderrTail: stderr, details: { target, exitCode: context.code } };

  if (/REMOTE HOST IDENTIFICATION HAS CHANGED/.test(stderr)) {
    return new EmbeddedError('PERMISSION_DENIED', `The host key of ${target} has changed.`, {
      hint: 'A reinstalled Pi changes its key, but so does someone intercepting the connection.',
      remediation: [
        'Tell the user: only they can decide whether this change is expected.',
        'If it is, they should remove the old key themselves with `ssh-keygen -R <host>`, then connect once by hand and check the fingerprint.',
      ],
      ...base,
    });
  }
  if (/Host key verification failed/.test(stderr)) {
    return new EmbeddedError('PERMISSION_DENIED', `${target} is not a known host yet.`, {
      hint: 'This server never accepts a host key on its own.',
      remediation: [
        `Connect once yourself in a terminal: \`ssh ${target}\`. Check the fingerprint, and answer yes.`,
        'Then try again.',
      ],
      ...base,
    });
  }
  if (/Permission denied \(|Too many authentication failures/.test(stderr)) {
    return new EmbeddedError('PERMISSION_DENIED', `${target} refused the login.`, {
      hint: 'This server cannot answer a password prompt, so it needs key-based login.',
      remediation: [
        `Install your key on the Pi: \`ssh-copy-id ${target}\`.`,
        'On Windows, which has no ssh-copy-id, append your .pub file to ~/.ssh/authorized_keys on the Pi.',
        'If you connect as a user other than the default, pass it as user@host.',
      ],
      ...base,
    });
  }
  if (
    /Could not resolve hostname|Name or service not known|No such host is known|nodename nor servname/.test(
      stderr,
    )
  ) {
    return new EmbeddedError('TARGET_NOT_FOUND', `The host in ${target} could not be found.`, {
      remediation: [
        'Check the name for a typo.',
        'A `.local` name needs mDNS on this network; try the Pi’s IP address.',
      ],
      retryable: true,
      ...base,
    });
  }
  if (
    /Connection refused|Connection timed out|Operation timed out|No route to host|Network is unreachable|Connection reset/.test(
      stderr,
    )
  ) {
    return new EmbeddedError('TARGET_NOT_FOUND', `Could not connect to ${target}.`, {
      remediation: [
        'Check the Pi is powered on and on this network.',
        'Check SSH is enabled on it: `sudo systemctl enable --now ssh`, or Interfaces in raspi-config.',
        'If sshd uses a different port, pass it as `port`.',
      ],
      retryable: true,
      ...base,
    });
  }
  if (/Permission denied|Read-only file system/.test(stderr)) {
    return new EmbeddedError('PERMISSION_DENIED', `${target} refused the write.`, {
      remediation: ['Deploy under a directory this user owns, such as ~/app.'],
      ...base,
    });
  }
  if (/No such file or directory/.test(stderr)) {
    return new EmbeddedError('TOOL_FAILED', `The remote directory does not exist on ${target}.`, {
      remediation: [
        'Point `remotePath` at a directory that already exists; scp does not create parents.',
      ],
      ...base,
    });
  }
  if (/No space left on device|Disk quota exceeded/.test(stderr)) {
    return new EmbeddedError('SIZE_OVERFLOW', `${target} ran out of disk space.`, {
      remediation: ['Check free space with rpi_info, then free some on the Pi.'],
      ...base,
    });
  }
  return new EmbeddedError(
    'TOOL_FAILED',
    `${context.tool} failed during the ${operation} with exit ${context.code}.`,
    { remediation: ['Read stderrTail for what the remote side said.'], ...base },
  );
}
