import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { resetTestDatabase } from '@image-playground/db/testing'
import {
  _setPrivateBffOverlayForTesting,
  EMPTY_PRIVATE_BFF_OVERLAY,
} from '../../lib/private-overlay'
import { InMemoryObjectStore } from '../helpers/inMemoryObjectStore'

process.env.DATABASE_URL = await resetTestDatabase('bff_sync_asset_cleanup')
process.env.PORT = '0'
_setPrivateBffOverlayForTesting(EMPTY_PRIVATE_BFF_OVERLAY)

// Dynamic imports keep environment setup ahead of modules that capture configuration.
const { close: closeDb, db, schema } = await import('../../db/client')
const { setDurableMediaStoreForTesting } = await import('../../lib/durableMediaStore')
const { purgeAbandonedTaskInputs, purgeOrphanedAssetObjects } = await import(
  '../../lib/maintenance'
)
const { setObjectStoreForTesting } = await import('../../lib/objectStore')

let storage: InMemoryObjectStore

beforeEach(async () => {
  storage = new InMemoryObjectStore()
  setObjectStoreForTesting(storage)
  setDurableMediaStoreForTesting(storage)
  await db.delete(schema.users)
})

afterEach(() => {
  setObjectStoreForTesting()
  setDurableMediaStoreForTesting()
})

afterAll(async () => {
  await closeDb()
})

async function createUser(id: string): Promise<void> {
  const now = Date.now()
  await db.insert(schema.users).values({
    id,
    username: id,
    password_hash: 'fixture-hash',
    status: 'active',
    created_at: now,
    updated_at: now,
  })
}

async function storeObject(userId: string, imageId: string): Promise<void> {
  await storage.write(`users/${userId}/assets/${imageId}`, new Uint8Array(4), 'image/png')
}

describe('purgeOrphanedAssetObjects', () => {
  it('removes the objects of deleted users and keeps the rest', async () => {
    await createUser('alive-user')
    await storeObject('alive-user', 'image-1')
    await storeObject('deleted-user', 'image-2')

    expect(await purgeOrphanedAssetObjects()).toBe(1)
    expect([...storage.objects.keys()]).toEqual(['users/alive-user/assets/image-1'])
  })

  it('does nothing when every owner still exists', async () => {
    await createUser('alive-user')
    await storeObject('alive-user', 'image-1')

    expect(await purgeOrphanedAssetObjects()).toBe(0)
    expect(storage.objects.size).toBe(1)
  })
})

describe('purgeAbandonedTaskInputs', () => {
  const HOUR = 60 * 60 * 1000

  async function storeInputs(taskId: string, writtenAt: number): Promise<void> {
    await storage.write(`${taskId}/in/0`, new Uint8Array(4), 'image/png')
    await storage.write(`pending-inputs/${taskId}`, new Uint8Array(1), 'text/plain')
    storage.modifiedAt.set(`pending-inputs/${taskId}`, writtenAt)
  }

  it('removes inputs whose task never landed and only the marker of a real task', async () => {
    const now = Date.now()
    await db.insert(schema.tasks).values({
      id: 'landed',
      provider: 'openai-compat',
      model: 'fixture',
      status: 'queued',
      submitted_at: now,
    })
    await storeInputs('landed', now - 2 * HOUR)
    await storeInputs('abandoned', now - 2 * HOUR)
    await storeInputs('submitting', now - 1000)

    expect(await purgeAbandonedTaskInputs(now)).toBe(1)
    expect([...storage.objects.keys()].sort()).toEqual([
      'landed/in/0',
      'pending-inputs/submitting',
      'submitting/in/0',
    ])
  })

  it('keeps the marker when deletion fails so the next sweep retries', async () => {
    const now = Date.now()
    await storeInputs('stuck', now - 2 * HOUR)
    storage.deleteFailuresRemaining = 1
    expect(await purgeAbandonedTaskInputs(now)).toBe(0)
    expect(storage.objects.size).toBe(2)
    expect(await purgeAbandonedTaskInputs(now)).toBe(1)
    expect(storage.objects.size).toBe(0)
  })
})
