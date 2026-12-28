import { readFileSync } from 'fs'
import { join } from 'path'
import { isBeeAssetReady } from './downloader'
import { type AutoExtendFailure, getAutoExtendFailures } from './extend-monitor'
import { BeeMode, type FundingState, getFundingState, getMode } from './funding-monitor'
import { BeeManager } from './lifecycle'
import { getSupervisorStatus } from './supervisor'
import { type ForeignBee, getForeignBee } from './foreign-bee'
import { reserveJustBoughtAt } from './system-stamp'
import { checkPath, getPath } from './path'
import { readConfigYaml } from './config'

interface Status {
  address?: string
  config?: Record<string, any>
  assetsReady: boolean
  mode: BeeMode
  /** True when the user intentionally stopped Bee via the tray menu. */
  userStopped: boolean
  /** True when Bee crashed repeatedly and the supervisor gave up restarting (#94). */
  crashLoop: boolean
  /** Outstanding auto-extend failures (#129) — the UI banner keys on these. */
  autoExtendFailures: AutoExtendFailure[]
  /** What the funding monitor last saw (R5-15) — onboarding's funding step. */
  funding: FundingState
  /** Another Bee node holds Nook's ports (R5-11) — the dashboard blocks on this. */
  foreignBee: ForeignBee | null
  /** The messaging reserve was just bought and may not be listed by Bee yet (F-6). */
  reserveBoughtAt: number | null
}

export function getStatus() {
  const status: Status = {
    assetsReady: isBeeAssetReady(),
    mode: getMode(),
    userStopped: BeeManager.wasEverStarted() && !BeeManager.shouldRestart(),
    crashLoop: getSupervisorStatus().crashLoop,
    autoExtendFailures: getAutoExtendFailures(),
    funding: getFundingState(),
    foreignBee: getForeignBee(),
    reserveBoughtAt: reserveJustBoughtAt(),
  }

  if (!checkPath('config.yaml') || !checkPath('data-dir')) {
    return status
  }

  // An empty or damaged config.yaml must not take /status down with it.
  try {
    status.config = configWithoutSecrets(readConfigYaml())
  } catch {
    status.config = {}
  }
  status.address = readEthereumAddress()

  return status
}

/**
 * The config as /status shows it. `password` is the key to Bee's own API and
 * to the keystore: nothing that reads /status needs it (the config editor
 * uses GET /config), so it does not leave the main process here.
 */
export function configWithoutSecrets(config: Record<string, any>): Record<string, any> {
  // An empty file parses to nothing, a broken one to a string or a list.
  if (!config || typeof config !== 'object' || Array.isArray(config)) return {}
  const { password: _password, ...rest } = config

  return rest
}

/**
 * The node wallet's address, or undefined while there is none to read: the
 * data folder exists before Bee has written `swarm.key` (first start), and a
 * half-written or damaged key file must not take /status down with it.
 */
function readEthereumAddress(): string | undefined {
  try {
    const path = getPath(join('data-dir', 'keys', 'swarm.key'))
    const v3 = JSON.parse(readFileSync(path, 'utf-8')) as { address?: unknown }

    return typeof v3.address === 'string' ? v3.address : undefined
  } catch {
    return undefined
  }
}
