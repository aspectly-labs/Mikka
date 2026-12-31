import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { strToU8, zipSync } from 'fflate'
import {
  CHAT_ARCHIVE_EXTENSIONS,
  CHAT_FILE_ACCEPT,
  CHAT_FILE_MAX_BYTES,
  CHAT_FILE_MAX_TEXT,
  CHAT_IMAGE_EXTENSIONS,
  chatFileContentDisposition,
  chatFileReference,
  isChatInlineMediaType,
  isChatRasterImageMediaType,
  splitChatFiles,
  supportedChatFile,
  withChatFiles,
} from '@mikka/protocol/chat-attachments'
import { boundedChatFileBytes, extractChatFile } from './extract'
import { referencesRunFile } from './run-reference'

test('only complete attachment references in materialized user content authorize a download', () => {
  const file = { id: 'abe1af18-2e11-48e7-b287-3884577d4620', name: '项目说明.md' }
  const text = withChatFiles('Read the attachment.', [file])
  const prompt = 'Continue the task.'
  assert.ok(referencesRunFile(file, { prompt: text }, []))
  assert.ok(referencesRunFile(file, { prompt }, [text]))
  for (const kind of ['request', 'message', 'task'] as const) {
    assert.ok(referencesRunFile(file, { prompt, inputContext: [{ kind, text }] }, []))
    assert.ok(referencesRunFile(file, { prompt, followUpContext: [{ kind, text }] }, []))
  }
  for (const kind of ['plan', 'evidence', 'brief', 'instructions', 'recovery'] as const)
    assert.equal(referencesRunFile(file, { prompt, inputContext: [{ kind, text }] }, []), false)
  for (const marker of [`[mikka-file:${file.id}:`, `[mikka-file:${file.id}:%ZZ]`, `[mikka-file:${file.id}:other.md]`])
    assert.equal(referencesRunFile(file, { prompt: marker }, []), false)
})

test('raster images have their own size limit before decoding', async () => {
  await assert.rejects(extractChatFile('large.png', 'image/png', new Uint8Array(21 * 1024 * 1024)), {
    code: 'imageTooLarge',
  })
})

const id = '10000000-0000-4000-8000-000000000001'
const file = { id, name: '中文需求说明 [最终版].md' }
test('file references preserve original names, whitespace, repeated sends and attachment-only messages', () => {
  for (const text of ['', 'hello ', '\n# Title\n\n中文\n']) {
    assert.deepEqual(splitChatFiles(withChatFiles(text, [file])), { text, files: [file] })
  }
  assert.equal(splitChatFiles('plain text ').text, 'plain text ')
  assert.equal(splitChatFiles(`${chatFileReference(file)}\n${chatFileReference(file)}`).files.length, 1)
  assert.equal(splitChatFiles('[mikka-file:not-an-id:name]').files.length, 0)
  assert.equal(splitChatFiles(`[mikka-file:${id}:%E0]`).files.length, 0)
})
test('Markdown and source formats preserve their original contents, including fences and Chinese', async () => {
  const content = '# 需求\n\n```ts\nconst value = 1\n```\n'
  for (const name of [
    'readme.md',
    'readme.markdown',
    'page.mdx',
    'file.cpp',
    'app.swift',
    'Dockerfile',
    '.env',
    'table.csv',
  ]) {
    assert.equal(supportedChatFile(name), true)
    assert.equal((await extractChatFile(name, '', strToU8(content))).text, content)
  }
  await assert.rejects(extractChatFile('bad.txt', '', new Uint8Array([255, 0, 254])), { code: 'unreadable' })
  await assert.rejects(extractChatFile('binary.txt', '', new Uint8Array([65, 0, 66])), { code: 'unreadable' })
  await assert.rejects(extractChatFile('long.md', '', strToU8('x'.repeat(CHAT_FILE_MAX_TEXT + 1))), {
    code: 'tooLong',
  })
})

const xml = (value: string) => strToU8(value)
const docx = () =>
  zipSync({
    '[Content_Types].xml': xml(
      '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    ),
    'word/document.xml': xml(
      '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Project document</w:t></w:r></w:p><w:p><w:r><w:t>第二段内容</w:t></w:r></w:p></w:body></w:document>',
    ),
  })
test('real DOCX bytes yield ordered document text', async () => {
  const result = await extractChatFile('project.docx', '', docx())
  assert.match(result.text!, /Project document[\s\S]*第二段内容/)
})
test('Excel XLSX and legacy XLS retain worksheet names, headers and values', async () => {
  const xlsx = await import('@e965/xlsx')
  const book = xlsx.utils.book_new()
  xlsx.utils.book_append_sheet(
    book,
    xlsx.utils.aoa_to_sheet([
      ['Project', 'Revenue'],
      ['Mikka', 1250],
    ]),
    'Q4',
  )
  for (const ext of ['xlsx', 'xls'] as const) {
    const data = xlsx.write(book, { type: 'buffer', bookType: ext === 'xls' ? 'biff8' : 'xlsx' })
    const result = await extractChatFile(`revenue.${ext}`, '', data)
    assert.match(result.text!, /Q4/)
    assert.match(result.text!, /Revenue/)
    assert.match(result.text!, /Mikka/)
    assert.match(result.text!, /1250/)
  }
})
test('RTF is decoded as document text', async () => {
  const result = await extractChatFile(
    'notes.rtf',
    '',
    xml('{\\rtf1\\ansi A real document\\par Second paragraph}'),
  )
  assert.match(result.text!, /A real document/)
  assert.match(result.text!, /Second paragraph/)
})
test('PowerPoint slides, OpenDocument and EPUB retain readable document content', async () => {
  const pptx = zipSync({
    '[Content_Types].xml': xml(
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/></Types>',
    ),
    'ppt/presentation.xml': xml(
      '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst></p:presentation>',
    ),
    'ppt/_rels/presentation.xml.rels': xml(
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/></Relationships>',
    ),
    ...Object.fromEntries(
      [1, 2].map((n) => [
        `ppt/slides/slide${n}.xml`,
        xml(
          `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Slide ${n} content</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
        ),
      ]),
    ),
  })
  assert.match(
    (await extractChatFile('slides.pptx', '', pptx)).text!,
    /Slide 1 content[\s\S]*Slide 2 content/,
  )
  for (const [ext, media, body] of [
    ['odt', 'text', '<office:text><text:p>OpenDocument content</text:p></office:text>'],
    [
      'odp',
      'presentation',
      '<office:presentation><draw:page draw:name="Slide 1"><draw:frame><draw:text-box><text:p>OpenDocument content</text:p></draw:text-box></draw:frame></draw:page></office:presentation>',
    ],
    [
      'ods',
      'spreadsheet',
      '<office:spreadsheet><table:table table:name="Q4"><table:table-row><table:table-cell office:value-type="string"><text:p>OpenDocument content</text:p></table:table-cell></table:table-row></table:table></office:spreadsheet>',
    ],
  ]) {
    const bytes = zipSync({
      mimetype: xml(`application/vnd.oasis.opendocument.${media}`),
      'content.xml': xml(
        `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"><office:body>${body}</office:body></office:document-content>`,
      ),
    })
    assert.match((await extractChatFile(`document.${ext}`, '', bytes)).text!, /OpenDocument content/)
  }
  const epub = zipSync({
    mimetype: xml('application/epub+zip'),
    'META-INF/container.xml': xml(
      '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    ),
    'OEBPS/content.opf': xml(
      '<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata/><manifest><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="chapter"/></spine></package>',
    ),
    'OEBPS/chapter.xhtml': xml(
      '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Book</title></head><body><h1>Book content</h1><p>A real chapter.</p></body></html>',
    ),
  })
  assert.match((await extractChatFile('book.epub', '', epub)).text!, /Book content[\s\S]*A real chapter/)
})
test('PDF extracts real page text and valid audio bytes are distinguished from corrupt uploads', async () => {
  const stream = 'BT /F1 18 Tf 50 700 Td (Project PDF content) Tj ET'
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ]
  let pdf = '%PDF-1.4\n',
    offsets = [0]
  for (const [index, object] of objects.entries()) {
    offsets.push(pdf.length)
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`
  }
  const xref = pdf.length
  pdf += `xref\n0 6\n0000000000 65535 f \n${offsets
    .slice(1)
    .map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`)
    .join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  assert.match((await extractChatFile('paper.pdf', '', xml(pdf))).text!, /Project PDF content/)
  const wav = Buffer.alloc(16044)
  wav.write('RIFF')
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(8000, 24)
  wav.writeUInt32LE(16000, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(16000, 40)
  assert.equal((await extractChatFile('meeting.wav', 'audio/wav', wav)).mediaType, 'audio/wav')
})
test('actual PNG pixels are accepted and invalid image/audio/document bytes are rejected', async () => {
  const sharp = (await import('sharp')).default
  const png = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#123456' } })
    .png()
    .toBuffer()
  assert.equal((await extractChatFile('screenshot.png', 'image/png', png)).mediaType, 'image/png')
  for (const name of ['fake.png', 'fake.mp3', 'fake.pdf', 'fake.docx'])
    await assert.rejects(extractChatFile(name, '', strToU8('not that format')), { code: 'unreadable' })
  // Spoofing text/plain on a raster image filename must still fail sharp validation.
  await assert.rejects(
    extractChatFile('disguised.png', 'text/plain', strToU8('<svg><script>alert(1)</script></svg>')),
    { code: 'unreadable' },
  )
  await assert.rejects(
    extractChatFile('disguised.png', 'image/png', strToU8('<svg><script>alert(1)</script></svg>')),
    { code: 'unreadable' },
  )
})

test('extension allowlist is removed: any valid filename is accepted while invalid names and bounds fail closed', async () => {
  assert.equal(CHAT_FILE_ACCEPT, '', 'OS file pickers must not filter out valid file types')
  assert.deepEqual([...CHAT_IMAGE_EXTENSIONS].sort(), ['gif', 'jpeg', 'jpg', 'png', 'webp'])
  assert.equal(CHAT_IMAGE_EXTENSIONS.has('svg'), false)
  assert.equal(CHAT_ARCHIVE_EXTENSIONS.has('zip'), true)

  for (const valid of [
    'archive.zip',
    'release.tar.gz',
    'logo.svg',
    'backup.7z',
    'bundle.rar',
    'clip.mov',
    'photo.avif',
    'IMG_001.HEIC',
    'design.fig',
    'local.sqlite',
    'module.wasm',
    'blob.bin',
    'custom.xyz',
    'program.exe',
    'Dockerfile',
    'Makefile',
    'README',
    'v1..v2.diff',
    '中文压缩包.zip',
  ]) {
    assert.equal(supportedChatFile(valid), true, `expected ${valid} to be accepted`)
  }
  for (const invalid of [
    '',
    '   ',
    '.',
    '..',
    '../secret.txt',
    'dir/file.zip',
    'dir\\file.zip',
    'bad\0name.zip',
    'line\nbreak.txt',
    'del\x7fname.txt',
    'a'.repeat(256),
  ]) {
    assert.equal(supportedChatFile(invalid), false, `expected ${JSON.stringify(invalid)} to be rejected`)
    await assert.rejects(extractChatFile(invalid, '', strToU8('x')), { code: 'unsupported' })
  }

  await assert.rejects(extractChatFile('empty.zip', 'application/zip', new Uint8Array()), {
    code: 'unreadable',
  })
  await assert.rejects(
    extractChatFile('oversized.zip', 'application/zip', new Uint8Array(CHAT_FILE_MAX_BYTES + 1)),
    { code: 'tooLarge' },
  )
})

test('SVG extracts safe UTF-8 text and is never treated as inline or raster vision image', async () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><circle r="5"/></svg>'
  const extracted = await extractChatFile('icon.svg', 'image/svg+xml', strToU8(svg))
  assert.equal(extracted.mediaType, 'image/svg+xml')
  assert.equal(extracted.text, svg)
  assert.equal(isChatRasterImageMediaType(extracted.mediaType), false)
  assert.equal(isChatInlineMediaType(extracted.mediaType), false)
  assert.match(chatFileContentDisposition('icon.svg', extracted.mediaType, false), /^attachment;/)
  assert.match(chatFileContentDisposition('icon.svg', extracted.mediaType, true), /^attachment;/)

  await assert.rejects(extractChatFile('corrupt.svg', 'image/svg+xml', new Uint8Array([0xff, 0x00, 0xfe])), {
    code: 'unreadable',
  })
  await assert.rejects(
    extractChatFile('huge.svg', 'image/svg+xml', strToU8('<svg>' + 'a'.repeat(CHAT_FILE_MAX_TEXT) + '</svg>')),
    { code: 'tooLong' },
  )
})

test('archives, extended media/design/data, unknown extensions, and extensionless files store cleanly as non-inline binaries', async () => {
  const zipBytes = zipSync({ 'hello.txt': strToU8('hi') })
  const binary = new Uint8Array([0x00, 0x01, 0x02, 0xff, 0xfe])
  const cases: readonly [string, string, Uint8Array, string][] = [
    ['bundle.zip', 'application/zip', zipBytes, 'application/zip'],
    ['mislabeled.zip', 'text/plain', zipBytes, 'application/zip'],
    ['archive.tar', '', binary, 'application/x-tar'],
    ['archive.tar.gz', 'application/gzip', binary, 'application/gzip'],
    ['archive.tgz', '', binary, 'application/gzip'],
    ['archive.tar.bz2', '', binary, 'application/x-bzip2'],
    ['archive.tar.xz', '', binary, 'application/x-xz'],
    ['archive.7z', '', binary, 'application/x-7z-compressed'],
    ['archive.rar', '', binary, 'application/vnd.rar'],
    ['photo.avif', 'image/avif', binary, 'image/avif'],
    ['photo.heic', 'image/heic', binary, 'image/heic'],
    ['photo.heif', '', binary, 'image/heif'],
    ['bitmap.bmp', 'image/bmp', binary, 'image/bmp'],
    ['favicon.ico', 'image/x-icon', binary, 'image/x-icon'],
    ['scan.tiff', 'image/tiff', binary, 'image/tiff'],
    ['layers.psd', '', binary, 'image/vnd.adobe.photoshop'],
    ['vector.ai', '', binary, 'application/postscript'],
    ['screen.fig', '', binary, 'application/octet-stream'],
    ['screen.sketch', '', binary, 'application/octet-stream'],
    ['demo.mov', 'video/quicktime', binary, 'video/quicktime'],
    ['clip.avi', '', binary, 'video/x-msvideo'],
    ['clip.mkv', '', binary, 'video/x-matroska'],
    ['clip.m4v', '', binary, 'video/x-m4v'],
    ['app.sqlite', '', binary, 'application/vnd.sqlite3'],
    ['app.sqlite3', '', binary, 'application/vnd.sqlite3'],
    ['data.db', '', binary, 'application/octet-stream'],
    ['table.parquet', '', binary, 'application/vnd.apache.parquet'],
    ['module.wasm', '', binary, 'application/wasm'],
    ['font.woff2', '', binary, 'font/woff2'],
    ['event.ics', '', binary, 'text/calendar'],
    ['contact.vcf', '', binary, 'text/vcard'],
    ['mail.eml', '', binary, 'message/rfc822'],
    ['cert.pem', '', binary, 'application/x-pem-file'],
    ['cert.crt', '', binary, 'application/x-x509-ca-cert'],
    ['cert.cer', '', binary, 'application/pkix-cert'],
    ['payload.bin', '', binary, 'application/octet-stream'],
    ['custom.xyz', '', binary, 'application/octet-stream'],
    ['program.exe', '', binary, 'application/octet-stream'],
    ['README', '', binary, 'application/octet-stream'],
    ['proto.toString', '', binary, 'application/octet-stream'],
    ['proto.constructor', '', binary, 'application/octet-stream'],
  ]
  for (const [name, inputType, bytes, expectedMediaType] of cases) {
    const extracted = await extractChatFile(name, inputType, bytes)
    assert.deepEqual(extracted, { mediaType: expectedMediaType, text: null }, name)
    assert.equal(isChatRasterImageMediaType(extracted.mediaType), false, `${name} must not enter sharp/vision`)
    assert.equal(isChatInlineMediaType(extracted.mediaType), false, `${name} must never serve inline`)
    assert.match(chatFileContentDisposition(name, extracted.mediaType, false), /^attachment;/)
  }

  // Extensionless text files with text/* MIME type still extract UTF-8 text safely.
  const readmeText = await extractChatFile('README', 'text/plain', strToU8('hello world\n'))
  assert.deepEqual(readmeText, { mediaType: 'text/plain', text: 'hello world\n' })
  assert.equal(isChatInlineMediaType(readmeText.mediaType), false)

  // Verified raster images, PDFs, and audio keep inline serving unless ?download is requested.
  for (const inlineType of ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'application/pdf', 'audio/wav']) {
    assert.equal(isChatInlineMediaType(inlineType), true, inlineType)
    assert.match(chatFileContentDisposition('sample', inlineType, false), /^inline;/)
    assert.match(chatFileContentDisposition('sample', inlineType, true), /^attachment;/)
  }

  // Store & route must enforce strict raster vision & attachment disposition invariants.
  const storeSource =
    readFileSync(new URL('./store.ts', import.meta.url), 'utf8') +
    '\n' +
    readFileSync(new URL('./content.ts', import.meta.url), 'utf8')
  const routeSource = readFileSync(new URL('../../app/api/chat/attachments/[id]/route.ts', import.meta.url), 'utf8')
  assert.equal(storeSource.includes("file.mediaType.startsWith('image/')"), false)
  assert.match(storeSource, /isChatRasterImageMediaType\(file\.mediaType\)/)
  assert.match(storeSource, /chatFileContentDisposition\(/)
  assert.match(routeSource, /chatFileContentDisposition\(/)
  assert.match(routeSource, /'X-Content-Type-Options':\s*'nosniff'/)
  assert.match(routeSource, /'Content-Security-Policy':\s*"default-src 'none'; sandbox"/)
})

test('remote object bytes are bounded while streaming, even without a trustworthy Content-Length', async () => {
  let cancelled = false,
    produced = 0
  const oversized = new ReadableStream<Uint8Array>({
    pull(controller) {
      produced++
      controller.enqueue(new Uint8Array(1024))
    },
    cancel() {
      cancelled = true
    },
  })
  await assert.rejects(boundedChatFileBytes(oversized, 10), { code: 'tooLarge' })
  assert.equal(cancelled, true)
  assert.ok(produced < 4, 'the oversized object is cancelled before being buffered')
  await assert.rejects(boundedChatFileBytes(new Blob(['short']).stream(), 10), { code: 'unreadable' })
  assert.deepEqual(
    Buffer.from(await boundedChatFileBytes(new Blob(['exact']).stream(), 5)),
    Buffer.from('exact'),
  )
})
