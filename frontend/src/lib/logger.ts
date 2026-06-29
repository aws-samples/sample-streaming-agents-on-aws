/**
 * Minimal structured JSON logger (R8.2).
 *
 * Pino-compatible shape without the runtime dependency — `{ ts, level, event,
 * req_id?, ...extra }` one per line, written through `console.log / .warn /
 * .error` so it flows through the Next.js ECS container's stdout → awslogs
 * driver → CloudWatch Logs path without extra setup.
 *
 * The BFF stays small by design; swapping in pino is a drop-in if we ever
 * need child loggers, redaction, or transports.
 */

export type LogLevel = 'info' | 'warn' | 'error';

/** Structured event payload. `req_id` is optional but strongly recommended. */
export type LogEvent = {
  ts: string;
  level: LogLevel;
  event: string;
  req_id?: string;
  [key: string]: unknown;
};

export type LogFields = Record<string, unknown>;

function emit(level: LogLevel, event: string, fields: LogFields): void {
  const payload: LogEvent = {
    ts: new Date().toISOString(),
    level,
    event,
    ...fields,
  };
  // eslint-disable-next-line no-console -- structured stdout is the CW Logs contract
  const fn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
  fn(JSON.stringify(payload));
}

export const log = {
  info: (event: string, fields: LogFields = {}): void => emit('info', event, fields),
  warn: (event: string, fields: LogFields = {}): void => emit('warn', event, fields),
  error: (event: string, fields: LogFields = {}): void => emit('error', event, fields),
};
