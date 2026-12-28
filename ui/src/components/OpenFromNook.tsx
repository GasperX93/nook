/**
 * Shown instead of the dashboard when this tab has no key for Nook's server:
 * it was opened from a bookmark or a typed address, not by Nook. Without the
 * key every call would be refused and the pages would look broken or empty.
 */
export function OpenFromNook() {
  return (
    <div
      className="min-h-screen flex items-center justify-center p-6"
      style={{ backgroundColor: 'rgb(var(--bg))', color: 'rgb(var(--fg))' }}
    >
      <div className="max-w-sm text-center space-y-3">
        <p className="text-base font-semibold">Open Nook from its icon</p>
        <p className="text-sm leading-relaxed" style={{ color: 'rgb(var(--fg-muted))' }}>
          This tab wasn’t opened by Nook, so it can’t reach your node. Click the Nook icon in the menu bar (macOS) or
          the system tray (Windows, Linux) and choose <span className="font-semibold">Open Web UI</span>.
        </p>
        <p className="text-xs leading-relaxed" style={{ color: 'rgb(var(--fg-muted))' }}>
          If Nook isn’t running, start it first — it opens this page by itself.
        </p>
      </div>
    </div>
  )
}
