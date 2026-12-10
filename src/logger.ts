/**
 * Where kitty reports what it did. Pass the app's own logger (winston, pino
 * and console-alikes fit). Details go in `meta`: ids and amounts, never keys,
 * checkout URLs, emails or anything personal.
 */
export type Logger = {
  debug(message: string, meta?: Record<string, unknown>): void
  info(message: string, meta?: Record<string, unknown>): void
  warn(message: string, meta?: Record<string, unknown>): void
  error(message: string, meta?: Record<string, unknown>): void
}

const quiet = () => {}

/** The default: says nothing. */
export const silentLogger: Logger = { debug: quiet, info: quiet, warn: quiet, error: quiet }
