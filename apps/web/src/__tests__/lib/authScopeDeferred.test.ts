import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createDeferredScopedLocalStorage,
  flushDeferredLocalStorage,
  scopedStorageName,
  setClientStorageScope,
} from '../../lib/authScope'

describe('createDeferredScopedLocalStorage', () => {
  const backing = new Map<string, string>()
  const setItemSpy = vi.fn((key: string, value: string) => {
    backing.set(key, value)
  })
  const getItemSpy = vi.fn((key: string) => backing.get(key) ?? null)
  const removeItemSpy = vi.fn((key: string) => {
    backing.delete(key)
  })

  beforeEach(() => {
    vi.useFakeTimers()
    backing.clear()
    setItemSpy.mockClear()
    getItemSpy.mockClear()
    removeItemSpy.mockClear()
    vi.stubGlobal('localStorage', {
      getItem: getItemSpy,
      setItem: setItemSpy,
      removeItem: removeItemSpy,
    })
    setClientStorageScope('user-alpha')
  })

  afterEach(() => {
    flushDeferredLocalStorage()
    setClientStorageScope(null)
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('coalesces rapid consecutive writes and still serves latest value to getItem', () => {
    const storage = createDeferredScopedLocalStorage({ delayMs: 200, forceDefer: true })
    storage.setItem('image-playground', '{"prompt":"a"}')
    storage.setItem('image-playground', '{"prompt":"ab"}')
    storage.setItem('image-playground', '{"prompt":"abc"}')

    expect(setItemSpy).not.toHaveBeenCalled()
    expect(storage.getItem('image-playground')).toBe('{"prompt":"abc"}')

    vi.advanceTimersByTime(200)
    expect(setItemSpy).toHaveBeenCalledTimes(1)
    expect(setItemSpy).toHaveBeenCalledWith(
      scopedStorageName('image-playground'),
      '{"prompt":"abc"}',
    )
  })

  it('cancels pending write when removeItem is called before flush', () => {
    const storage = createDeferredScopedLocalStorage({ delayMs: 200, forceDefer: true })
    storage.setItem('image-playground', '{"prompt":"draft"}')
    storage.removeItem('image-playground')

    vi.advanceTimersByTime(500)
    expect(setItemSpy).not.toHaveBeenCalled()
    expect(removeItemSpy).toHaveBeenCalledWith(scopedStorageName('image-playground'))
  })

  it('flushes previous account pending writes before switching scope', () => {
    const storage = createDeferredScopedLocalStorage({ delayMs: 200, forceDefer: true })
    const alphaKey = scopedStorageName('image-playground')
    storage.setItem('image-playground', '{"prompt":"alpha-only"}')

    setClientStorageScope('user-beta')
    expect(setItemSpy).toHaveBeenCalledTimes(1)
    expect(setItemSpy).toHaveBeenCalledWith(alphaKey, '{"prompt":"alpha-only"}')
    expect(storage.getItem('image-playground')).toBeNull()
  })
})
