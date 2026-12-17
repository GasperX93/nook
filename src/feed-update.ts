import type { Bee } from '@ethersphere/bee-js'
import { ethers } from 'ethers'

/**
 * Writes one update to a Swarm feed and returns the feed's permanent address
 * (the feed manifest: 64 hex characters, no 0x). The address stays the same
 * for every later update of the same topic and owner.
 *
 * bee-js does the signing and the feed index (never hand-rolled here).
 *
 * The address is checked before it is returned. Since bee-js 14
 * `createManifest` answers with an upload result, not the bare reference;
 * the check makes a change of that shape an error here instead of a wrong
 * address saved on a record or written to ENS.
 */
export async function writeFeedUpdate(
  bee: Bee,
  privateKeyHex: string,
  topicHex: string,
  referenceHex: string,
  stampId: string,
): Promise<string> {
  const owner = new ethers.Wallet(privateKeyHex).address
  const writer = bee.feed.makeWriter(topicHex, privateKeyHex)

  await writer.uploadReference(stampId, referenceHex)

  const { reference } = await bee.feed.createManifest(stampId, topicHex, owner)
  const address = reference.toHex()

  if (!/^[0-9a-f]{64}$/.test(address)) {
    throw new Error(`Bee answered with an unexpected permanent address: ${String(address).slice(0, 80)}`)
  }

  return address
}
