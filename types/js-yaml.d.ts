declare module 'js-yaml' {
  export interface DumpOptions {
    indent?: number
    noArrayIndent?: boolean
    skipInvalid?: boolean
    flowLevel?: number
    sortKeys?: boolean | ((a: unknown, b: unknown) => number)
    lineWidth?: number
    noRefs?: boolean
    noCompatMode?: boolean
    condenseFlow?: boolean
    quotingType?: "'" | '"'
    forceQuotes?: boolean
  }

  export function dump(input: unknown, opts?: DumpOptions): string
  export function load(input: string): unknown
}
