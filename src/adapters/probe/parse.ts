/**
 * Reading what probe-rs and OpenOCD print.
 *
 * The two sources are not equally trustworthy, and the code says which is which.
 * The OpenOCD strings are real: its failure lines are captured from the binaries
 * and its `**` milestones are in the `program` proc embedded in them. Everything
 * about probe-rs output is read from its source and marked `[R]`, because it has
 * never run here; these parsers degrade to "unknown" rather than throwing.
 */

export interface ListedProbe {
  index: number;
  name: string;
  vendorId: string;
  productId: string;
  interface?: number;
  serial?: string;
  driver?: string;
  /** Plugged in, but the OS will not let probe-rs open it. */
  inaccessible: boolean;
}

/**
 * [R] `DebugProbeInfo`'s Display writes `{name} -- {vid:04x}:{pid:04x}`, then
 * `-{interface}` if any, then `:{serial} ({driver})`; `list` prefixes `[n]: ` and
 * may append ` (inaccessible)`.
 */
const CURRENT_LINE =
  /^\[(\d+)\]:\s+(.+?)\s+--\s+([0-9a-fA-F]{4}):([0-9a-fA-F]{4})(?:-(\d+))?:(\S*)\s+\((.+?)\)(\s+\(inaccessible\))?\s*$/;
/** [R] Releases before 0.2x: `[0]: STLink V2 (VID: 0483, PID: 3748, Serial: 123, StLink)`. */
const OLDER_LINE =
  /^\[(\d+)\]:\s+(.+?)\s+\(VID:\s*([0-9a-fA-F]{4}),\s*PID:\s*([0-9a-fA-F]{4}),\s*(?:Serial:\s*([^,]*),\s*)?(.+?)\)\s*$/;

/** Empty on the "No debug probes were found." answer, and on anything unrecognised. */
export function parseProbeList(stdout: string): ListedProbe[] {
  const probes: ListedProbe[] = [];
  for (const raw of stdout.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim();
    const m = CURRENT_LINE.exec(line);
    if (m?.[2] && m[3] && m[4]) {
      const probe: ListedProbe = {
        index: Number(m[1]),
        name: m[2],
        vendorId: m[3].toLowerCase(),
        productId: m[4].toLowerCase(),
        inaccessible: m[8] !== undefined,
      };
      if (m[5] !== undefined) probe.interface = Number(m[5]);
      if (m[6]) probe.serial = m[6];
      if (m[7]) probe.driver = m[7];
      probes.push(probe);
      continue;
    }
    const old = OLDER_LINE.exec(line);
    if (old?.[2] && old[3] && old[4]) {
      const probe: ListedProbe = {
        index: Number(old[1]),
        name: old[2],
        vendorId: old[3].toLowerCase(),
        productId: old[4].toLowerCase(),
        inaccessible: false,
      };
      if (old[5]?.trim()) probe.serial = old[5].trim();
      if (old[6]) probe.driver = old[6];
      probes.push(probe);
    }
  }
  return probes;
}

/** The `--probe` value that names exactly this probe. */
export function selectorFor(probe: ListedProbe): string {
  const base = `${probe.vendorId}:${probe.productId}`;
  const channel = probe.interface === undefined ? '' : `-${probe.interface}`;
  return `${base}${channel}${probe.serial ? `:${probe.serial}` : ''}`;
}

/** [R] `Detected chip: {}`, printed by `probe-rs info`. */
export function parseDetectedChip(output: string): string | undefined {
  return /^\s*Detected chip:\s*(\S.*?)\s*$/m.exec(output)?.[1];
}

/** [R] `  Finished in 1.23s`, written to stderr after a download. */
export function parseFinished(output: string): string | undefined {
  const plain = output.replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g'), '');
  return /Finished\s+in\s+(\d+(?:\.\d+)?s)/.exec(plain)?.[1];
}

export interface ProgramOutcome {
  programmed: boolean;
  verified: boolean;
  reset: boolean;
}

/** The milestones `echo`ed by the `program` proc; read from the binary, not yet seen printed. */
export function parseProgramOutcome(output: string): ProgramOutcome {
  return {
    programmed: output.includes('** Programming Finished **'),
    verified: output.includes('** Verified OK **'),
    reset: output.includes('** Resetting Target **'),
  };
}

/**
 * ST's build prints a line per recursion level before giving up, 130 KB in the
 * real capture; the reason is the last thing it says, and only worth keeping once.
 */
export function compactOutput(text: string, maxLines = 12): string {
  const useful = text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .filter(
      (line) => !/^DEPRECATED!|^in procedure 'swj_newdap'|^in procedure 'hla newtap'/.test(line),
    );
  return useful.slice(-maxLines).join('\n');
}
