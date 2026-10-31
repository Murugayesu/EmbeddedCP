/**
 * The public face of telemetry: the wire contracts plus the few runtime pieces
 * other layers need, so callers never reach into individual files.
 */

export { csvHeader, csvRows, samplesToCsv } from './csv.js';
export { downsample } from './downsample.js';
export type { TelemetryHubDeps, TelemetrySessions } from './hub.js';
export { TelemetryHub } from './hub.js';
export { MAX_CHANNELS, validateTelemetryOptions } from './parser.js';
export { DEFAULT_RECORD_CAPACITY, MAX_RECORD_CAPACITY } from './record-buffer.js';
export type { RecorderDeps, RecordingState, RecordingStatus } from './recorder.js';
export { TelemetryRecorders } from './recorders.js';
export { ReportAccumulator } from './recording-report.js';
export { ChannelSummaryBuilder } from './summary.js';
export * from './types.js';
