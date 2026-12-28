import type { Server } from 'http'
import { readFile } from 'node:fs/promises'
import requestStats from 'request-stats'
import { Logform, Logger, createLogger, format, transports } from 'winston'

import { SUPPORTED_LEVELS, logLevel } from './config'
import { getLogPath } from './path'

const supportedLevels: Record<string, number> = SUPPORTED_LEVELS.reduce(
  (acc, cur, idx) => ({ ...acc, [cur]: idx }),
  {} as Record<string, number>,
)

export const logger: Logger = createLogger({
  // To see more detailed errors, change this to 'debug'
  levels: supportedLevels,
  format: format.combine(
    format.errors({ stack: true }),
    format.metadata(),
    format.timestamp(),
    format.printf(formatLogMessage),
  ),
  transports: [
    new transports.Console({ level: logLevel, format: format.colorize({ all: true }) }),
    new transports.File({
      filename: getLogPath('nook.log'),
      maxsize: 1_000_000,
      maxFiles: 10,
      tailable: true,
    }),
  ],
})

logger.info(`using max log level=${logLevel}`)

function processMetadata(metadata: Record<string, unknown>): string {
  // Create array of "<key>=<value>" strings from an object
  const serializedMetadata = Object.entries(metadata).map(([key, value]) => `${key}=${JSON.stringify(value)}`)

  return serializedMetadata.join(' ')
}

export function formatLogMessage(info: Logform.TransformableInfo): string {
  let message = `time="${info.timestamp}" level="${info.level}" msg="${info.message}"`

  if (info.metadata && typeof info.metadata === 'object' && Object.keys(info.metadata).length > 0) {
    message = `${message} ${processMetadata(info.metadata as Record<string, unknown>)}`
  }

  return message.replace(/\n/g, '\\n')
}

/**
 * The address without its query: the dashboard is opened as
 * /dashboard/?v=<API key>, and the key must not end up in the log file.
 * No route needs its query in the log to be told apart.
 */
export function pathWithoutQuery(path: unknown): string {
  return typeof path === 'string' ? path.split('?')[0] : ''
}

export function subscribeLogServerRequests(server: Server): void {
  const stats = requestStats(server)
  stats.on('complete', details => {
    const {
      time,
      req: { bytes, method, ip, path, raw },
      res: { status },
    } = details
    logger.info('api access', {
      duration: (time / 1000).toFixed(9), // convert from ms to seconds
      ip,
      method,
      size: bytes,
      status,
      uri: pathWithoutQuery(path),
      'user-agent': raw.headers['user-agent'],
    })
  })
}

export async function readNookLogs(): Promise<string> {
  return readFile(getLogPath('nook.log'), { encoding: 'utf8' })
}

export async function readBeeLogs(): Promise<string> {
  // bee.0.log is always the active file (see log-rotator.ts) — reading it
  // directly avoids depending on the bee.current.log symlink, which may not
  // exist on platforms where symlink creation fails (unprivileged Windows).
  return readFile(getLogPath('bee.0.log'), { encoding: 'utf8' })
}
