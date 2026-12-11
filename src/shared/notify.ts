// Cross-platform zero-dependency native OS notifications (Windows Toast, macOS, Linux).

import { execFile } from 'node:child_process'

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/**
 * Fires a non-blocking native OS notification. Never throws.
 */
export function sendSystemNotification(title: string, body: string): void {
  if (process.env.AGY_CACHE_EXPIRY_NO_NOTIFY === '1') return

  try {
    if (process.platform === 'win32') {
      // Pass text via env vars so PowerShell never interprets user/session text as code.
      const script = [
        '$ErrorActionPreference = "SilentlyContinue"',
        '$title = $env:AGY_NOTIFY_TITLE',
        '$body = $env:AGY_NOTIFY_BODY',
        'try {',
        '  [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
        '  [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null',
        '  $xml = "<toast><visual><binding template=\'ToastGeneric\'><text>$title</text><text>$body</text></binding></visual></toast>"',
        '  $doc = New-Object Windows.Data.Xml.Dom.XmlDocument',
        '  $doc.LoadXml($xml)',
        '  $toast = [Windows.UI.Notifications.ToastNotification]::new($doc)',
        '  $appId = "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe"',
        '  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast)',
        '} catch {}',
      ].join('; ')

      const child = execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script],
        {
          timeout: 8_000,
          windowsHide: true,
          env: {
            ...process.env,
            AGY_NOTIFY_TITLE: escapeXml(title),
            AGY_NOTIFY_BODY: escapeXml(body),
          },
        },
        () => {
          /* ignore */
        },
      )
      child.unref()
      return
    }

    if (process.platform === 'darwin') {
      const safeTitle = title.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
      const safeBody = body.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
      const child = execFile(
        'osascript',
        ['-e', `display notification "${safeBody}" with title "${safeTitle}"`],
        { timeout: 5_000 },
        () => {
          /* ignore */
        },
      )
      child.unref()
      return
    }

    const child = execFile('notify-send', [title, body], { timeout: 5_000 }, () => {
      /* ignore */
    })
    child.unref()
  } catch {
    /* non-fatal */
  }
}
