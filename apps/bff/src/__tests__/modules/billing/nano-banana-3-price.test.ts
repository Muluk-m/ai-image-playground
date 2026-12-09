import { afterAll, describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { ensureBillingMigrations } from '@image-playground/db'
import { resetTestDatabase } from '@image-playground/db/testing'
import { SQL } from 'bun'

const database = await resetTestDatabase('nano_banana_3_price')
await ensureBillingMigrations(database)
const sql = new SQL(database)
const migration = readFileSync(
  new URL(
    '../../../../../../packages/db/drizzle-billing/0027_nano_banana_3_price_130.sql',
    import.meta.url,
  ),
  'utf8',
)
afterAll(async () => {
  await sql.close()
})

describe('Nano Banana 3 price migration', () => {
  it('prices gemini-nano-banana-3 at 130 credits per image without altering existing models', async () => {
    const rows =
      await sql`SELECT model, credits_per_image, unit, active FROM billing_model_prices WHERE model = 'gemini-nano-banana-3'`
    expect(rows).toEqual([
      { model: 'gemini-nano-banana-3', credits_per_image: 130, unit: 'image', active: true },
    ])
    const unchanged =
      await sql`SELECT model, credits_per_image FROM billing_model_prices WHERE model IN ('gemini-nano-banana-2.1', 'gemini-3-pro-image', 'gemini-3.1-flash-lite-image') ORDER BY model`
    expect(unchanged).toEqual([
      { model: 'gemini-3-pro-image', credits_per_image: 150 },
      { model: 'gemini-3.1-flash-lite-image', credits_per_image: 80 },
      { model: 'gemini-nano-banana-2.1', credits_per_image: 100 },
    ])
  })

  it('upgrades an untouched 100-credit row to 130 while preserving active state', async () => {
    await sql`UPDATE billing_model_prices SET credits_per_image = 100, active = false WHERE model = 'gemini-nano-banana-3'`
    await sql.unsafe(migration)
    const [row] =
      await sql`SELECT credits_per_image, active FROM billing_model_prices WHERE model = 'gemini-nano-banana-3'`
    expect(row).toEqual({ credits_per_image: 130, active: false })
  })

  it('keeps a price and switch the operator already changed when it runs again', async () => {
    await sql`UPDATE billing_model_prices SET credits_per_image = 220, active = false WHERE model = 'gemini-nano-banana-3'`
    await sql.unsafe(migration)
    const [row] =
      await sql`SELECT credits_per_image, active FROM billing_model_prices WHERE model = 'gemini-nano-banana-3'`
    expect(row).toEqual({ credits_per_image: 220, active: false })
  })
})
