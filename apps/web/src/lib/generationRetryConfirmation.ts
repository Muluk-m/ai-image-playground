import { i18next } from '../i18n'
import { accountScope } from './authScope'

/** The only way to replace a completed-but-unavailable image task. */
export function confirmNewGeneration(submit: () => void) {
  const current = accountScope()
  let confirmed = false
  return {
    title: i18next.t('queue.resultUnavailable', { ns: 'lib' }),
    message: i18next.t('queue.confirmNewGeneration', { ns: 'lib' }),
    confirmText: i18next.t('queue.generateAgain', { ns: 'lib' }),
    showCancel: true,
    tone: 'warning' as const,
    action: () => {
      if (confirmed || !current()) return
      confirmed = true
      submit()
    },
  }
}
