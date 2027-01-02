import * as acp from "@agentclientprotocol/sdk"
import { nativeQuestion, type NativeAnswer, type NativeQuestion } from "@mikka/protocol/device"

const MAX_ELICITATION_FIELDS = 32

type TitledOptionMap = {
  labelToConst: Map<string, string>
  allowedConsts: Set<string>
  options: { label: string; description: string }[]
}

type ElicitationFieldMeta =
  | { name: string; kind: "string"; minLength?: number; maxLength?: number }
  | { name: string; kind: "enum"; allowed: Set<string> }
  | { name: string; kind: "oneOf"; labelToConst: Map<string, string>; allowedConsts: Set<string> }
  | { name: string; kind: "boolean" }
  | { name: string; kind: "number"; integer: boolean; minimum?: number; maximum?: number }
  | {
    name: string
    kind: "array"
    labelToConst: Map<string, string>
    allowedConsts: Set<string>
    minItems?: number
    maxItems?: number
  }

type NativeQuestionField = Extract<NativeQuestion, { method: "item/tool/requestUserInput" }>["params"]["questions"][number]

type AcpElicitationPlan = {
  question: Extract<NativeQuestion, { method: "item/tool/requestUserInput" }>
  fields: ElicitationFieldMeta[]
}

function buildTitledOptions(items: readonly acp.EnumOption[]): TitledOptionMap | null {
  if (!items.length) return null
  const labelCounts = new Map<string, number>()
  const baseLabels = items.map(opt => opt.title.trim() || opt.const)
  for (const label of baseLabels) labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1)

  const labelToConst = new Map<string, string>()
  const allowedConsts = new Set<string>()
  const options: { label: string; description: string }[] = []
  for (let i = 0; i < items.length; i++) {
    const opt = items[i]!
    if (!opt.const) return null
    const base = baseLabels[i]!
    const label = (labelCounts.get(base) ?? 0) > 1 ? `${base} (${opt.const})` : base
    if (!label || labelToConst.has(label) || allowedConsts.has(opt.const)) return null
    labelToConst.set(label, opt.const)
    allowedConsts.add(opt.const)
    options.push({ label, description: opt.description?.trim() ?? "" })
  }
  return { labelToConst, allowedConsts, options }
}

function buildStringEnumOptions(values: readonly string[]): TitledOptionMap | null {
  const unique = [...new Set(values)]
  if (!unique.length || unique.some(v => v.length === 0)) return null
  const labelToConst = new Map<string, string>(unique.map(v => [v, v]))
  const allowedConsts = new Set<string>(unique)
  const options = unique.map(v => ({ label: v, description: "" }))
  return { labelToConst, allowedConsts, options }
}

function fieldQuestionText(message: string, prop: { title?: string | null; description?: string | null }, name: string, includeMessage: boolean): string {
  const msg = message.trim()
  const desc = prop.description?.trim() ?? ""
  const title = prop.title?.trim() ?? ""
  const detail = desc || title || name
  if (!includeMessage || !msg) return detail
  if (desc && desc !== msg) return `${msg}\n${desc}`
  if (!desc && title && title !== msg) return `${msg}\n${title}`
  return msg
}

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"])

function mapProperty(
  name: string,
  prop: acp.ElicitationPropertySchema,
  message: string,
  includeMessage: boolean,
): { field: NativeQuestionField; meta: ElicitationFieldMeta } | null {
  if (!name || UNSAFE_KEYS.has(name)) return null
  if (acp.ElicitationPropertySchema.isString(prop)) {
    const header = prop.title?.trim() || name
    const question = fieldQuestionText(message, prop, name, includeMessage)
    if (Array.isArray(prop.oneOf) && prop.oneOf.length > 0) {
      const mapped = buildTitledOptions(prop.oneOf)
      if (!mapped) return null
      return {
        field: { id: name, header, question, isOther: false, isSecret: false, options: mapped.options },
        meta: { name, kind: "oneOf", labelToConst: mapped.labelToConst, allowedConsts: mapped.allowedConsts },
      }
    }
    if (Array.isArray(prop.enum) && prop.enum.length > 0) {
      const mapped = buildStringEnumOptions(prop.enum)
      if (!mapped) return null
      return {
        field: { id: name, header, question, isOther: false, isSecret: false, options: mapped.options },
        meta: { name, kind: "enum", allowed: mapped.allowedConsts },
      }
    }
    return {
      field: { id: name, header, question, isOther: true, isSecret: false, options: null },
      meta: {
        name,
        kind: "string",
        ...(typeof prop.minLength === "number" ? { minLength: prop.minLength } : {}),
        ...(typeof prop.maxLength === "number" ? { maxLength: prop.maxLength } : {}),
      },
    }
  }
  if (acp.ElicitationPropertySchema.isBoolean(prop)) {
    const header = prop.title?.trim() || name
    const question = fieldQuestionText(message, prop, name, includeMessage)
    return {
      field: {
        id: name,
        header,
        question,
        isOther: false,
        isSecret: false,
        options: [{ label: "Yes", description: "true" }, { label: "No", description: "false" }],
      },
      meta: { name, kind: "boolean" },
    }
  }
  if (acp.ElicitationPropertySchema.isNumber(prop) || acp.ElicitationPropertySchema.isInteger(prop)) {
    const header = prop.title?.trim() || name
    const question = fieldQuestionText(message, prop, name, includeMessage)
    return {
      field: { id: name, header, question, isOther: true, isSecret: false, options: null },
      meta: {
        name,
        kind: "number",
        integer: prop.type === "integer",
        ...(typeof prop.minimum === "number" ? { minimum: prop.minimum } : {}),
        ...(typeof prop.maximum === "number" ? { maximum: prop.maximum } : {}),
      },
    }
  }
  if (acp.ElicitationPropertySchema.isArray(prop)) {
    const header = prop.title?.trim() || name
    const question = fieldQuestionText(message, prop, name, includeMessage)
    const items = prop.items
    const mapped = acp.MultiSelectItems.isTitled(items)
      ? buildTitledOptions(items.anyOf)
      : acp.MultiSelectItems.isString(items)
        ? buildStringEnumOptions(items.enum)
        : null
    if (!mapped) return null
    return {
      field: { id: name, header, question, isOther: true, isSecret: false, options: mapped.options },
      meta: {
        name,
        kind: "array",
        labelToConst: mapped.labelToConst,
        allowedConsts: mapped.allowedConsts,
        ...(typeof prop.minItems === "number" ? { minItems: prop.minItems } : {}),
        ...(typeof prop.maxItems === "number" ? { maxItems: prop.maxItems } : {}),
      },
    }
  }
  return null
}

/** Translate an ACP `mode: "form"` elicitation request into Mikka's canonical
 * `NativeQuestion` (`item/tool/requestUserInput`) wire contract. Returns `null`
 * (fail closed) for unsupported modes, empty schemas, or custom property types. */
export function toAcpNativeQuestion(
  params: acp.CreateElicitationRequest,
  scope: { sessionId: string; turnId: string; requestId: string },
): AcpElicitationPlan | null {
  if (!acp.CreateElicitationRequest.isForm(params)) return null
  const props = params.requestedSchema.properties ?? {}
  const entries = Object.entries(props)
  if (!entries.length || entries.length > MAX_ELICITATION_FIELDS) return null
  const required = params.requestedSchema.required ?? []
  if (required.some(key => !Object.hasOwn(props, key))) return null
  const questions: NativeQuestionField[] = []
  const fields: ElicitationFieldMeta[] = []
  for (let i = 0; i < entries.length; i++) {
    const [name, prop] = entries[i]!
    const mapped = mapProperty(name, prop, params.message, i === 0)
    if (!mapped) return null
    questions.push(mapped.field)
    fields.push(mapped.meta)
  }
  const parsed = nativeQuestion.safeParse({
    method: "item/tool/requestUserInput",
    requestId: scope.requestId,
    params: {
      threadId: scope.sessionId,
      turnId: scope.turnId,
      itemId: scope.requestId,
      isBlocking: true,
      questions,
    },
  })
  if (!parsed.success || parsed.data.method !== "item/tool/requestUserInput") return null
  return { question: parsed.data, fields }
}

function coerceField(meta: ElicitationFieldMeta, rawAnswers: readonly string[]): acp.ElicitationContentValue | undefined {
  if (!rawAnswers.length) return undefined
  const first = rawAnswers[0]!
  switch (meta.kind) {
    case "string": {
      if (meta.minLength !== undefined && first.length < meta.minLength) return undefined
      if (meta.maxLength !== undefined && first.length > meta.maxLength) return undefined
      return first
    }
    case "enum":
      return meta.allowed.has(first) ? first : undefined
    case "oneOf": {
      const mapped = meta.labelToConst.get(first)
      if (mapped !== undefined) return mapped
      return meta.allowedConsts.has(first) ? first : undefined
    }
    case "boolean": {
      const normalized = first.trim().toLowerCase()
      if (normalized === "yes" || normalized === "true" || normalized === "1") return true
      if (normalized === "no" || normalized === "false" || normalized === "0") return false
      return undefined
    }
    case "number": {
      const trimmed = first.trim()
      if (!trimmed) return undefined
      const numeric = Number(trimmed)
      if (!Number.isFinite(numeric)) return undefined
      if (meta.integer && !Number.isInteger(numeric)) return undefined
      if (meta.minimum !== undefined && numeric < meta.minimum) return undefined
      if (meta.maximum !== undefined && numeric > meta.maximum) return undefined
      return numeric
    }
    case "array": {
      const tokens = rawAnswers.length === 1 && !meta.labelToConst.has(first) && !meta.allowedConsts.has(first) && first.includes(",")
        ? first.split(",").map(part => part.trim()).filter(Boolean)
        : [...rawAnswers]
      const resolved: string[] = []
      for (const token of tokens) {
        const value = meta.labelToConst.get(token) ?? (meta.allowedConsts.has(token) ? token : undefined)
        if (value === undefined) return undefined
        if (!resolved.includes(value)) resolved.push(value)
      }
      if (meta.minItems !== undefined && resolved.length < meta.minItems) return undefined
      if (meta.maxItems !== undefined && resolved.length > meta.maxItems) return undefined
      return resolved
    }
  }
}

/** Coerce a validated Mikka `NativeAnswer` into a schema-valid ACP
 * `ElicitationAcceptAction.content` payload. Returns `null` if any required field
 * is missing or any supplied field fails schema type/range/enum validation. */
export function coerceAcpElicitationContent(
  fields: readonly ElicitationFieldMeta[],
  required: readonly string[],
  answer: NativeAnswer,
): Record<string, acp.ElicitationContentValue> | null {
  if (answer.method !== "item/tool/requestUserInput") return null
  const requiredSet = new Set(required)
  const content: Record<string, acp.ElicitationContentValue> = {}
  for (const field of fields) {
    const entry = Object.hasOwn(answer.answers, field.name) ? answer.answers[field.name] : undefined
    if (!entry || entry.answers.length === 0) {
      if (requiredSet.has(field.name)) return null
      continue
    }
    const coerced = coerceField(field, entry.answers)
    if (coerced === undefined) return null
    Object.defineProperty(content, field.name, { value: coerced, enumerable: true, writable: true, configurable: true })
  }
  for (const key of requiredSet) {
    if (!Object.hasOwn(content, key)) return null
  }
  return content
}
