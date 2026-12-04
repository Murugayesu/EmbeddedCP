/**
 * Bounded transcript accumulator that caps recorded turn/tool payload bytes.
 */

import type {
  CleanupReport,
  RecordedSubprocess,
  RecordedToolCall,
  TokenUsage,
  Transcript,
  TranscriptTurn,
  WorkspaceSnapshot,
} from '../graders/types.js';

export class BoundedTranscriptBuilder {
  private readonly maxBytes: number;
  private currentBytes = 0;
  private truncated = false;
  private readonly turns: TranscriptTurn[] = [];
  private readonly toolCalls: RecordedToolCall[] = [];
  private finalAnswer = '';
  private tokenUsage: TokenUsage = {};

  constructor(maxBytes: number) {
    this.maxBytes = maxBytes;
  }

  private clampText(text: string): string {
    const remaining = Math.max(0, this.maxBytes - this.currentBytes);
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes <= remaining) {
      this.currentBytes += bytes;
      return text;
    }
    this.truncated = true;
    const sliceLen = Math.max(0, remaining - 32);
    const clipped = Buffer.from(text, 'utf8').subarray(0, sliceLen).toString('utf8');
    this.currentBytes = this.maxBytes;
    return `${clipped}\n[TRANSCRIPT TRUNCATED]`;
  }

  addTurn(turn: TranscriptTurn): void {
    this.turns.push({
      ...turn,
      content: this.clampText(turn.content),
    });
  }

  addToolCall(call: RecordedToolCall): void {
    const clampedResult = call.result
      ? {
          ...call.result,
          text: this.clampText(call.result.text),
        }
      : undefined;
    this.toolCalls.push({
      ...call,
      ...(clampedResult ? { result: clampedResult } : {}),
    });
  }

  addTokenUsage(usage: TokenUsage | undefined): void {
    if (!usage) return;
    if (usage.inputTokens !== undefined) {
      this.tokenUsage.inputTokens = (this.tokenUsage.inputTokens ?? 0) + usage.inputTokens;
    }
    if (usage.outputTokens !== undefined) {
      this.tokenUsage.outputTokens = (this.tokenUsage.outputTokens ?? 0) + usage.outputTokens;
    }
    if (usage.totalTokens !== undefined) {
      this.tokenUsage.totalTokens = (this.tokenUsage.totalTokens ?? 0) + usage.totalTokens;
    }
  }

  setFinalAnswer(answer: string): void {
    this.finalAnswer = this.clampText(answer);
  }

  build(params: {
    scenarioId: string;
    scenarioRevision: string;
    seed?: number;
    model: string;
    startedAt: string;
    finishedAt: string;
    durationMs: number;
    timedOut: boolean;
    aborted: boolean;
    stderr: string;
    subprocesses: RecordedSubprocess[];
    workspaceSnapshot?: WorkspaceSnapshot;
    cleanup: CleanupReport;
  }): Transcript {
    const hasUsage =
      this.tokenUsage.inputTokens !== undefined ||
      this.tokenUsage.outputTokens !== undefined ||
      this.tokenUsage.totalTokens !== undefined;

    return {
      scenarioId: params.scenarioId,
      scenarioRevision: params.scenarioRevision,
      ...(params.seed !== undefined ? { seed: params.seed } : {}),
      model: params.model,
      startedAt: params.startedAt,
      finishedAt: params.finishedAt,
      durationMs: params.durationMs,
      timedOut: params.timedOut,
      aborted: params.aborted,
      truncated: this.truncated,
      transcriptBytes: this.currentBytes,
      ...(hasUsage ? { tokenUsage: this.tokenUsage } : {}),
      turns: this.turns,
      toolCalls: this.toolCalls,
      finalAnswer: this.finalAnswer,
      stderr: params.stderr,
      subprocesses: params.subprocesses,
      ...(params.workspaceSnapshot ? { workspaceSnapshot: params.workspaceSnapshot } : {}),
      cleanup: params.cleanup,
    };
  }
}
