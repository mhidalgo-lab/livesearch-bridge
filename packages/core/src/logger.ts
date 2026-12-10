// SPDX-License-Identifier: Apache-2.0
import { redact, redactValue } from './redact.ts';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_RANK: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export type LogFields = Record<string, unknown>;

export interface Logger {
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
  /** A logger that adds `fields` to every line (e.g. requestId, tool). */
  child(fields: LogFields): Logger;
}

/** Receives one already-redacted JSON line and the record's level. */
export type LogSink = (line: string, level: LogLevel) => void;

/** Default sink: `console.error`, which is **stderr** on Node. stdout is the stdio MCP channel: nothing logs there. */
export const stderrSink: LogSink = (line) => console.error(line);

export interface LoggerOptions {
  level?: LogLevel;
  sink?: LogSink;
  now?: () => number;
  fields?: LogFields;
}

const RESERVED = ['ts', 'level', 'msg'];

function renameReserved(fields: LogFields): LogFields {
  const out: LogFields = {};
  for (const [key, value] of Object.entries(fields))
    out[RESERVED.includes(key) ? `field_${key}` : key] = value;
  return out;
}

/** Structured JSON logger. Redaction is mandatory: messages and fields always pass through `redact`. */
export function createLogger(options: LoggerOptions = {}): Logger {
  const min = LEVEL_RANK[options.level ?? 'info'];
  const sink = options.sink ?? stderrSink;
  const now = options.now ?? Date.now;
  const base = options.fields ?? {};
  const write = (level: LogLevel, msg: string, fields?: LogFields): void => {
    if (LEVEL_RANK[level] < min) return;
    const record = {
      ts: new Date(now()).toISOString(),
      level,
      msg: redact(msg),
      ...(redactValue(renameReserved({ ...base, ...fields })) as LogFields),
    };
    try {
      sink(JSON.stringify(record), level);
    } catch {
      // Logging must never break a request.
    }
  };
  return {
    debug: (m, f) => write('debug', m, f),
    info: (m, f) => write('info', m, f),
    warn: (m, f) => write('warn', m, f),
    error: (m, f) => write('error', m, f),
    child: (fields) => createLogger({ ...options, fields: { ...base, ...fields } }),
  };
}

/** A logger that drops everything (tests). */
export const silentLogger: Logger = createLogger({ sink: () => undefined, level: 'error' });
