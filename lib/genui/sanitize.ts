import { MAX_PREVIEW_BYTES } from './mcp-app'

const STATIC_PREVIEW_CSP = [
  "default-src 'none'",
  "script-src 'none'",
  "style-src 'unsafe-inline'",
  'img-src data: blob:',
  'font-src data:',
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "object-src 'none'",
  "media-src 'none'",
].join('; ')

const INTERACTIVE_PREVIEW_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  'img-src data: blob:',
  'font-src data:',
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "object-src 'none'",
  "media-src 'none'",
].join('; ')

const MAX_SVG_NODES = 2_000
const MAX_SVG_DEPTH = 32
const MAX_SVG_USE_COUNT = 32
const SVG_NS = 'http://www.w3.org/2000/svg'
const XLINK_NS = 'http://www.w3.org/1999/xlink'
const SAFE_ID_RE = /^[A-Za-z_][\w.-]*$/
const SAFE_FRAGMENT_RE = /^#([A-Za-z_][\w.-]*)$/
const SAFE_URL_FRAGMENT_RE = /^url\(\s*#([A-Za-z_][\w.-]*)\s*\)$/i
const UNSAFE_ATTR_VALUE_RE = new RegExp(
  '\\\\|expression\\s*\\(|' + ['java', 'script:'].join('') + '|vbscript:|@import',
  'i',
)

const ALLOWED_SVG_TAGS = new Set([
  'svg', 'g', 'defs', 'title', 'desc', 'symbol',
  'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'path',
  'text', 'tspan', 'linearGradient', 'radialGradient', 'stop',
  'clipPath', 'mask', 'pattern', 'marker', 'use',
])

const ALLOWED_SVG_ATTRS = new Set([
  'id', 'viewBox', 'width', 'height', 'x', 'y', 'x1', 'y1', 'x2', 'y2',
  'cx', 'cy', 'r', 'rx', 'ry', 'd', 'points', 'dx', 'dy', 'transform',
  'fill', 'fill-opacity', 'fill-rule', 'stroke', 'stroke-width', 'stroke-opacity',
  'stroke-linecap', 'stroke-linejoin', 'stroke-dasharray', 'stroke-dashoffset',
  'stroke-miterlimit', 'opacity', 'color', 'font-family', 'font-size', 'font-weight',
  'font-style', 'text-anchor', 'dominant-baseline', 'letter-spacing', 'word-spacing',
  'offset', 'stop-color', 'stop-opacity', 'gradientUnits', 'gradientTransform',
  'spreadMethod', 'fx', 'fy', 'fr', 'patternUnits', 'patternContentUnits',
  'patternTransform', 'clipPathUnits', 'maskUnits', 'maskContentUnits',
  'markerWidth', 'markerHeight', 'refX', 'refY', 'orient', 'markerUnits',
  'preserveAspectRatio', 'clip-rule', 'visibility', 'display', 'vector-effect',
  'paint-order', 'aria-label', 'role', 'focusable',
])

const FRAGMENT_URL_ATTRS = new Set(['clip-path', 'mask', 'marker-start', 'marker-mid', 'marker-end'])
const HREF_ALLOWED_TAGS = new Set(['use', 'linearGradient', 'radialGradient', 'pattern'])
const TEXT_CONTAINER_TAGS = new Set(['title', 'desc', 'text', 'tspan'])
const STRIP_HTML_TAGS = new Set(['base', 'meta', 'head', 'html', 'body'])
const SCRIPT_CLOSE_RE = /<\/script(?=[\s/>])/i
const STYLE_CLOSE_RE = /<\/style(?=[\s/>])/i
const encoder = new TextEncoder()

export const utf8ByteLength = (text: string): number => encoder.encode(text).byteLength

type HtmlSanitizationResult =
  | { ok: true; html: string; byteLength: number; csp: string; interactive: boolean }
  | { ok: false; reason: 'empty' | 'too_large' }

type SvgSanitizationResult =
  | { ok: true; svg: string; byteLength: number }
  | { ok: false; reason: 'empty' | 'too_large' | 'invalid_svg' }

function scanTagEnd(src: string, start: number): number {
  let quote: string | null = null
  for (let i = start + 1; i < src.length; i += 1) {
    const ch = src[i]
    if (quote) {
      if (ch === quote) quote = null
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '>') {
      return i
    }
  }
  return -1
}

function consumeRawtextElement(
  src: string,
  start: number,
  tag: 'script' | 'style',
  drop: boolean,
): { emitted: string; nextIndex: number } {
  const openEnd = scanTagEnd(src, start)
  if (openEnd < 0) return { emitted: '', nextIndex: src.length }
  const contentStart = openEnd + 1
  const closeRe = tag === 'script' ? SCRIPT_CLOSE_RE : STYLE_CLOSE_RE
  const closeMatch = closeRe.exec(src.slice(contentStart))
  const closeStart = closeMatch ? contentStart + closeMatch.index : src.length
  const closeEnd = closeMatch ? scanTagEnd(src, closeStart) : -1
  const nextIndex = closeMatch ? (closeEnd < 0 ? src.length : closeEnd + 1) : src.length
  if (drop) return { emitted: '', nextIndex }
  const openTag = src.slice(start, contentStart)
  const rawBody = src.slice(contentStart, closeStart)
  return { emitted: `${openTag}${rawBody}</${tag}>`, nextIndex }
}

function stripDangerousHtmlPass(src: string, stripScripts: boolean): string {
  let out = ''
  let i = 0
  while (i < src.length) {
    if (src.startsWith('<!--', i)) {
      const end = src.indexOf('-->', i + 4)
      i = end < 0 ? src.length : end + 3
      continue
    }
    if (src[i] === '<') {
      if (/^<!doctype\b/i.test(src.slice(i, i + 10))) {
        const end = scanTagEnd(src, i)
        i = end < 0 ? src.length : end + 1
        continue
      }
      const match = /^<(\/?)([a-zA-Z][\w:-]*)(?=[\s/>]|$)/.exec(src.slice(i, i + 32))
      if (match) {
        const isClosing = Boolean(match[1])
        const tag = match[2].toLowerCase()
        if (!isClosing && (tag === 'script' || tag === 'style')) {
          const consumed = consumeRawtextElement(src, i, tag, stripScripts && tag === 'script')
          out += consumed.emitted
          i = consumed.nextIndex
          continue
        }
        if (STRIP_HTML_TAGS.has(tag) || (stripScripts && tag === 'script')) {
          const end = scanTagEnd(src, i)
          i = end < 0 ? src.length : end + 1
          continue
        }
      }
    }
    out += src[i]
    i += 1
  }
  return out
}

function stripDangerousHeadTags(html: string, stripScripts: boolean): string {
  let current = html
  for (;;) {
    const next = stripDangerousHtmlPass(current, stripScripts)
    if (next === current) return next
    current = next
  }
}

/** Validate and sanitize a Layer 2 HTML widget against size, dangerous head tags, and CSP policy. */
export function sanitizeHtmlWidget(raw: string, options: { interactive?: boolean } = {}): HtmlSanitizationResult {
  const trimmed = raw.trim()
  if (!trimmed) return { ok: false, reason: 'empty' }
  if (utf8ByteLength(trimmed) > MAX_PREVIEW_BYTES) return { ok: false, reason: 'too_large' }
  const interactive = Boolean(options.interactive)
  const html = stripDangerousHeadTags(trimmed, !interactive).trim()
  if (!html) return { ok: false, reason: 'empty' }
  const byteLength = utf8ByteLength(html)
  if (byteLength > MAX_PREVIEW_BYTES) return { ok: false, reason: 'too_large' }
  return {
    ok: true,
    html,
    byteLength,
    csp: interactive ? INTERACTIVE_PREVIEW_CSP : STATIC_PREVIEW_CSP,
    interactive,
  }
}

type XmlElement = { tag: string; attrs: Map<string, string>; children: (XmlElement | string)[] }
type ParserState = { src: string; pos: number; nodes: number }

function decodeXmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_m, ref: string) => {
    if (ref === 'amp') return '&'
    if (ref === 'lt') return '<'
    if (ref === 'gt') return '>'
    if (ref === 'quot') return '"'
    if (ref === 'apos') return "'"
    const code = ref.startsWith('#x') ? Number.parseInt(ref.slice(2), 16) : Number.parseInt(ref.slice(1), 10)
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
  })
}

const escapeXmlText = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const escapeXmlAttr = (value: string) => escapeXmlText(value).replace(/"/g, '&quot;').replace(/'/g, '&#39;')

function skipWsAndComments(st: ParserState): boolean {
  while (st.pos < st.src.length) {
    while (st.pos < st.src.length && /\s/.test(st.src[st.pos])) st.pos += 1
    if (st.src.startsWith('<!--', st.pos)) {
      const end = st.src.indexOf('-->', st.pos + 4)
      if (end < 0) return false
      st.pos = end + 3
      continue
    }
    break
  }
  return true
}

function readXmlName(st: ParserState): string | null {
  const start = st.pos
  if (start >= st.src.length || !/[A-Za-z_:]/.test(st.src[start])) return null
  st.pos += 1
  while (st.pos < st.src.length && /[\w:.-]/.test(st.src[st.pos])) st.pos += 1
  return st.src.slice(start, st.pos)
}

function parseAttributes(st: ParserState): Map<string, string> | null {
  const attrs = new Map<string, string>()
  while (st.pos < st.src.length) {
    while (st.pos < st.src.length && /\s/.test(st.src[st.pos])) st.pos += 1
    if (st.src[st.pos] === '>' || st.src.startsWith('/>', st.pos)) return attrs
    const name = readXmlName(st)
    if (!name || attrs.has(name)) return null
    while (st.pos < st.src.length && /\s/.test(st.src[st.pos])) st.pos += 1
    if (st.src[st.pos] !== '=') return null
    st.pos += 1
    while (st.pos < st.src.length && /\s/.test(st.src[st.pos])) st.pos += 1
    const quote = st.src[st.pos]
    if (quote !== '"' && quote !== "'") return null
    st.pos += 1
    const close = st.src.indexOf(quote, st.pos)
    if (close < 0) return null
    const rawVal = st.src.slice(st.pos, close)
    if (rawVal.includes('<')) return null
    attrs.set(name, decodeXmlEntities(rawVal))
    st.pos = close + 1
  }
  return null
}

function parseXmlElement(st: ParserState, depth: number): XmlElement | null {
  if (depth > MAX_SVG_DEPTH || ++st.nodes > MAX_SVG_NODES || st.src[st.pos] !== '<') return null
  st.pos += 1
  const tag = readXmlName(st)
  if (!tag) return null
  const attrs = parseAttributes(st)
  if (!attrs) return null
  if (st.src.startsWith('/>', st.pos)) { st.pos += 2; return { tag, attrs, children: [] } }
  if (st.src[st.pos] !== '>') return null
  st.pos += 1
  const children: (XmlElement | string)[] = []
  while (st.pos < st.src.length) {
    if (st.src.startsWith('<!--', st.pos)) {
      const end = st.src.indexOf('-->', st.pos + 4)
      if (end < 0) return null
      st.pos = end + 3
      continue
    }
    if (st.src.startsWith('</', st.pos)) {
      st.pos += 2
      const closeTag = readXmlName(st)
      while (st.pos < st.src.length && /\s/.test(st.src[st.pos])) st.pos += 1
      if (closeTag !== tag || st.src[st.pos] !== '>') return null
      st.pos += 1
      return { tag, attrs, children }
    }
    if (st.src[st.pos] === '<') {
      if (st.src.startsWith('<!', st.pos) || st.src.startsWith('<?', st.pos)) return null
      const child = parseXmlElement(st, depth + 1)
      if (!child) return null
      children.push(child)
      continue
    }
    const nextTag = st.src.indexOf('<', st.pos)
    if (nextTag < 0) return null
    const text = decodeXmlEntities(st.src.slice(st.pos, nextTag))
    if (text.trim()) children.push(text)
    st.pos = nextTag
  }
  return null
}

function parseStrictXml(raw: string): XmlElement | null {
  let src = raw.trim()
  if (src.startsWith('<?xml')) {
    const end = src.indexOf('?>')
    if (end < 0) return null
    src = src.slice(end + 2)
  }
  if (/<!(?:DOCTYPE|ENTITY|ELEMENT|ATTLIST|NOTATION|\[CDATA\[)|<\?/i.test(src)) return null
  const st: ParserState = { src, pos: 0, nodes: 0 }
  if (!skipWsAndComments(st) || st.src[st.pos] !== '<') return null
  const root = parseXmlElement(st, 1)
  return root && skipWsAndComments(st) && st.pos === st.src.length ? root : null
}

function sanitizeSvgAttr(tag: string, name: string, value: string): [string, string] | null {
  const trimmed = value.trim()
  if (name === 'xmlns') return trimmed === SVG_NS ? ['xmlns', SVG_NS] : null
  if (name === 'href' || name === 'xlink:href') {
    if (!HREF_ALLOWED_TAGS.has(tag)) return null
    const match = SAFE_FRAGMENT_RE.exec(trimmed)
    return match ? ['href', '#' + match[1]] : null
  }
  if (name.includes(':') || !ALLOWED_SVG_ATTRS.has(name) || UNSAFE_ATTR_VALUE_RE.test(trimmed)) return null
  if (name === 'id') return SAFE_ID_RE.test(trimmed) ? ['id', trimmed] : null
  if (FRAGMENT_URL_ATTRS.has(name)) {
    if (trimmed.toLowerCase() === 'none') return [name, 'none']
    const match = SAFE_URL_FRAGMENT_RE.exec(trimmed)
    return match ? [name, `url(#${match[1]})`] : null
  }
  if ((name === 'fill' || name === 'stroke') && /url\s*\(/i.test(trimmed)) {
    const match = SAFE_URL_FRAGMENT_RE.exec(trimmed)
    return match ? [name, `url(#${match[1]})`] : null
  }
  return [name, value]
}

type SvgCtx = { useCount: number; definedIds: Set<string>; usedRefs: string[]; containsUseIds: Set<string> }

function sanitizeSvgNode(node: XmlElement, inDef: boolean, ancestors: readonly string[], ctx: SvgCtx): XmlElement | null {
  if (node.tag.includes(':') || !ALLOWED_SVG_TAGS.has(node.tag)) return null
  for (const [k, v] of node.attrs) {
    if (k === 'xmlns' && v.trim() !== SVG_NS) return null
    if (k === 'xmlns:xlink' && v.trim() !== XLINK_NS) return null
    if (k.startsWith('xmlns:') && k !== 'xmlns:xlink') return null
  }
  if (node.tag === 'use' && (inDef || ++ctx.useCount > MAX_SVG_USE_COUNT)) {
    for (const id of ancestors) ctx.containsUseIds.add(id)
    return null
  }
  const cleanAttrs = new Map<string, string>()
  let ownId: string | null = null
  for (const [k, v] of node.attrs) {
    const safe = sanitizeSvgAttr(node.tag, k, v)
    if (!safe) continue
    if (safe[0] === 'id') ownId = safe[1]
    cleanAttrs.set(safe[0], safe[1])
  }
  if (node.tag === 'use') {
    const href = cleanAttrs.get('href')
    if (!href) return null
    ctx.usedRefs.push(href.slice(1))
    for (const id of ancestors) ctx.containsUseIds.add(id)
    if (ownId) ctx.containsUseIds.add(ownId)
  }
  if (ownId) ctx.definedIds.add(ownId)
  const nextInDef = inDef || node.tag === 'defs' || node.tag === 'symbol'
  const nextAncestors = ownId ? [...ancestors, ownId] : ancestors
  const cleanChildren: (XmlElement | string)[] = []
  for (const child of node.children) {
    if (typeof child === 'string') {
      if (TEXT_CONTAINER_TAGS.has(node.tag)) cleanChildren.push(child)
    } else {
      const safeChild = sanitizeSvgNode(child, nextInDef, nextAncestors, ctx)
      if (safeChild) cleanChildren.push(safeChild)
    }
  }
  return { tag: node.tag, attrs: cleanAttrs, children: cleanChildren }
}

function serializeXmlElement(el: XmlElement): string {
  let out = '<' + el.tag
  for (const [k, v] of el.attrs) out += ` ${k}="${escapeXmlAttr(v)}"`
  if (!el.children.length) return out + '/>'
  out += '>'
  for (const child of el.children) out += typeof child === 'string' ? escapeXmlText(child) : serializeXmlElement(child)
  return `${out}</${el.tag}>`
}

/** Strict allowlist SVG sanitizer matching Mikka-frontend/packages/client/src/genui-svg.ts. */
export function sanitizeSvgWidget(raw: string): SvgSanitizationResult {
  const trimmed = raw.trim()
  if (!trimmed) return { ok: false, reason: 'empty' }
  if (utf8ByteLength(trimmed) > MAX_PREVIEW_BYTES) return { ok: false, reason: 'too_large' }
  const parsed = parseStrictXml(trimmed)
  if (!parsed || parsed.tag !== 'svg') return { ok: false, reason: 'invalid_svg' }
  const ctx: SvgCtx = { useCount: 0, definedIds: new Set(), usedRefs: [], containsUseIds: new Set() }
  const clean = sanitizeSvgNode(parsed, false, [], ctx)
  if (!clean || ctx.usedRefs.some(id => !ctx.definedIds.has(id) || ctx.containsUseIds.has(id))) {
    return { ok: false, reason: 'invalid_svg' }
  }
  clean.attrs.set('xmlns', SVG_NS)
  const svg = serializeXmlElement(clean)
  const byteLength = utf8ByteLength(svg)
  return byteLength > MAX_PREVIEW_BYTES ? { ok: false, reason: 'too_large' } : { ok: true, svg, byteLength }
}

/** Deterministic SVG bar/line chart generator compiled strictly from validated numeric points. */
export function buildChartSvg(input: {
  title: string
  chartType: 'bar' | 'line'
  points: readonly { label: string; value: number }[]
  unit?: string
}): string {
  const width = 560, height = 220, padX = 36, padTop = 30, padBottom = 38
  const plotW = width - padX * 2, plotH = height - padTop - padBottom
  const maxVal = Math.max(1, ...input.points.map(p => Math.abs(p.value)))
  const count = input.points.length
  const step = plotW / Math.max(1, count)
  const body: string[] = [
    `<title>${escapeXmlText(input.title)}</title>`,
    `<text x="${padX}" y="18" font-size="13" font-weight="600" fill="currentColor">${escapeXmlText(input.title)}</text>`,
    `<line x1="${padX}" y1="${padTop + plotH}" x2="${padX + plotW}" y2="${padTop + plotH}" stroke="currentColor" stroke-opacity="0.25" stroke-width="1"/>`,
  ]
  if (input.chartType === 'bar') {
    const barW = Math.max(8, Math.min(44, step * 0.65))
    input.points.forEach((pt, idx) => {
      const h = Math.max(2, Math.round((Math.max(0, pt.value) / maxVal) * plotH))
      const x = Math.round(padX + idx * step + (step - barW) / 2)
      const y = padTop + plotH - h
      const valText = `${pt.value}${input.unit ? input.unit : ''}`
      body.push(
        `<rect x="${x}" y="${y}" width="${Math.round(barW)}" height="${h}" rx="3" fill="currentColor" fill-opacity="0.75"/>`,
        `<text x="${Math.round(x + barW / 2)}" y="${Math.max(padTop - 2, y - 4)}" text-anchor="middle" font-size="10" fill="currentColor">${escapeXmlText(valText)}</text>`,
        `<text x="${Math.round(x + barW / 2)}" y="${height - 14}" text-anchor="middle" font-size="10" fill="currentColor">${escapeXmlText(pt.label.slice(0, 14))}</text>`,
      )
    })
  } else {
    const coords = input.points.map((pt, idx) => {
      const x = Math.round(padX + (count === 1 ? plotW / 2 : (idx * plotW) / (count - 1)))
      const y = Math.round(padTop + plotH - (Math.max(0, pt.value) / maxVal) * plotH)
      return { x, y, pt }
    })
    body.push(`<polyline fill="none" stroke="currentColor" stroke-width="2" points="${coords.map(c => `${c.x},${c.y}`).join(' ')}"/>`)
    for (const c of coords) {
      body.push(
        `<circle cx="${c.x}" cy="${c.y}" r="3.5" fill="currentColor"/>`,
        `<text x="${c.x}" y="${height - 14}" text-anchor="middle" font-size="10" fill="currentColor">${escapeXmlText(c.pt.label.slice(0, 14))}</text>`,
      )
    }
  }
  return `<svg xmlns="${SVG_NS}" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${escapeXmlAttr(input.title)}">${body.join('')}</svg>`
}

/** Collision-safe Markdown fence for Layer 2 HTML/SVG rich previews. */
export function fencedPreviewMarkdown(format: 'html' | 'svg', source: string): string {
  const runs = source.match(/`+/g)
  const longest = runs ? Math.max(...runs.map(run => run.length)) : 0
  const fence = '`'.repeat(Math.max(3, longest + 1))
  return `${fence}${format}\n${source}\n${fence}`
}
