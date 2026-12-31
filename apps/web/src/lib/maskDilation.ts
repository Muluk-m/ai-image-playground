/** 一张二值蒙版：1 = 要改的像素。 */
export interface TargetMask {
  readonly data: Uint8Array
  readonly width: number
  readonly height: number
}

/** 圆形扩选。上下各扫一次，每列只需最近选中点的圆弦；行差分合并重叠区间。
 * 时间 O(width × height)，除结果外只需一行的空间，碎片选区也不会重复填充。
 */
export function dilateMask(mask: TargetMask, radius: number): TargetMask {
  if (radius <= 0) return mask
  const { width, height } = mask
  const reach = new Int32Array(Math.min(height, radius + 1))
  for (let dy = 0; dy < reach.length; dy++)
    reach[dy] = Math.floor(Math.sqrt(radius * radius - dy * dy))
  const data = new Uint8Array(width * height)
  const distance = new Int32Array(width)
  const delta = new Int32Array(width + 1)
  for (const step of [1, -1]) {
    distance.fill(radius + 1)
    for (let y = step === 1 ? 0 : height - 1; y >= 0 && y < height; y += step) {
      const row = y * width
      delta.fill(0)
      for (let x = 0; x < width; x++) {
        const dy = mask.data[row + x] ? 0 : distance[x]! + 1
        distance[x] = dy
        if (dy > radius) continue
        const dx = reach[dy]!
        const start = Math.max(0, x - dx)
        const end = Math.min(width, x + dx + 1)
        delta[start] = delta[start]! + 1
        delta[end] = delta[end]! - 1
      }
      let coverage = 0
      for (let x = 0; x < width; x++) {
        coverage += delta[x]!
        if (coverage) data[row + x] = 1
      }
    }
  }
  return { data, width, height }
}
