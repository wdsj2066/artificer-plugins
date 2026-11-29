import AgentMcpPage from './AgentMcpPage.vue'

export function register(ctx) {
  if (!ctx.ui.getService('ui.router@1')) return
  ctx.ui.registerRoute({
    id: 'agent-mcp.route',
    name: 'plugin-agent-mcp',
    path: '/plugin/agent-mcp',
    component: AgentMcpPage
  })
}
