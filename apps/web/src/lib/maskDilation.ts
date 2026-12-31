/** 一张二值蒙版：1 = 要改的像素。 */
export interface TargetMask {
  readonly data: Uint8Array
  readonly width: number
  readonly height: number
}

/** 按原图像素做圆形膨胀。对连续选中的横线段一次填充，避免逐像素遍历整个圆。 */
export function dilateMask(mask: TargetMask, radius: number): TargetMask {
  if (radius <= 0) return mask
  const { width, height } = mask
  const offsets: number[] = []
  for (let dy = -radius; dy <= radius; dy++)
    offsets.push(Math.floor(Math.sqrt(radius * radius - dy * dy)))
  const data = new Uint8Array(width * height)
  for (let y = 0; y < height; y++) {
    const row = y * width
    for (let x = 0; x < width; x++) {
      if (!mask.data[row + x]) continue
      const start = x
      while (x + 1 < width && mask.data[row + x + 1]) x++
      for (let dy = Math.max(-radius, -y); dy <= Math.min(radius, height - 1 - y); dy++) {
        const target = (y + dy) * width
        const dx = offsets[dy + radius]!
        data.fill(1, target + Math.max(0, start - dx), target + Math.min(width, x + dx + 1))
      }
    }
  }
  return { data, width, height }
}
