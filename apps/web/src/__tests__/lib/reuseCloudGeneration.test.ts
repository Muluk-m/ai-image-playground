// @vitest-environment jsdom
import 'fake-indexeddb/auto'
import { PROMPT_REWRITE_GUARD_PREFIX } from '@image-playground/shared'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

vi.mock('../../lib/channels/publicChannels', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/channels/publicChannels')>()),
  getPublicChannels: () => [
    { id: 'edge-openai', kind: 'openai-queue', models: [{ id: 'gpt-image-2' }] },
  ],
}))

vi.mock('../../lib/cloudMedia', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/cloudMedia')>()),
  resolveMediaSource: async (ref: string) =>
    ref === 'aip-media:first'
      ? 'data:image/png;base64,Zmlyc3Q='
      : ref === 'aip-media:last'
        ? 'data:image/png;base64,bGFzdA=='
        : 'data:image/png;base64,b3RoZXI=',
}))

import { useVideoStore } from '../../features/video/store'
import { setChannels } from '../../lib/channels/channelStore'
import { hashDataUrl } from '../../lib/db'
import { reuseCloudGeneration } from '../../lib/reuseCloudGeneration'
import { useStore } from '../../store'
import { DEFAULT_PARAMS } from '../../types'

const source = {
  provider: 'openai-compat',
  model: 'gpt-image-2',
  inputs: [],
  mask: null,
}

beforeEach(() => {
  useStore.setState({
    params: { ...DEFAULT_PARAMS, no_rewrite: false },
    prompt: '',
    createTarget: 'generate',
  })
})

afterEach(() => {
  setChannels([])
})

it('平台投影剥掉前缀后，防改写按参数带回输入框', async () => {
  await reuseCloudGeneration(
    { ...source, prompt: '一只猫', params: { ...DEFAULT_PARAMS, no_rewrite: true } },
    new AbortController().signal,
  )
  expect(useStore.getState().prompt).toBe('一只猫')
  expect(useStore.getState().params.no_rewrite).toBe(true)
})

it('提示词仍带前缀的旧卡：照旧剥掉前缀并打开防改写', async () => {
  await reuseCloudGeneration(
    {
      ...source,
      prompt: `${PROMPT_REWRITE_GUARD_PREFIX}\n一只猫`,
      params: { ...DEFAULT_PARAMS, no_rewrite: false },
    },
    new AbortController().signal,
  )
  expect(useStore.getState().prompt).toBe('一只猫')
  expect(useStore.getState().params.no_rewrite).toBe(true)
})

it('没开防改写的记录复用后保持关闭', async () => {
  await reuseCloudGeneration(
    { ...source, prompt: '一只猫', params: { ...DEFAULT_PARAMS, no_rewrite: false } },
    new AbortController().signal,
  )
  expect(useStore.getState().params.no_rewrite).toBe(false)
})

it('云端视频记录通过全量 channelStore 校验并回填首页视频草稿', async () => {
  setChannels([
    {
      id: 'edge-video',
      label: 'Video',
      kind: 'openai-queue',
      defaults: {},
      models: [
        {
          id: 'grok-imagine-video-1.5-lite',
          label: 'Grok Imagine Video 1.5 Lite',
          media: 'video',
          capabilities: [],
        },
      ],
    },
  ])
  await reuseCloudGeneration(
    {
      provider: 'openai-compat',
      model: 'grok-imagine-video-1.5-lite',
      prompt: '一个小马过河的故事',
      params: { ...DEFAULT_PARAMS },
      video: { durationSeconds: 5, aspectRatio: '16:9', resolution: '720p' },
      inputs: [],
      mask: null,
    },
    new AbortController().signal,
  )
  expect(useStore.getState().createTarget).toBe('video')
  expect(useStore.getState().prompt).toBe('一个小马过河的故事')
  expect(useVideoStore.getState().draft).toMatchObject({
    model: 'grok-imagine-video-1.5-lite',
    duration: 5,
    aspectRatio: '16:9',
    resolution: '720p',
  })
})

it('云端视频模型不可用时抛出 model_unavailable', async () => {
  setChannels([])
  await expect(
    reuseCloudGeneration(
      {
        provider: 'openai-compat',
        model: 'grok-imagine-video-1.5-lite',
        prompt: '一个小马过河的故事',
        params: { ...DEFAULT_PARAMS },
        video: { durationSeconds: 5, aspectRatio: '16:9', resolution: '720p' },
        inputs: [],
        mask: null,
      },
      new AbortController().signal,
    ),
  ).rejects.toThrow('model_unavailable')
})

it('复用两帧云端视频前先清旧遮罩，防止尾帧被重排到首位', async () => {
  setChannels([
    {
      id: 'edge-video',
      label: 'Video',
      kind: 'openai-queue',
      defaults: {},
      models: [
        {
          id: 'grok-imagine-video-1.5-lite',
          label: 'Grok Imagine Video 1.5 Lite',
          media: 'video',
          capabilities: [],
        },
      ],
    },
  ])
  const firstId = await hashDataUrl('data:image/png;base64,Zmlyc3Q=')
  const lastId = await hashDataUrl('data:image/png;base64,bGFzdA==')
  useStore.setState({
    maskDraft: {
      targetImageId: lastId,
      maskDataUrl: 'data:image/png;base64,bWFzaw==',
      updatedAt: 1,
    },
  })

  await reuseCloudGeneration(
    {
      provider: 'openai-compat',
      model: 'grok-imagine-video-1.5-lite',
      prompt: '首尾帧测试',
      params: { ...DEFAULT_PARAMS },
      video: {
        durationSeconds: 5,
        aspectRatio: '16:9',
        resolution: '720p',
        firstFrameIndex: 0,
        lastFrameIndex: 1,
      },
      inputs: ['aip-media:first', 'aip-media:last'],
      mask: null,
    },
    new AbortController().signal,
  )

  expect(useStore.getState().maskDraft).toBeNull()
  expect(useStore.getState().inputImages.map((img) => img.id)).toEqual([firstId, lastId])
})

it('首页不支持的仅尾帧或续写云端视频在复用时抛出 mode_unsupported，避免静默改变语义', async () => {
  setChannels([
    {
      id: 'edge-video',
      label: 'Video',
      kind: 'openai-queue',
      defaults: {},
      models: [
        {
          id: 'grok-imagine-video-1.5-lite',
          label: 'Grok Imagine Video 1.5 Lite',
          media: 'video',
          capabilities: [],
        },
      ],
    },
  ])
  await expect(
    reuseCloudGeneration(
      {
        provider: 'openai-compat',
        model: 'grok-imagine-video-1.5-lite',
        prompt: '仅尾帧视频',
        params: { ...DEFAULT_PARAMS },
        video: {
          durationSeconds: 5,
          aspectRatio: '16:9',
          resolution: '720p',
          lastFrameIndex: 0,
        },
        inputs: ['aip-media:last'],
        mask: null,
      },
      new AbortController().signal,
    ),
  ).rejects.toThrow('mode_unsupported')

  await expect(
    reuseCloudGeneration(
      {
        provider: 'openai-compat',
        model: 'grok-imagine-video-1.5-lite',
        prompt: '续写视频',
        params: { ...DEFAULT_PARAMS },
        video: {
          durationSeconds: 4,
          aspectRatio: '16:9',
          resolution: '720p',
          mode: 'extend',
          sourceTaskId: 'src-1',
        },
        inputs: [],
        mask: null,
      },
      new AbortController().signal,
    ),
  ).rejects.toThrow('mode_unsupported')
})
