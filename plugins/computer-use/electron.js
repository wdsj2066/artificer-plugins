import { setTimeout as sleep } from 'node:timers/promises'

const BANNER_WIDTH = 348
const BANNER_HEIGHT = 54
const PANEL_STYLES = `
  .panel-window-header, .panel-window-empty { display: none !important; }
  html, body, #app, #app .panel-window { background: transparent !important; }
`

export function register(ctx) {
  let window
  let monitor
  let preparing

  function close() {
    clearInterval(monitor)
    monitor = undefined
    const current = window
    window = undefined
    if (current && !current.isDestroyed()) current.close()
  }

  async function prepare() {
    clearInterval(monitor)
    monitor = undefined
    const main = ctx.windows.getMain()
    if (!main || main.isDestroyed() || !main.getURL()) return false
    const url = new URL('/panel-window', main.getURL())
    url.searchParams.set('plugin', ctx.pluginId)
    url.searchParams.set('panel', 'takeover-banner')
    const { BrowserWindow, screen } = ctx.electron
    const { x, y, width } = screen.getPrimaryDisplay().workArea
    const current = new BrowserWindow({
      x: x + Math.round((width - BANNER_WIDTH) / 2), y: y + 16,
      width: BANNER_WIDTH, height: BANNER_HEIGHT,
      frame: false, show: false, transparent: true, alwaysOnTop: true, focusable: false,
      skipTaskbar: true, resizable: false, hasShadow: false,
      title: '电脑接管提示',
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true }
    })
    window = current
    current.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    current.webContents.on('will-navigate', event => event.preventDefault())
    current.once('closed', () => {
      if (current !== window) return
      close()
      void ctx.rpc.call('endTakeover').catch(() => {})
    })
    try {
      await current.loadURL(url.href)
      await current.webContents.insertCSS(PANEL_STYLES)
      for (let attempt = 0; attempt < 40 && !current.isDestroyed(); attempt++) {
        if (await current.webContents.executeJavaScript("Boolean(document.querySelector('[data-computer-use-banner]'))")) {
          current.showInactive()
          return true
        }
        await sleep(100)
      }
    } catch {
      // 渲染进程关闭或未就绪时交给原生提示条。
    }
    close()
    return false
  }

  ctx.rpc.handle('showTakeoverBanner', () => {
    if (!preparing) preparing = prepare().finally(() => { preparing = undefined })
    return preparing
  })
  ctx.rpc.handle('watchTakeoverBanner', () => {
    if (!window || window.isDestroyed()) return false
    clearInterval(monitor)
    const watched = window
    let checking = false
    monitor = setInterval(async () => {
      if (checking) return
      checking = true
      try {
        if (!(await ctx.rpc.call('takeoverStatus'))?.controlling && watched === window) close()
      } catch {
        if (watched === window) close()
      } finally {
        checking = false
      }
    }, 300)
    return true
  })
  ctx.rpc.handle('closeTakeoverBanner', close)
  ctx.disposeWithPlugin(async () => {
    if (window) await ctx.rpc.call('endTakeover').catch(() => {})
    close()
  })
}
