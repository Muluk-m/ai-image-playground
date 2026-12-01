import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { i18next } from '../i18n'
import {
  dismissPwaInstall,
  getPwaInstallSnapshot,
  type PwaInstallPlatform,
  type PwaInstallSnapshot,
  subscribePwaInstall,
  triggerNativePwaInstall,
} from '../lib/pwaInstall'
import { useStore } from '../store'
import { useMobileWorkspace } from './useMobileWorkspace'

const SERVER_SNAPSHOT: PwaInstallSnapshot = {
  platform: 'unsupported',
  standalone: false,
  canPromptNative: false,
  dismissed: false,
  installed: false,
}

export function usePwaInstall(suppressed = false): {
  visible: boolean
  platform: PwaInstallPlatform
  canPromptNative: boolean
  guideOpen: boolean
  prompting: boolean
  install: () => Promise<void>
  closeGuide: () => void
  dismiss: () => void
} {
  const isMobileViewport = useMobileWorkspace()
  const snapshot = useSyncExternalStore(
    subscribePwaInstall,
    getPwaInstallSnapshot,
    () => SERVER_SNAPSHOT,
  )
  const [guideOpen, setGuideOpen] = useState(false)
  const [prompting, setPrompting] = useState(false)
  const promptingRef = useRef(false)

  const visible =
    !suppressed &&
    isMobileViewport &&
    snapshot.platform !== 'unsupported' &&
    !snapshot.standalone &&
    !snapshot.dismissed &&
    !snapshot.installed

  const visibleRef = useRef(visible)

  useEffect(() => {
    visibleRef.current = visible
    if (!visible) setGuideOpen(false)
  }, [visible])

  const install = useCallback(async () => {
    if (promptingRef.current || !visibleRef.current) return
    if (snapshot.canPromptNative) {
      promptingRef.current = true
      setPrompting(true)
      try {
        const outcome = await triggerNativePwaInstall()
        if (outcome === 'accepted') {
          useStore.getState().showToast(i18next.t('pwa.installedToast', { ns: 'shell' }), 'success')
        } else if (outcome === 'unavailable' && visibleRef.current) {
          setGuideOpen(true)
        }
      } finally {
        promptingRef.current = false
        setPrompting(false)
      }
      return
    }
    setGuideOpen(true)
  }, [snapshot.canPromptNative])

  const closeGuide = useCallback(() => setGuideOpen(false), [])

  const dismiss = useCallback(() => {
    setGuideOpen(false)
    dismissPwaInstall()
  }, [])

  return {
    visible,
    platform: snapshot.platform,
    canPromptNative: snapshot.canPromptNative,
    guideOpen: visible && guideOpen,
    prompting,
    install,
    closeGuide,
    dismiss,
  }
}
