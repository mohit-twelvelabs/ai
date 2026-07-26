/** Minimal leveled logger. No dependency, ANSI only when stderr is a TTY. */

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 99 } as const

export type LogLevel = keyof typeof LEVELS

const useColor = process.stderr.isTTY === true && !process.env.NO_COLOR

function paint(code: string, text: string): string {
  return useColor ? `[${code}m${text}[0m` : text
}

let threshold: number = LEVELS.info

export function setLogLevel(level: LogLevel): void {
  threshold = LEVELS[level]
}

function emit(
  level: Exclude<LogLevel, 'silent'>,
  tag: string,
  args: Array<unknown>,
) {
  if (LEVELS[level] < threshold) return
  process.stderr.write(`${tag} ${args.map(render).join(' ')}\n`)
}

function render(value: unknown): string {
  if (typeof value === 'string') return value
  if (value instanceof Error) return value.stack ?? value.message
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

export const log = {
  debug: (...args: Array<unknown>) => emit('debug', paint('90', 'debug'), args),
  info: (...args: Array<unknown>) => emit('info', paint('36', 'info '), args),
  warn: (...args: Array<unknown>) => emit('warn', paint('33', 'warn '), args),
  error: (...args: Array<unknown>) => emit('error', paint('31', 'error'), args),
  /** Human-facing output that is part of the command's result, not diagnostics. */
  out: (...args: Array<unknown>) =>
    process.stdout.write(`${args.map(render).join(' ')}\n`),
}
