import { i18next } from '../i18n'
import { accountScope } from './authScope'

export function newGenerationConfirmation() {
  return {
    title: i18next.t('queue.resultUnavailable', { ns: 'lib' }),
    message: i18next.t('queue.confirmNewGeneration', { ns: 'lib' }),
    confirmText: i18next.t('queue.generateAgain', { ns: 'lib' }),
    showCancel: true,
    tone: 'warning' as const,
  }
}

export function confirmNewGeneration(submit: () => void) {
  const current = accountScope()
  let confirmed = false
  return {
    ...newGenerationConfirmation(),
    action: () => {
      if (confirmed || !current()) return
      confirmed = true
      submit()
    },
  }
}
