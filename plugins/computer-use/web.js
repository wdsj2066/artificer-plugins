import Page from './page.vue'
import TakeoverBanner from './TakeoverBanner.vue'

export function register(ctx) {
  ctx.ui.registerPanel({
    id: 'takeover-banner',
    region: 'right',
    title: '电脑接管提示',
    showOnRoutes: ['/panel-window'],
    component: TakeoverBanner
  })
  if (ctx.ui.getService('ui.router@1')) {
    ctx.ui.registerRoute({
      id: 'computer-use.route',
      name: 'plugin-computer-use',
      path: '/plugin/computer-use',
      component: Page
    })
  }
}
