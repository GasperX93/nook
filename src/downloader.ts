import { execSync } from 'child_process'
import { createHash } from 'crypto'
import { unzip } from 'cross-zip'
import { ensureDir, existsSync, removeSync, renameSync, unlinkSync, writeFileSync } from 'fs-extra'
import fetch from 'node-fetch'
import { arch, platform } from 'os'
import { parse } from 'path'
import { promisify } from 'util'
import { logger } from './logger'
import { getPath, paths } from './path'

interface DownloadOptions {
  checkTarget?: string[]
  chmod?: boolean
  force?: boolean
  /** A smaller download is an error page, not the asset. */
  minBytes?: number
  /** The download must have exactly this SHA-256 (hex), or it is thrown away. */
  sha256?: string
}

/** The Bee binary is ~50 MB; anything under this is not it. */
const MIN_BEE_BYTES = 10 * 1024 * 1024

const unzipAsync = promisify(unzip)

const archTable = {
  arm64: 'arm64',
  x64: 'amd64',
}

const platformTable = {
  win32: 'windows',
  darwin: 'darwin',
  linux: 'linux',
}

export const EXPECTED_BEE_VERSION = '2.8.4'

/**
 * SHA-256 of each Bee binary Nook downloads, for EXPECTED_BEE_VERSION. Bee
 * runs next to the wallet, so a download that is not exactly the file checked
 * at release time is refused — the version number alone says nothing about
 * what the file is. An asset with no entry here is not downloaded.
 *
 * On every Bee bump, replace ALL entries: take them from the release's
 * `bee_<version>_checksums.txt` and compare with the asset digests GitHub
 * shows (`gh api repos/ethersphere/bee/releases/tags/v<version>`).
 */
export const BEE_SHA256: Record<string, string> = {
  'bee-darwin-amd64': '41493c6e2af67d20a93a4b3a3cdf6a1e697aa24ddcb51bb7c59f3f19b0b9ca35',
  'bee-darwin-arm64': '89c392ce38789ffa430f9181f1abdae68243ecca511a89b6965dc6ab15a33f1d',
  'bee-linux-amd64': 'c467cde49161edf1bdc5a30ca7ba870b418f82032b1f8a8d0f04ab60fa62ab7e',
  'bee-linux-arm64': '72d91f7bdea524fbb03ec50696f59b35c284356573148a9bcb8955b9e75888df',
  'bee-windows-amd64.exe': 'd2cf4054c7dd64193b74b3724c90a7d2ae6f4e41aaf0859a11d332727ed5fb72',
}

/** The release asset for this system, e.g. `bee-darwin-arm64`; null when unsupported. */
export function beeAssetName(): string | null {
  const archString = Reflect.get(archTable, process.arch)
  const platformString = Reflect.get(platformTable, process.platform)

  if (!archString || !platformString) return null

  return `bee-${platformString}-${archString}${process.platform === 'win32' ? '.exe' : ''}`
}

export function isBeeAssetReady(): boolean {
  return existsSync(getPath(process.platform === 'win32' ? 'bee.exe' : 'bee'))
}

export function getInstalledBeeVersion(): string | null {
  const beePath = getPath(process.platform === 'win32' ? 'bee.exe' : 'bee')

  if (!existsSync(beePath)) {
    return null
  }

  try {
    const output = execSync(`"${beePath}" version`, { timeout: 5000 }).toString().trim()
    // Output format: "2.7.1-61fab37b" — extract version before the dash
    const version = output.split('-')[0]

    return version || null
  } catch {
    logger.warn('Could not determine installed Bee version')

    return null
  }
}

export async function runDownloader(force = false): Promise<void> {
  const asset = beeAssetName()
  const suffixString = process.platform === 'win32' ? '.exe' : ''

  if (!asset) {
    throw Error(`Unsupported system: arch=${arch()} platform=${platform()}`)
  }
  const sha256 = BEE_SHA256[asset]

  if (!sha256) {
    throw Error(`No checksum for ${asset} ${EXPECTED_BEE_VERSION} — not downloading it`)
  }
  await ensureDir(paths.data)

  // Check if installed Bee version matches expected version
  if (!force) {
    const installedVersion = getInstalledBeeVersion()

    if (installedVersion && installedVersion !== EXPECTED_BEE_VERSION) {
      logger.info(
        `Bee version mismatch (installed: ${installedVersion}, expected: ${EXPECTED_BEE_VERSION}) — upgrading`,
      )
      force = true
    }
  }

  await ensureAsset(
    `https://github.com/ethersphere/bee/releases/download/v${EXPECTED_BEE_VERSION}/${asset}`,
    `bee${suffixString}`,
    { chmod: process.platform !== 'win32', force, minBytes: MIN_BEE_BYTES, sha256 },
  )

  const installed = getInstalledBeeVersion()

  if (installed !== EXPECTED_BEE_VERSION) {
    logger.error(`Bee after download reports version ${installed ?? 'none'} (expected ${EXPECTED_BEE_VERSION})`)
  }
}

async function ensureAsset(url: string, target: string, options: DownloadOptions): Promise<void> {
  logger.info(`Checking asset ${url}`)
  const finalPath = getPath(target)

  const pathsToCheck = options?.checkTarget || [target]

  if (!options.force) {
    const isPresent = pathsToCheck.map(getPath).every(existsSync)

    if (isPresent) {
      logger.info('Skipping, already exists')

      return
    }
  }

  const parsedPath = parse(finalPath)
  // Download next to the target, then rename over it: the old file is only
  // replaced by a complete download, and the new file is a new file. Writing
  // over the binary in place left a Bee macOS killed on every start.
  const tempPath = `${finalPath}.download`

  logger.info(`Downloading to ${finalPath}`)
  try {
    await downloadFile(url, tempPath, options.minBytes ?? 0, options.sha256)
  } catch (error) {
    removeSync(tempPath)
    throw error
  }

  if (options.chmod) {
    logger.info('Running chmod +x...')
    try {
      execSync(`chmod +x "${tempPath}"`)
    } catch (error) {
      logger.error(error)
    }
  }
  renameSync(tempPath, finalPath)

  if (finalPath.endsWith('.zip')) {
    logger.info('Extracting...')
    await unzipAsync(finalPath, parsedPath.dir)
    unlinkSync(finalPath)
  }

  logger.info('OK')
}

async function downloadFile(url: string, target: string, minBytes: number, sha256?: string): Promise<void> {
  const response = await fetch(url)

  if (!response.ok) throw new Error(`Couldn't download ${url}: ${response.status} ${response.statusText}`)
  const data = Buffer.from(await response.arrayBuffer())

  if (data.length < minBytes) throw new Error(`Couldn't download ${url}: got only ${data.length} bytes`)

  if (sha256) {
    const actual = createHash('sha256').update(data).digest('hex')

    // Checked before anything is written: a file that isn't the pinned one never reaches the disk.
    if (actual !== sha256) {
      throw new Error(`Couldn't download ${url}: checksum mismatch (got ${actual}, expected ${sha256})`)
    }
  }
  writeFileSync(target, data)
}
