import { createRuntimeUiPluginTools } from './runtimeUiTools.js'

export function register(ctx) {
  for (const tool of createRuntimeUiPluginTools(ctx.runtimePlugins)) {
    ctx.registerTool(tool)
  }
  ctx.registerTool({
    id: 'getHostUiReference',
    name: '查询宿主界面实现参考',
    description: '查询宿主界面的组件源码、相关样式、宿主 API 接入说明与编译产物片段。省略 view 时列出可查询界面。',
    parameters: {
      type: 'object',
      properties: { view: { type: 'string', description: '宿主界面 ID 或名称' } }
    },
    tags: ['readonly', 'development'],
    async handler({ view }) {
      if (typeof ctx.runtimePlugins?.getHostUiReference !== 'function') {
        return { success: false, error: '当前宿主版本未提供界面实现参考。' }
      }
      try {
        return { success: true, ...await ctx.runtimePlugins.getHostUiReference(view) }
      } catch (error) {
        return { success: false, error: error.message }
      }
    }
  })
  ctx.registerTool({
    id: 'getPluginDevelopmentReference',
    name: '查询宿主插件开发契约',
    description: '按主题读取当前宿主随版本提供的公开插件契约。manifest 查询清单字段，api 查询宿主 HTTP API、注入服务、调用代码及后端注册和生命周期，ui 查询 Vue 注册方法、稳定节点和渲染属性，example 查询完整示例。无需读取宿主源码。',
    parameters: {
      type: 'object',
      properties: {
        topic: { type: 'string', enum: ['manifest', 'api', 'ui', 'example'] }
      },
      required: ['topic']
    },
    tags: ['readonly', 'development'],
    async handler({ topic }) {
      if (typeof ctx.runtimePlugins?.getDevelopmentReference !== 'function') {
        return { success: false, error: '当前宿主未提供版本化开发契约，请使用 readContext("plugin-builder-integration")。' }
      }
      try {
        return { success: true, topic, content: ctx.runtimePlugins.getDevelopmentReference(topic) }
      } catch (error) {
        return { success: false, error: error.message }
      }
    }
  })
  ctx.logger.info('Plugin builder registered: runtime UI plugin tools')
}
