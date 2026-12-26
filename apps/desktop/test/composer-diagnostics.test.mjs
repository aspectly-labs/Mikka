import assert from 'node:assert/strict'
import test from 'node:test'
import vm from 'node:vm'
import { composerSelector, installComposerDiagnostics, readComposerDiagnostics } from './composer-diagnostics.mjs'

function renderer() {
  const listeners = new Map()
  let current, changed
  class Textarea {
    value = ''; disabled = false; readOnly = false; isConnected = true
    matches(selector) { return selector === '[data-slot="composer"] textarea:not([aria-hidden="true"])' }
  }
  const context = vm.createContext({
    window: {},
    document: {
      addEventListener: (name, listener) => listeners.set(name, listener),
      querySelector: () => current ?? null, querySelectorAll: () => current ? [current] : [],
    },
    HTMLTextAreaElement: Textarea, MutationObserver: class { constructor(listener) { changed = listener } observe() {} },
    performance: { now: () => 1 }, queueMicrotask,
    get sessionStorage() { assert.fail('Draft diagnostics must not read browser storage') },
  })
  const evaluate = callback => vm.runInContext(`(${callback.toString()})(${JSON.stringify(composerSelector)})`, context)
  return {
    Textarea, evaluate,
    mount(node) { current = node; changed?.() },
    input(node) { listeners.get('input')({ target: node }) },
    install() { evaluate(installComposerDiagnostics) },
    read: async () => JSON.parse(JSON.stringify(await readComposerDiagnostics({ evaluate }))),
  }
}

test('a controlled value rollback is distinguished from an input node replacement without disclosing text or scope', async () => {
  const page = renderer(), first = new page.Textarea()
  const privateDraft = 'PRIVATE draft and account@example.test'
  page.mount(first); page.install()
  first.value = privateDraft; page.input(first)
  first.value = '' // The observer must retain input-before-controlled-restoration ordering.
  await Promise.resolve()
  let proof = await page.read()
  const input = proof.events.find(event => event.kind === 'input'), restored = proof.events.find(event => event.kind === 'after-input')
  assert.equal(input.eventLength, privateDraft.length)
  assert.equal(restored.eventLength, 0)
  assert.equal(restored.currentNode, input.currentNode)
  assert.equal(restored.connected, true)
  const second = new page.Textarea(); first.isConnected = false; page.mount(second)
  proof = await page.read()
  assert.notEqual(proof.current.currentNode, input.currentNode)
  assert.equal(proof.current.composers, 1)
  assert.equal(proof.current.length, 0)
  const encoded = JSON.stringify(proof)
  for (const sensitive of [privateDraft, 'account@example.test']) assert.equal(encoded.includes(sensitive), false)
})

test('composer diagnostics retain only the most recent 32 events without draft text', async () => {
  const page = renderer(), node = new page.Textarea(); page.mount(node)
  page.install()
  for (let index = 0; index < 40; index++) { node.value = `private-value-${index}`; page.input(node); await Promise.resolve() }
  const proof = await page.read()
  assert.equal(proof.events.length, 32)
  assert.ok(proof.dropped > 0)
  assert.equal(proof.events.at(-1).kind, 'after-input')
  assert.ok(proof.events.every(event => !Object.hasOwn(event, 'drafts')))
  assert.equal(JSON.stringify(proof).includes('private-'), false)
  assert.equal(JSON.stringify(proof).includes('owner-'), false)
})

test('an inaccessible renderer returns a fixed unavailable state without transporting its error', async () => {
  assert.deepEqual(await readComposerDiagnostics({ evaluate() { throw Error('private-account-or-browser-handoff-url') } }), { state: 'unavailable' })
})
