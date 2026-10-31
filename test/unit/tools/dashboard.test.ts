import { describe, expect, it } from 'vitest';
import { ConfigSchema } from '../../../src/core/config/schema.js';
import type { DashboardControl, DashboardStatus } from '../../../src/core/dashboard/types.js';
import { silentLogger } from '../../../src/core/logging.js';
import { buildOsInfo } from '../../../src/core/os/platform.js';
import type { LocatedTool, ToolSpec } from '../../../src/core/toolchain/locator.js';
import { createRegistrar } from '../../../src/mcp/registrar.js';
import { registerDashboardTools } from '../../../src/tools/dashboard.js';
import { createFakeServer } from '../../helpers/fake-mcp-server.js';
import { FakeProcessRunner } from '../../helpers/fake-runner.js';

const URL_A = 'http://127.0.0.1:4821/abc123/s/s1/';
const LAUNCH_URL = 'http://127.0.0.1:4821/def456/go';

function fakeDashboard() {
  let running = false;
  const sessions: Array<{ sessionId: string; url: string }> = [];
  const calls = { start: [] as string[], stop: 0 };
  const control: DashboardControl = {
    async start(sessionId) {
      calls.start.push(sessionId);
      running = true;
      const link = { sessionId, url: URL_A };
      if (!sessions.some((s) => s.sessionId === sessionId)) sessions.push(link);
      return link;
    },
    launchUrl: () => LAUNCH_URL,
    async stop() {
      calls.stop += 1;
      running = false;
      sessions.length = 0;
    },
    status(): DashboardStatus {
      return {
        running,
        sessions: [...sessions],
        clients: 2,
        idleStopMs: 60_000,
        ...(running ? { host: '127.0.0.1', port: 4821 } : {}),
      };
    },
  };
  return { control, calls };
}

function setup(platform: 'darwin' | 'linux' = 'darwin', openerCode = 0) {
  const fake = createFakeServer();
  const reg = createRegistrar({
    server: fake.server,
    config: ConfigSchema.parse({}),
    logger: silentLogger(),
  });
  const dash = fakeDashboard();
  const runner = new FakeProcessRunner().default({ code: openerCode, stderr: 'boom' });
  const locate = async (_spec: ToolSpec): Promise<LocatedTool | undefined> => undefined;
  const captured: string[] = [];
  registerDashboardTools(reg, {
    dashboard: dash.control,
    os: buildOsInfo(platform),
    runner,
    locate,
    ensureCapture: (sessionId) => {
      captured.push(sessionId);
    },
    graceMs: 30,
  });
  const tool = fake.tools.get('telemetry_dashboard');
  if (!tool) throw new Error('the tool was not registered');
  return { tool, dash, runner, captured };
}

interface Structured {
  ok: boolean;
  data?: { action: string; url?: string; browser?: { opened: boolean }; status: DashboardStatus };
  error?: { code: string; hint?: string; remediation?: string[] };
}

describe('telemetry_dashboard', () => {
  it('reports status without confirmation', async () => {
    const { tool } = setup();
    const result = await tool.call({ action: 'status' });
    expect(result.isError ?? false).toBe(false);
    expect(result.content[0]?.text).toContain('not running');
  });

  it('stops without confirmation, and stopping when nothing runs succeeds', async () => {
    const { tool, dash } = setup();
    const result = await tool.call({ action: 'stop' });
    expect(result.isError ?? false).toBe(false);
    expect(dash.calls.stop).toBe(1);
    expect(result.content[0]?.text).toContain('stopped');
  });

  it('refuses start without confirm and never starts the server', async () => {
    const { tool, dash } = setup();
    const result = await tool.call({ action: 'start', sessionId: 's1' });
    const body = result.structuredContent as unknown as Structured;
    expect(result.isError).toBe(true);
    expect(body.error?.code).toBe('CONFIRMATION_REQUIRED');
    expect(body.error?.hint).toContain('127.0.0.1');
    expect(dash.calls.start).toEqual([]);
  });

  it('returns the URL in both structuredContent and text on a confirmed start', async () => {
    const { tool, dash } = setup();
    const result = await tool.call({ action: 'start', sessionId: 's1', confirm: true });
    const body = result.structuredContent as unknown as Structured;
    expect(result.isError ?? false).toBe(false);
    expect(body.data?.url).toBe(URL_A);
    expect((result.content[0]?.text ?? '').split('\n')).toContain(URL_A);
    expect(dash.calls.start).toEqual(['s1']);
  });

  it('never gives the browser launcher the real URL, and still returns it as text', async () => {
    const { tool, runner } = setup();
    const result = await tool.call({
      action: 'start',
      sessionId: 'session-1',
      confirm: true,
      openBrowser: true,
    });
    const argv = runner.calls.flatMap((call) => call.args);
    expect(argv).toContain(LAUNCH_URL);
    expect(argv).not.toContain(URL_A);
    expect(result.content[0]?.text).toContain(URL_A);
  });

  it('begins parsing before it serves, so a page never waits on a stopped parser', async () => {
    const { tool, dash, captured } = setup();
    await tool.call({ action: 'start', sessionId: 'session-1', confirm: true });
    expect(captured).toEqual(['session-1']);
    expect(dash.calls.start).toEqual(['session-1']);
  });

  it('touches no parser on a refused start, a status or a stop', async () => {
    const { tool, captured } = setup();
    await tool.call({ action: 'start', sessionId: 'session-1' });
    await tool.call({ action: 'status' });
    await tool.call({ action: 'stop' });
    expect(captured).toEqual([]);
  });

  it('returns the same link when start is repeated', async () => {
    const { tool } = setup();
    const a = await tool.call({ action: 'start', sessionId: 's1', confirm: true });
    const b = await tool.call({ action: 'start', sessionId: 's1', confirm: true });
    expect((a.structuredContent as unknown as Structured).data?.url).toBe(
      (b.structuredContent as unknown as Structured).data?.url,
    );
  });

  it('rejects start without a sessionId and points at serial_list', async () => {
    const { tool, dash } = setup();
    const result = await tool.call({ action: 'start', confirm: true });
    const body = result.structuredContent as unknown as Structured;
    expect(result.isError).toBe(true);
    expect(body.error?.code).toBe('INVALID_ARGUMENT');
    expect(body.error?.remediation?.join(' ')).toContain('serial_list');
    expect(dash.calls.start).toEqual([]);
  });

  it('does not touch the opener unless openBrowser is true', async () => {
    const { tool, runner } = setup();
    await tool.call({ action: 'start', sessionId: 's1', confirm: true });
    await tool.call({ action: 'start', sessionId: 's1', confirm: true, openBrowser: false });
    expect(runner.calls).toHaveLength(0);
  });

  it('opens the browser when asked and says so', async () => {
    const { tool, runner } = setup();
    const result = await tool.call({
      action: 'start',
      sessionId: 's1',
      confirm: true,
      openBrowser: true,
    });
    expect(runner.calls[0]?.args).toEqual([LAUNCH_URL]);
    expect((result.structuredContent as unknown as Structured).data?.browser?.opened).toBe(true);
  });

  it('ignores openBrowser on stop and status', async () => {
    const { tool, runner } = setup();
    const stop = await tool.call({ action: 'stop', openBrowser: true });
    const status = await tool.call({ action: 'status', openBrowser: true });
    expect(stop.isError ?? false).toBe(false);
    expect(status.isError ?? false).toBe(false);
    expect(runner.calls).toHaveLength(0);
  });

  it('still succeeds with the URL when the opener fails, and says the browser failed', async () => {
    const { tool } = setup('darwin', 1);
    const result = await tool.call({
      action: 'start',
      sessionId: 's1',
      confirm: true,
      openBrowser: true,
    });
    const body = result.structuredContent as unknown as Structured;
    const text = result.content[0]?.text ?? '';
    expect(result.isError ?? false).toBe(false);
    expect(body.data?.browser?.opened).toBe(false);
    expect(text).toContain(URL_A);
    expect(text).toContain('could not be opened');
  });

  it('lists each session URL, the client count and the idle rule in status text', async () => {
    const { tool } = setup();
    await tool.call({ action: 'start', sessionId: 's1', confirm: true });
    const text = (await tool.call({ action: 'status' })).content[0]?.text ?? '';
    expect(text).toContain(URL_A);
    expect(text).toContain('Connected pages: 2');
    expect(text).toContain('60 s');
  });

  it('is not marked read-only or destructive, and has no anyOf at the schema root', () => {
    const { tool } = setup();
    expect(tool.config.annotations?.readOnlyHint).toBe(false);
    expect(tool.config.annotations?.destructiveHint).toBe(false);
    expect(JSON.stringify(tool.config.inputSchema ?? {})).not.toContain('anyOf');
  });
});
