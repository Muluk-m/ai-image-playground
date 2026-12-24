/**
 * Zero-dependency Web Crypto AWS Signature Version 4 signer for S3-compatible
 * Cloudflare R2 read requests (GET / HEAD with empty payload).
 */

const EMPTY_PAYLOAD_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
const SERVICE = 's3'
const encoder = new TextEncoder()

export interface SigV4Credentials {
  accessKeyId: string
  secretAccessKey: string
  region: string
}

export interface SignedS3Request {
  url: string
  headers: Record<string, string>
}

/** RFC 3986 percent-encoding required by AWS SigV4 canonical URI rules. */
export function encodeS3PathSegment(segment: string): string {
  return encodeURIComponent(segment).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  )
}

export function encodeS3ObjectPath(bucket: string, key: string): string {
  const encodedBucket = encodeS3PathSegment(bucket)
  const encodedKey = key
    .split('/')
    .map((segment) => encodeS3PathSegment(segment))
    .join('/')
  return `/${encodedBucket}/${encodedKey}`
}

function toHex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('')
}

async function sha256Hex(input: string): Promise<string> {
  return toHex(await crypto.subtle.digest('SHA-256', encoder.encode(input)))
}

async function hmacSha256(
  key: ArrayBuffer | Uint8Array<ArrayBuffer>,
  data: string,
): Promise<ArrayBuffer> {
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    key,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  return crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(data))
}

function formatAmzDate(now: Date): { amzDate: string; dateStamp: string } {
  const iso = now.toISOString().replace(/[:-]|\.\d{3}/g, '')
  return { amzDate: iso, dateStamp: iso.slice(0, 8) }
}

/**
 * Build and sign an S3 GET/HEAD request against an R2 S3 endpoint.
 * Query string is always empty so canonical query string stays deterministic.
 */
export async function signR2ReadRequest(input: {
  method: 'GET' | 'HEAD'
  endpoint: string
  bucket: string
  key: string
  credentials: SigV4Credentials
  now?: Date
}): Promise<SignedS3Request> {
  const base = new URL(input.endpoint)
  const canonicalUri = encodeS3ObjectPath(input.bucket, input.key)
  const targetUrl = new URL(canonicalUri, base.origin)
  const { amzDate, dateStamp } = formatAmzDate(input.now ?? new Date())
  const region = input.credentials.region || 'auto'
  const host = targetUrl.host

  const canonicalHeaders =
    `host:${host}\n` +
    `x-amz-content-sha256:${EMPTY_PAYLOAD_SHA256}\n` +
    `x-amz-date:${amzDate}\n`
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date'
  const canonicalRequest = [
    input.method,
    canonicalUri,
    '',
    canonicalHeaders,
    signedHeaders,
    EMPTY_PAYLOAD_SHA256,
  ].join('\n')

  const scope = `${dateStamp}/${region}/${SERVICE}/aws4_request`
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, await sha256Hex(canonicalRequest)].join(
    '\n',
  )

  const kDate = await hmacSha256(
    encoder.encode(`AWS4${input.credentials.secretAccessKey}`),
    dateStamp,
  )
  const kRegion = await hmacSha256(kDate, region)
  const kService = await hmacSha256(kRegion, SERVICE)
  const kSigning = await hmacSha256(kService, 'aws4_request')
  const signature = toHex(await hmacSha256(kSigning, stringToSign))

  return {
    url: targetUrl.href,
    headers: {
      'x-amz-content-sha256': EMPTY_PAYLOAD_SHA256,
      'x-amz-date': amzDate,
      authorization:
        `AWS4-HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${scope}, ` +
        `SignedHeaders=${signedHeaders}, Signature=${signature}`,
    },
  }
}
