/**
 * Which adapters this server offers.
 *
 * An adapter is registered whether or not its toolchain is installed. That is
 * deliberate: a tool that is absent from `tools/list` gives the model nothing to
 * reason about, whereas a tool that runs and reports "arduino-cli was not found,
 * install it with brew" tells the user exactly what to do. Discovery failures
 * are answers, not reasons to hide the surface.
 *
 * `EMBEDDED_MCP_ADAPTERS` narrows the set for anyone who wants a smaller tool
 * list, which matters because some clients cap the total number of tools across
 * every server a user has installed.
 */

import type { Config } from '../core/config/schema.js';
import { arduinoAdapter } from './arduino/index.js';
import { espidfAdapter } from './espidf/index.js';
import { micropythonAdapter } from './micropython/index.js';
import { picoAdapter } from './pico/index.js';
import { platformioAdapter } from './platformio/index.js';
import { probeAdapter } from './probe/index.js';
import { rpiAdapter } from './rpi/index.js';
import { stm32Adapter } from './stm32/index.js';
import type { AdapterId, ToolchainAdapter } from './types.js';

const ALL: readonly ToolchainAdapter[] = [
  arduinoAdapter,
  espidfAdapter,
  stm32Adapter,
  platformioAdapter,
  picoAdapter,
  micropythonAdapter,
  probeAdapter,
  rpiAdapter,
];

export function allAdapters(): readonly ToolchainAdapter[] {
  return ALL;
}

/** The adapters enabled by configuration; all of them when unset. */
export function enabledAdapters(config: Config): readonly ToolchainAdapter[] {
  const wanted = config.adapters;
  if (!wanted || wanted.length === 0) return ALL;
  const set = new Set<AdapterId>(wanted);
  return ALL.filter((a) => set.has(a.id));
}
