export type LogLevel = 'error' | 'warn' | 'info' | 'debug';
export interface LogSink {
  appendLine(line: string): void;
}

const levelWeight: Record<LogLevel, number> = { error: 0, warn: 1, info: 2, debug: 3 };
const SAFE_DETAIL_KEYS = new Set(['scope', 'tool', 'code', 'durationMs', 'state', 'count', 'errorName']);

/** Structured logger with injected sink and configuration, independent of VS Code. */
export class Logger {
  public constructor(private readonly output: LogSink, private readonly getLevel: () => LogLevel = () => 'info') {}

  public error(event: string, details?: Readonly<Record<string, unknown>>): void { this.write('error', event, details); }
  public warn(event: string, details?: Readonly<Record<string, unknown>>): void { this.write('warn', event, details); }
  public info(event: string, details?: Readonly<Record<string, unknown>>): void { this.write('info', event, details); }
  public debug(event: string, details?: Readonly<Record<string, unknown>>): void { this.write('debug', event, details); }

  private write(level: LogLevel, event: string, details?: Readonly<Record<string, unknown>>): void {
    const configured = this.getLevel();
    if (levelWeight[level] > levelWeight[configured]) return;
    const safeEvent = /^[a-z0-9._-]{1,100}$/i.test(event) ? event : 'invalid.event';
    const safeValues = details ? Object.fromEntries(Object.entries(details).filter(([key, value]) => SAFE_DETAIL_KEYS.has(key)
      && (typeof value === 'number' ? Number.isFinite(value) : typeof value === 'string' && /^[a-z0-9._-]{1,80}$/i.test(value)))) : undefined;
    const safeDetails = safeValues && Object.keys(safeValues).length ? ` ${JSON.stringify(safeValues)}` : '';
    this.output.appendLine(`${new Date().toISOString()} [${level.toUpperCase()}] ${safeEvent}${safeDetails}`);
  }
}
