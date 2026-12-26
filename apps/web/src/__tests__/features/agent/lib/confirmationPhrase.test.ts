import { expect, it } from 'vitest'
import {
  isShortConfirmation,
  shouldHoldConfirmation,
  shouldSubmitPendingDraftsFromChat,
} from '../../../../features/agent/lib/confirmationPhrase'

function expectConfirmationWithPendingDraft(phrase: string, expected: boolean) {
  expect(isShortConfirmation(phrase), phrase).toBe(expected)
  expect(shouldHoldConfirmation(phrase, 1), phrase).toBe(expected)
  expect(shouldSubmitPendingDraftsFromChat(phrase, [{ kind: 'draft' }]), phrase).toBe(expected)
}

it('recognizes short confirmations for pending cards and chat draft submission', () => {
  for (const phrase of ['确认', '可以', '确认生成', '执行', '确认，执行生成', '  可以。']) {
    expectConfirmationWithPendingDraft(phrase, true)
  }
})

it('neither holds the send nor submits pending drafts for new requests or blank text', () => {
  for (const phrase of ['可以再来一版', '确认，但是把尺寸改成 16:9', '', '   ']) {
    expectConfirmationWithPendingDraft(phrase, false)
  }
})

it('holds the send only when a confirmation phrase meets pending cards', () => {
  expect(shouldHoldConfirmation('确认', 2)).toBe(true)
  expect(shouldHoldConfirmation('确认', 0)).toBe(false)
  expect(shouldHoldConfirmation('再出一张', 2)).toBe(false)
})

it('submits pending generation drafts from a short confirmation in chat', () => {
  expect(shouldSubmitPendingDraftsFromChat('确认', [{ kind: 'draft' }])).toBe(true)
  expect(shouldSubmitPendingDraftsFromChat('确认', [{ kind: 'nodeRun' }])).toBe(false)
  expect(shouldSubmitPendingDraftsFromChat('确认', [])).toBe(false)
  expect(shouldSubmitPendingDraftsFromChat('换成狗', [{ kind: 'draft' }])).toBe(false)
  expect(shouldSubmitPendingDraftsFromChat('确认', [{ kind: 'draft' }], 1)).toBe(false)
})
