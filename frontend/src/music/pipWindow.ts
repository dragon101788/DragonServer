const listeners = new Set<() => void>()
let pipWindow: Window | null = null

function notify(): void {
  for (const listener of listeners) listener()
}

export function supportsDocumentPip(): boolean {
  return typeof window !== 'undefined' && Boolean(window.documentPictureInPicture)
}

export function getPipWindow(): Window | null {
  return pipWindow
}

export function subscribePipWindow(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function copyStyles(target: Window): void {
  try {
    const doc = target.document
    doc.documentElement.dataset.theme =
      document.documentElement.dataset.theme || 'dark'
    doc.documentElement.style.colorScheme = document.documentElement.style.colorScheme || 'dark'
    doc.head.querySelectorAll('link[rel="stylesheet"], style').forEach((node) => node.remove())
    for (const link of Array.from(document.querySelectorAll('link[rel="stylesheet"]'))) {
      doc.head.appendChild(link.cloneNode(true))
    }
    for (const style of Array.from(document.querySelectorAll('style'))) {
      doc.head.appendChild(style.cloneNode(true))
    }
    const base = doc.createElement('style')
    base.textContent = `
      html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden;
        background: #0b0f14; color: #eef2f8; font-family: inherit; }
      body.dragon-pip-host { display: flex; }
    `
    doc.head.appendChild(base)
    doc.body.className = 'dragon-pip-host'
  } catch {
    /* 复制样式失败时仍可用默认样式 */
  }
}

export async function openPipWindow(): Promise<Window | null> {
  if (pipWindow && !pipWindow.closed) {
    pipWindow.focus()
    return pipWindow
  }
  const api = window.documentPictureInPicture
  if (!api) return null
  try {
    const win = await api.requestWindow({
      width: 380,
      height: 240,
      disallowReturnToOpener: false,
    })
    copyStyles(win)
    pipWindow = win
    win.addEventListener('pagehide', () => {
      if (pipWindow === win) pipWindow = null
      notify()
    })
    notify()
    return win
  } catch {
    return null
  }
}

export function closePipWindow(): void {
  if (pipWindow && !pipWindow.closed) pipWindow.close()
}
