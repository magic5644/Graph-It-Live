import { describe, expect, it, vi } from 'vitest';
import { createProjectProblemsNotifier, MAX_CHANNEL_PROBLEMS, SHOW_ALL_PROBLEMS } from '../../src/extension/services/projectProblemsNotifier';

const setup = (picked?: string) => {
  const channel = { warn: vi.fn(), show: vi.fn() };
  const showWarning = vi.fn().mockResolvedValue(picked);
  const notifier = createProjectProblemsNotifier({ channel, showWarning: showWarning as never });
  return { channel, showWarning, notifier };
};
const CLI = 'graph-it tool analyze_dependencies --filePath "App/App.csproj"';

describe('projectProblemsNotifier', () => {
  it('writes the channel block when the toast is raised, before any click', () => {
    const { channel, showWarning, notifier } = setup();
    notifier.notify('Graph-It-Live: 2 problems', { file: 'App/App.csproj', problems: ['file not found: Foo.cs', 'bad'], cli: CLI });
    expect(channel.warn.mock.calls.map(([line]) => line)).toEqual([
      '[Graph-It-Live] 2 problems in the project links of App/App.csproj:',
      '  - file not found: Foo.cs',
      '  - bad',
      `  CLI (needs the graph-it CLI on PATH, run from the workspace root): ${CLI}`,
    ]);
    expect(showWarning).toHaveBeenCalledWith('Graph-It-Live: 2 problems', SHOW_ALL_PROBLEMS);
    expect(channel.show).not.toHaveBeenCalled();
    expect(notifier.last).toMatchObject({ buttons: [SHOW_ALL_PROBLEMS], picked: false });
  });

  it('shows the channel when the button is taken, and not when the toast is dismissed', async () => {
    const taken = setup(SHOW_ALL_PROBLEMS);
    taken.notifier.notify('m', { file: 'a.sln', problems: ['p'], cli: CLI });
    await vi.waitFor(() => expect(taken.channel.show).toHaveBeenCalledTimes(1));
    expect(taken.notifier.last?.picked).toBe(true);
    const dismissed = setup(undefined);
    dismissed.notifier.notify('m', { file: 'a.sln', problems: ['p'], cli: CLI });
    await Promise.resolve();
    expect(dismissed.channel.show).not.toHaveBeenCalled();
  });

  it('caps 1000 huge problems at 25 lines of 400 characters plus "+N more"', () => {
    const { channel, notifier } = setup();
    const problems = Array.from({ length: 1000 }, () => 'x'.repeat(10_000));
    notifier.notify('m', { file: 'a.sln', problems, cli: CLI });
    const lines = channel.warn.mock.calls.map(([line]) => line as string);
    expect(lines).toHaveLength(1 + MAX_CHANNEL_PROBLEMS + 1 + 1);
    expect(lines).toContain('  - +975 more');
    expect(Math.max(...lines.map((line) => line.length))).toBeLessThanOrEqual(410);
  });

  it('escapes control characters in problems and in the basename line of a path that is not shell-safe', () => {
    const { channel, notifier } = setup();
    notifier.notify('m', { file: 'a.sln', problems: ['bad\u202Ename\u001b[31m'], cli: 'graph-it tool analyze_dependencies --filePath <path>\na\u202Eb.sln' });
    const text = channel.warn.mock.calls.map(([line]) => line as string).join('\n');
    expect(text).not.toMatch(/[\u202E\u001b]/);
    expect(text).toContain('  a\\u{202E}b.sln');
  });

  it('pick() does what a click does, and is false before any toast', async () => {
    const { channel, notifier } = setup();
    await expect(notifier.pick()).resolves.toBe(false);
    expect(channel.show).not.toHaveBeenCalled();
    notifier.notify('m', { file: 'a.sln', problems: ['p'], cli: CLI });
    await expect(notifier.pick()).resolves.toBe(true);
    expect(channel.show).toHaveBeenCalledTimes(1);
    expect(notifier.last?.picked).toBe(true);
  });
});
