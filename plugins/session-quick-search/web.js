// 会话快速搜索：全局浮层（快捷键 Ctrl+Shift+F）+ 标题栏按钮。
// 浮层独立挂载到 document.body，不依赖宿主 app.overlays 扩展节点是否渲染。
import { createApp, h, ref } from 'vue'
import SearchOverlay from './views/SearchOverlay.vue'
import TitlebarButton from './views/TitlebarButton.vue'

export function register(ctx) {
  const ui = ctx.ui

  ui.registerRule({
    op: 'insert',
    target: 'app.titlebar',
    node: {
      id: 'session-quick-search.titlebar-button',
      type: 'component',
      component: TitlebarButton
    }
  })

  // 独立挂载浮层到 body，保证快捷键监听一定生效
  if (typeof document !== 'undefined' && document.body) {
    const host = document.createElement('div')
    host.id = 'session-quick-search-overlay-host'
    document.body.appendChild(host)

    const overlayRef = ref(null)
    const app = createApp({
      setup() {
        return () => h(SearchOverlay, { ref: overlayRef })
      }
    })
    app.mount(host)

    const openOverlay = () => {
      const inst = overlayRef.value
      if (inst && typeof inst.open === 'function') inst.open()
    }

    const onKeydown = (event) => {
      if (
        (event.ctrlKey || event.metaKey) &&
        event.shiftKey &&
        (event.key === 'F' || event.key === 'f')
      ) {
        event.preventDefault()
        openOverlay()
      }
    }

    const onShortcut = () => openOverlay()

    window.addEventListener('keydown', onKeydown, true)
    window.addEventListener('artificer:shortcut:open-session-quick-search', onShortcut)
    window.addEventListener('session-quick-search:open', onShortcut)

    const cleanup = () => {
      window.removeEventListener('keydown', onKeydown, true)
      window.removeEventListener('artificer:shortcut:open-session-quick-search', onShortcut)
      window.removeEventListener('session-quick-search:open', onShortcut)
      try {
        app.unmount()
      } catch (e) {
        // 忽略卸载异常
      }
      host.remove()
    }

    if (typeof ctx.disposeWithPlugin === 'function') ctx.disposeWithPlugin(cleanup)
    else if (typeof ctx.onDispose === 'function') ctx.onDispose(cleanup)
  }
}
