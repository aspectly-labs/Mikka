import {
  CHAT_AUDIO_EXTENSIONS,
  CHAT_DOCUMENT_EXTENSIONS,
  CHAT_FILE_BUFFERED_MAX_BYTES,
  CHAT_FILE_MAX_BYTES,
  CHAT_IMAGE_MAX_BYTES,
  CHAT_FILE_MAX_TEXT,
  CHAT_IMAGE_EXTENSIONS,
  CHAT_TEXT_EXTENSIONS,
  fileExtension,
  isChatRasterImageMediaType,
  supportedChatFile,
} from '@mikka/protocol/chat-attachments'

export class ChatFileError extends Error {
  constructor(
    readonly code:
      | 'unsupported'
      | 'tooLarge'
      | 'imageTooLarge'
      | 'unreadable'
      | 'tooLong'
      | 'notFound'
      | 'expired'
      | 'tooMany'
      | 'unavailable'
      | 'audioKeyRequired',
  ) {
    super(code)
  }
}
const MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  pdf: 'application/pdf',
  wav: 'audio/wav',
  mp3: 'audio/mpeg',
  mpeg: 'audio/mpeg',
  oga: 'audio/ogg',
  ogg: 'audio/ogg',
  flac: 'audio/flac',
  aac: 'audio/aac',
  m4a: 'audio/mp4',
  pcm: 'audio/pcm',
  mp4: 'audio/mp4',
  webm: 'audio/webm',
}
/** Safe non-inline MIME types for common binary, archive, media, design, and data files stored as raw attachments. */
const BINARY_MIME = new Map<string, string>([
  // Archives
  ['zip', 'application/zip'],
  ['tar', 'application/x-tar'],
  ['gz', 'application/gzip'],
  ['tgz', 'application/gzip'],
  ['bz2', 'application/x-bzip2'],
  ['xz', 'application/x-xz'],
  ['7z', 'application/x-7z-compressed'],
  ['rar', 'application/vnd.rar'],
  // Extended image & design formats (never inline, never sharp, never LLM vision)
  ['avif', 'image/avif'],
  ['heic', 'image/heic'],
  ['heif', 'image/heif'],
  ['bmp', 'image/bmp'],
  ['ico', 'image/x-icon'],
  ['tif', 'image/tiff'],
  ['tiff', 'image/tiff'],
  ['psd', 'image/vnd.adobe.photoshop'],
  ['ai', 'application/postscript'],
  ['fig', 'application/octet-stream'],
  ['sketch', 'application/octet-stream'],
  // Video
  ['mov', 'video/quicktime'],
  ['avi', 'video/x-msvideo'],
  ['mkv', 'video/x-matroska'],
  ['m4v', 'video/x-m4v'],
  // Data, fonts, certificates & common dev files
  ['sqlite', 'application/vnd.sqlite3'],
  ['sqlite3', 'application/vnd.sqlite3'],
  ['db', 'application/octet-stream'],
  ['parquet', 'application/vnd.apache.parquet'],
  ['wasm', 'application/wasm'],
  ['ttf', 'font/ttf'],
  ['otf', 'font/otf'],
  ['woff', 'font/woff'],
  ['woff2', 'font/woff2'],
  ['ics', 'text/calendar'],
  ['vcf', 'text/vcard'],
  ['eml', 'message/rfc822'],
  ['pem', 'application/x-pem-file'],
  ['crt', 'application/x-x509-ca-cert'],
  ['cer', 'application/pkix-cert'],
])
export function checkChatFileSize(name: string, inputType: string, size: number) {
  if (!Number.isSafeInteger(size) || size <= 0 || size > CHAT_FILE_MAX_BYTES)
    throw new ChatFileError('tooLarge')
  if (size > CHAT_IMAGE_MAX_BYTES &&
      (CHAT_IMAGE_EXTENSIONS.has(fileExtension(name)) || isChatRasterImageMediaType(inputType.toLowerCase())))
    throw new ChatFileError('imageTooLarge')
}

function isText(ext: string, inputType: string) {
  return CHAT_TEXT_EXTENSIONS.has(ext) ||
    (inputType.startsWith('text/') &&
      !CHAT_DOCUMENT_EXTENSIONS.has(ext) &&
      !CHAT_IMAGE_EXTENSIONS.has(ext) &&
      !CHAT_AUDIO_EXTENSIONS.has(ext) &&
      !BINARY_MIME.has(ext))
}

function isAudio(ext: string, inputType: string) {
  return CHAT_AUDIO_EXTENSIONS.has(ext) && !inputType.startsWith('video/')
}

export function needsChatFileExtraction(name: string, inputType: string, size: number) {
  const ext = fileExtension(name)
  return size <= CHAT_FILE_BUFFERED_MAX_BYTES &&
    (isText(ext, inputType) || CHAT_IMAGE_EXTENSIONS.has(ext) ||
      isAudio(ext, inputType) || CHAT_DOCUMENT_EXTENSIONS.has(ext))
}

export function binaryChatFileMediaType(name: string) {
  return BINARY_MIME.get(fileExtension(name)) ?? 'application/octet-stream'
}

export async function extractChatFile(
  name: string,
  inputType: string,
  data: Uint8Array,
): Promise<{ mediaType: string; text: string | null }> {
  if (!supportedChatFile(name, inputType)) throw new ChatFileError('unsupported')
  if (!data.length) throw new ChatFileError('unreadable')
  checkChatFileSize(name, inputType, data.length)
  const ext = fileExtension(name)
  if (isText(ext, inputType)) {
    let text: string
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(data)
    } catch (error) {
      throw Object.assign(new ChatFileError('unreadable'), { cause: error })
    }
    if (text.includes('\0')) throw new ChatFileError('unreadable')
    if (text.length > CHAT_FILE_MAX_TEXT) throw new ChatFileError('tooLong')
    return {
      mediaType:
        ext === 'md' || ext === 'markdown' || ext === 'mdx'
          ? 'text/markdown'
          : ext === 'svg'
            ? 'image/svg+xml'
            : 'text/plain',
      text,
    }
  }
  if (CHAT_IMAGE_EXTENSIONS.has(ext)) {
    const { default: sharp } = await import('sharp')
    let imageError: unknown
    const meta = await sharp(data, { limitInputPixels: 40_000_000 })
      .metadata()
      .catch((error: unknown) => { imageError = error; return null })
    if (!meta || !['png', 'jpeg', 'webp', 'gif'].includes(meta.format ?? ''))
      throw Object.assign(new ChatFileError('unreadable'), { cause: imageError })
    return { mediaType: MIME[meta.format === 'jpeg' ? 'jpg' : meta.format!], text: null }
  }
  if (isAudio(ext, inputType)) {
    if (ext !== 'pcm') {
      let audioError: unknown
      const { parseBuffer, TrackType } = await import('music-metadata')
      const meta = await parseBuffer(
        data,
        { mimeType: MIME[ext], size: data.length },
        { duration: true, skipCovers: true },
      ).catch((error: unknown) => { audioError = error; return null })
      if (
        !meta ||
        meta.format.trackInfo.some((track) => track.type === TrackType.video) ||
        !meta.format.numberOfChannels ||
        !meta.format.sampleRate
      )
        throw Object.assign(new ChatFileError('unreadable'), { cause: audioError })
    }
    return { mediaType: MIME[ext], text: null }
  }
  if (CHAT_DOCUMENT_EXTENSIONS.has(ext)) {
    try {
      let text: string
      if (ext === 'xls') {
        const xlsx = await import('@e965/xlsx')
        const book = xlsx.read(data, { type: 'array', cellDates: true })
        text = book.SheetNames.map(
          (sheet) => `# ${sheet}\n${xlsx.utils.sheet_to_csv(book.Sheets[sheet])}`,
        ).join('\n\n')
      } else {
        const { OfficeParser } = await import('officeparser')
        const doc = await OfficeParser.parseOffice(data, {
          fileType: ext as 'pdf',
          extractAttachments: false,
          decompressionLimits: { maxUncompressedBytes: 64 * 1024 * 1024, maxZipEntries: 5000 },
        })
        if (doc.warnings.some((warning) => /LIMIT|TRUNCATED/.test(warning.code)))
          throw new ChatFileError('tooLong')
        if (ext === 'xlsx' || ext === 'ods') {
          const sheets = [...doc.content],
            rendered: string[] = []
          for (const sheet of sheets) {
            doc.content = [sheet]
            rendered.push(
              `# ${sheet.type === 'sheet' ? (sheet.metadata?.sheetName ?? 'Sheet') : 'Sheet'}\n${(await doc.to('md', { includeImages: 'none' })).value}`,
            )
          }
          text = rendered.join('\n\n')
        } else text = (await doc.to('md', { includeImages: 'none' })).value as string
      }
      if (text.length > CHAT_FILE_MAX_TEXT) throw new ChatFileError('tooLong')
      if (!text.trim() && ext !== 'pdf') throw new ChatFileError('unreadable')
      return { mediaType: MIME[ext] ?? 'application/octet-stream', text: text.trim() || null }
    } catch (error) {
      if (error instanceof ChatFileError) throw error
      throw Object.assign(new ChatFileError('unreadable'), { cause: error })
    }
  }
  return { mediaType: binaryChatFileMediaType(name), text: null }
}

/** Enforce the declared upload budget while reading remote storage, before buffering the object. */
export async function boundedChatFileBytes(
  body: ReadableStream<Uint8Array>,
  expectedSize: number,
): Promise<Uint8Array<ArrayBuffer>> {
  if (expectedSize > CHAT_FILE_BUFFERED_MAX_BYTES) throw new ChatFileError('tooLarge')
  const reader = body.getReader()
  const bytes = new Uint8Array(expectedSize)
  let size = 0
  try {
    while (true) {
      const next = await reader.read()
      if (next.done) break
      if (size + next.value.length > expectedSize) {
        await reader.cancel()
        throw new ChatFileError('tooLarge')
      }
      bytes.set(next.value, size)
      size += next.value.length
    }
  } finally {
    reader.releaseLock()
  }
  if (size !== expectedSize) throw new ChatFileError('unreadable')
  return bytes
}
