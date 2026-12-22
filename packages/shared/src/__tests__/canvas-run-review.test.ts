import { describe, expect, it } from 'bun:test'
import {
  buildCanvasRunReview,
  computeReusableNodeIds,
  videoNodeFixChoices,
} from '../canvas-run-review'
import type { VideoModelSupport } from '../video-presets'

const sampleSupport: VideoModelSupport = {
  label: 'TestVideo',
  tagline: 'test video model',
  durations: [5, 10],
  aspectRatios: ['16:9', '9:16'],
  resolutions: ['720p', '1080p'],
  resolutionMultipliers: { '720p': 1, '1080p': 2 },
  firstFrame: true,
  lastFrame: false,
  extend: false,
  edit: false,
  typicalSeconds: 30,
}

describe('canvas-run-review', () => {
  it('propagates reusability across dependencies so stale upstream invalidates downstream', () => {
    const reusable = computeReusableNodeIds([
      { id: 'img1', dependencies: [], fresh: true },
      { id: 'vid1', dependencies: ['img1'], fresh: true },
      { id: 'img2', dependencies: [], fresh: false },
      { id: 'vid2', dependencies: ['img2'], fresh: true },
    ])

    expect(reusable.has('img1')).toBe(true)
    expect(reusable.has('vid1')).toBe(true)
    expect(reusable.has('img2')).toBe(false)
    expect(reusable.has('vid2')).toBe(false)
  })

  it('suggests supported video modes when requestedMode is unsupported', () => {
    const fix = videoNodeFixChoices({
      requestedMode: 'frames',
      duration: 5,
      resolution: '720p',
      aspectRatio: '16:9',
      support: sampleSupport,
    })

    expect(fix.reason).toBe('model_unavailable')
    expect(fix.current).toBe('frames')
    expect(fix.choices).toEqual([
      { kind: 'video_mode', mode: 'text' },
      { kind: 'video_mode', mode: 'first' },
    ])
  })

  it('suggests valid video spec choices when duration or resolution is out of matrix', () => {
    const fix = videoNodeFixChoices({
      requestedMode: 'first',
      duration: 15,
      resolution: '480p',
      aspectRatio: '16:9',
      support: sampleSupport,
    })

    expect(fix.reason).toBe('video_spec')
    expect(fix.current).toBe('15s · 480p · 16:9')
    expect(fix.choices).toEqual([
      { kind: 'video_spec', duration: 5, resolution: '720p', aspectRatio: '16:9' },
      { kind: 'video_spec', duration: 10, resolution: '720p', aspectRatio: '16:9' },
      { kind: 'video_spec', duration: 5, resolution: '1080p', aspectRatio: '16:9' },
      { kind: 'video_spec', duration: 10, resolution: '1080p', aspectRatio: '16:9' },
    ])
  })

  it('validates duration against durationsByResolution when resolution restricts durations', () => {
    const restricted: VideoModelSupport = {
      ...sampleSupport,
      durationsByResolution: { '720p': [5, 10], '1080p': [5] },
    }
    const fix = videoNodeFixChoices({
      requestedMode: 'first',
      duration: 10,
      resolution: '1080p',
      aspectRatio: '16:9',
      support: restricted,
    })

    expect(fix.reason).toBe('video_spec')
    expect(fix.current).toBe('10s · 1080p · 16:9')
    expect(fix.choices).toEqual([
      { kind: 'video_spec', duration: 5, resolution: '1080p', aspectRatio: '16:9' },
    ])
  })

  it('preserves valid duration when only aspect ratio is unsupported', () => {
    const restricted: VideoModelSupport = {
      ...sampleSupport,
      durationsByResolution: { '720p': [5, 10] },
    }
    const fix = videoNodeFixChoices({
      requestedMode: 'first',
      duration: 10,
      resolution: '720p',
      aspectRatio: '1:1',
      support: restricted,
    })

    expect(fix.reason).toBe('video_spec')
    expect(fix.choices).toEqual([
      { kind: 'video_spec', duration: 10, resolution: '720p', aspectRatio: '16:9' },
      { kind: 'video_spec', duration: 10, resolution: '720p', aspectRatio: '9:16' },
    ])
  })

  it('invalidates downstream reuse when upstream video node is blocked by videoFix', () => {
    const review = buildCanvasRunReview({
      nodes: [
        {
          id: 'v1',
          kind: 'video',
          label: 'Upstream Clip',
          dependencies: [],
          fresh: true,
          video: {
            requestedMode: 'frames',
            duration: 5,
            resolution: '720p',
            aspectRatio: '16:9',
            support: sampleSupport,
          },
        },
        {
          id: 'v2',
          kind: 'video',
          label: 'Downstream Clip',
          dependencies: ['v1'],
          fresh: true,
        },
      ],
    })

    expect(review.rows[0]?.state).toBe('blocked')
    expect(review.rows[1]?.state).toBe('run')
    expect(review.hasReusable).toBe(false)
  })

  it('sets shouldPromptReview=false when all nodes are clean run rows', () => {
    const review = buildCanvasRunReview({
      nodes: [
        { id: 'n1', kind: 'image', label: 'Shot 1', dependencies: [], fresh: false },
        { id: 'n2', kind: 'image', label: 'Shot 2', dependencies: [], fresh: false },
      ],
    })

    expect(review.hasBlocked).toBe(false)
    expect(review.hasReusable).toBe(false)
    expect(review.shouldPromptReview).toBe(false)
    expect(review.rows.every((r) => r.state === 'run')).toBe(true)
  })

  it('sets shouldPromptReview=true when any node is reusable or blocked', () => {
    const review = buildCanvasRunReview({
      nodes: [
        { id: 'n1', kind: 'image', label: 'Shot 1', dependencies: [], fresh: true },
        {
          id: 'v1',
          kind: 'video',
          label: 'Clip 1',
          dependencies: ['n1'],
          fresh: false,
          video: {
            requestedMode: 'frames',
            duration: 5,
            resolution: '720p',
            aspectRatio: '16:9',
            support: sampleSupport,
          },
        },
      ],
    })

    expect(review.hasReusable).toBe(true)
    expect(review.hasBlocked).toBe(true)
    expect(review.shouldPromptReview).toBe(true)
    expect(review.rows[0]?.state).toBe('reuse')
    expect(review.rows[1]?.state).toBe('blocked')
    expect(review.rows[1]?.choices.length).toBeGreaterThan(0)
  })
})
