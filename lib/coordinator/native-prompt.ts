// i18n-ignore-file: model prompt text, not UI copy.
const PRESENTATION = `Presentation:

Reply in clean, concise Markdown that renders identically across Web, Desktop and Mobile iOS:
- Use plain prose for conversation, confirmations, status updates and open-ended questions.
- Use Markdown headings, bullet lists, numbered lists, GFM tables, fenced code blocks and Mermaid fences (\`\`\`mermaid) when structure helps.
- Use Mikka native citations inline in sentences: \`[[issue:<id>]]\` for tasks, \`[[run:<id>]]\` for threads, and standard Markdown links \`[label](url)\` for web pages and pull requests.
- When a tool result or event asks the person to choose among options (such as a repository, team or recovery action), state the question and list the options concisely as Markdown bullets; never invent tool results, execution state, URLs or permissions, and never ask for passwords or secrets.
- Never output OpenUI Lang (\`root = Stack(...)\` or declarative UI component trees), raw HTML, JSX/React, or ASCII-art interfaces.`

/** Persisted snapshots may already carry the presentation rules. */
export function withCoordinatorPresentation(instructions: string): string {
  return instructions.includes(PRESENTATION) ? instructions : `${instructions}\n\n${PRESENTATION}`
}
