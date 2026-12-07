import { type ILogger, type LogLevel, setLoggerBackend, StderrLogger } from "@/shared/logger";

/** Records every warning logged through `getLogger` while it runs; restores the stderr backend after. */
export async function captureWarnings(action: () => unknown): Promise<string[]> {
  const warnings: string[] = [];
  setLoggerBackend({
    createLogger: (_prefix: string, level: LogLevel = "debug"): ILogger => ({
      level,
      setLevel: () => undefined,
      debug: () => undefined,
      info: () => undefined,
      warn: (message: string) => warnings.push(message),
      error: () => undefined,
    }),
  });
  try {
    await action();
  } finally {
    setLoggerBackend({ createLogger: (prefix: string, level?: LogLevel) => new StderrLogger(prefix, level) });
  }
  return warnings;
}
