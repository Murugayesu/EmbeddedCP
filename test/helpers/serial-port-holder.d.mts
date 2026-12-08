export function toOpenPath(port: string): string;
export function parseHolderArgs(argv: readonly string[]): {
  port: string | undefined;
  baud: number;
  maxHoldMs: number;
};
