import type { ObjectEntry, ObjectRangeReader, ObjectStore } from '../../lib/objectStore'

export class InMemoryObjectStore implements ObjectStore {
  readonly objects = new Map<string, { bytes: Uint8Array<ArrayBuffer>; contentType: string }>()
  readonly events: string[] = []
  /** 列举时报告的修改时间；没设的报 0（未知），与真实存储缺字段时一致。 */
  readonly modifiedAt = new Map<string, number>()
  writeFailuresRemaining = 0
  readFailuresRemaining = 0
  deleteFailuresRemaining = 0
  beforeDeletePrefix?: (prefix: string) => void | Promise<void>

  async write(
    key: string,
    bytes: Uint8Array,
    contentType: string,
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted()
    this.events.push(`write:${key}`)
    if (this.writeFailuresRemaining > 0) {
      this.writeFailuresRemaining--
      throw new Error('in-memory write failure')
    }
    this.objects.set(key, { bytes: Uint8Array.from(bytes), contentType })
  }

  async writeStream(key: string, stream: ReadableStream<Uint8Array>, contentType: string) {
    await this.write(key, new Uint8Array(await new Response(stream).arrayBuffer()), contentType)
  }

  async read(key: string): Promise<Uint8Array<ArrayBuffer>> {
    this.events.push(`read:${key}`)
    if (this.readFailuresRemaining > 0) {
      this.readFailuresRemaining--
      throw new Error('in-memory read failure')
    }
    const stored = this.objects.get(key)
    if (!stored) throw new Error(`missing object: ${key}`)
    return stored.bytes.slice()
  }

  async readUpTo(key: string, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
    this.events.push(`readUpTo:${key}:${maxBytes}`)
    if (this.readFailuresRemaining > 0) {
      this.readFailuresRemaining--
      throw new Error('in-memory read failure')
    }
    const stored = this.objects.get(key)
    if (!stored) throw new Error(`missing object: ${key}`)
    return stored.bytes.slice(0, maxBytes)
  }

  async open(key: string): Promise<ObjectRangeReader> {
    this.events.push(`open:${key}`)
    if (this.readFailuresRemaining > 0) {
      this.readFailuresRemaining--
      throw new Error('in-memory read failure')
    }
    const stored = this.objects.get(key)
    if (!stored) throw new Error(`missing object: ${key}`)
    const { bytes } = stored
    return {
      size: bytes.length,
      stream: (start, end) => {
        this.events.push(`stream:${key}:${start}-${end}`)
        return new Blob([bytes.slice(start, end + 1)]).stream()
      },
    }
  }

  async listPrefix(prefix: string): Promise<string[]> {
    this.events.push(`list:${prefix}`)
    return Array.from(this.objects.keys()).filter((key) => key.startsWith(prefix))
  }

  async listEntries(prefix: string): Promise<ObjectEntry[]> {
    this.events.push(`entries:${prefix}`)
    return Array.from(this.objects.entries())
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, stored]) => ({
        key,
        size: stored.bytes.length,
        lastModified: this.modifiedAt.get(key) ?? 0,
      }))
  }

  async deletePrefix(prefix: string): Promise<void> {
    this.events.push(`delete:${prefix}`)
    await this.beforeDeletePrefix?.(prefix)
    if (this.deleteFailuresRemaining > 0) {
      this.deleteFailuresRemaining--
      throw new Error('in-memory delete failure')
    }
    for (const key of this.objects.keys()) {
      if (key.startsWith(prefix)) this.objects.delete(key)
    }
  }

  async deleteObject(key: string): Promise<void> {
    this.events.push(`deleteObject:${key}`)
    await this.beforeDeletePrefix?.(key)
    if (this.deleteFailuresRemaining > 0) {
      this.deleteFailuresRemaining--
      throw new Error('in-memory delete failure')
    }
    this.objects.delete(key)
  }

  sign(key: string, method: 'GET' | 'PUT'): string {
    return `https://storage.test/${method.toLowerCase()}/${encodeURIComponent(key)}`
  }
}
