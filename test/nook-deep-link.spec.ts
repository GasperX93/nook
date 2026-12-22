jest.mock('electron', () => ({ app: {}, shell: { openExternal: jest.fn() } }))
jest.mock('../src/api-key', () => ({ getApiKey: () => 'key' }))
jest.mock('../src/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }))

import { extractNookUrl, secondInstanceAction } from '../src/nook-deep-link'

// Windows and Linux start Nook a second time to deliver a nook:// link; the
// running Nook gets the second start's arguments.
describe('a second start of Nook', () => {
  const LINK = 'nook://contact?addr=0x1&name=Ana'

  it('finds the nook:// link among the arguments', () => {
    expect(extractNookUrl(['C:\\Nook\\Nook.exe', '--flag', LINK])).toBe(LINK)
    expect(extractNookUrl(['C:\\Nook\\Nook.exe'])).toBeNull()
  })

  it('with a link: the link is handled, dashboard up or not (it is queued until then)', () => {
    expect(secondInstanceAction(['nook', LINK], true)).toEqual({ type: 'link', url: LINK })
    expect(secondInstanceAction(['nook', LINK], false)).toEqual({ type: 'link', url: LINK })
  })

  it('without a link: opens the dashboard', () => {
    expect(secondInstanceAction(['nook'], true)).toEqual({ type: 'dashboard' })
  })

  it('without a link while Nook is still starting: nothing (startup opens the dashboard itself)', () => {
    expect(secondInstanceAction(['nook'], false)).toEqual({ type: 'none' })
  })
})
