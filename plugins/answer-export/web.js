import AnswerExportButton from './AnswerExportButton.vue'

function readSelectedSessionId(services) {
  const navigation = services?.['ui.sessionNavigation@1']
  const value = navigation?.selectedSessionId
  if (value && typeof value === 'object' && 'value' in value) return value.value || null
  return typeof value === 'string' && value ? value : null
}

/** 所有界面注册均由宿主绑定插件生命周期。 */
export function register(ctx) {
  ctx.ui.registerRule({
    op: 'insert',
    target: 'chat.messages.actions',
    when: (_services, scope) => {
      const msg = scope?.msg
      if (!msg || (msg.role && msg.role !== 'assistant')) return false
      if (!String(msg.content || '').trim()) return false
      if (msg.isStreaming) return false
      if (msg.roundStatus && msg.roundStatus !== 'completed') return false
      return true
    },
    node: {
      id: 'answer-export.messageActions',
      type: 'component',
      component: AnswerExportButton,
      props: (services, scope) => ({
        msg: scope?.msg,
        sessionId: scope?.sessionId,
        selectedSessionId: services?.['ui.sessionNavigation@1']?.selectedSessionId,
        resolveSessionId: () => {
          const fromService = readSelectedSessionId({ 'ui.sessionNavigation@1': ctx.ui.getService?.('ui.sessionNavigation@1') })
          if (fromService) return fromService
          try {
            return localStorage.getItem('artificer_last_session') || null
          } catch {
            return null
          }
        }
      })
    }
  })
}
