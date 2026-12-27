import assert from 'node:assert/strict'
import test from 'node:test'
import { auditActionBindings } from './interaction-policy.mjs'

const adapterRules = source => auditActionBindings('screen.tsx', source).map(diagnostic => diagnostic.rule)
const press = 'import { Pressable as Tap } from "react-native"; '

for (const [name, source] of [
  ['empty callback', '<Button onClick={() => {}}>保存</Button>'],
  ['undefined callback', '<Button onClick={undefined}>保存</Button>'],
  ['returned undefined', '<Button onClick={() => undefined}>保存</Button>'],
  ['returned function without invocation', '<Button onClick={() => save}>保存</Button>'],
  ['returned method without invocation', '<Button onClick={() => actions.save}>保存</Button>'],
  ['empty resolved promise', '<Button onClick={() => Promise.resolve()}>保存</Button>'],
  ['event cancellation only', '<Button onClick={event => { event.preventDefault(); event.stopPropagation() }}>保存</Button>'],
  ['log only', '<Button onClick={() => console.log("save")}>保存</Button>'],
  ['toast-only warning without an operation', '<Button onClick={() => toast.warning("Try later")}>重试</Button>'],
  ['bare toast function without an operation', '<Button onClick={() => toast("Not saved")}>保存</Button>'],
  ['toast loading without starting any work', '<Button onClick={() => toast.loading("Working")}>重试</Button>'],
  ['toast message alone', '<Button onClick={() => toast.message("Coming later")}>连接</Button>'],
  ['custom notification without an operation', '<Button onClick={() => toast.custom(() => null)}>提交</Button>'],
  ['toast-only success bound to a named callback', 'const save = () => toast.success("Saved"); const ui = <Button onClick={save}>保存</Button>'],
  ['localized toast without an operation', '<Button onClick={() => toast.success(t("saved"))}>保存</Button>'],
  ['already-resolved value in a toast', '<Button onClick={async () => toast.success(await Promise.resolve("Saved"))}>保存</Button>'],
  ['native window alert without an operation', '<Button onClick={() => window.alert("Unavailable")}>连接</Button>'],
  ['global alert without an operation', '<Button onClick={() => alert("Not sent")}>发送</Button>'],
  ['named empty function', 'function save() {} const ui = <Button onClick={save}>保存</Button>'],
  ['aliased empty function', 'const save = () => {}; const click = save; const ui = <Button onClick={click}>保存</Button>'],
  ['wrapped empty function', 'function save() {} const ui = <Button onClick={() => save()}>保存</Button>'],
  ['placeholder message', '<Button onClick={() => toast.info("敬请期待")}>保存</Button>'],
  ['object placeholder handler', 'const actions = { save: () => {} }; const ui = <Button onClick={actions.save}>保存</Button>'],
  ['object placeholder method', 'const actions = { save() {} }; const ui = <Button onClick={actions.save}>保存</Button>'],
]) test(`rejects ${name}`, () => assert.ok(adapterRules(source).includes('interaction/no-placeholder-action'), source))

for (const [name, source, rule] of [
  ['empty callback factory', 'const click = value => () => {}; const ui = <Button onClick={click(true)} />', 'interaction/no-placeholder-action'],
  ['uncalled callback', 'const click = value => () => save(value); const ui = <Button onClick={() => click(true)} />', 'interaction/no-placeholder-action'],
  ['native button without a press action', press + '<Tap accessibilityRole="button" />', 'interaction/no-dead-control'],
  ['a web click does not activate a native button', press + '<Tap accessibilityRole="button" onClick={save} />', 'interaction/no-dead-control'],
  ['named native no-op', press + 'const save = () => {}; const ui = <Tap onPress={save} />', 'interaction/no-placeholder-action'],
  ['toast-only adapter onPress', '<ActionRow onPress={() => toast.success("Saved")} />', 'interaction/no-placeholder-action'],
  ['native feedback alone', 'import { Alert as Dialog } from "react-native"; const ui = <ActionRow onPress={() => Dialog.alert("Saved")} />', 'interaction/no-placeholder-action'],
  ['official menu empty selection', '<ActionMenu onSelect={() => {}} />', 'interaction/no-placeholder-action'],
]) test(name, () => assert.ok(adapterRules(source).includes(rule)))

for (const [name, source] of [
  ['real callback', '<Button onClick={() => setOpen(true)}>打开</Button>'],
  ['forwarded callback', 'function Save({ onSave }) { return <Button onClick={onSave}>保存</Button> }'],
  ['async mutation', '<Button busy onClick={async () => { await saveIssue(data); await mutate() }}>保存</Button>'],
  ['mutation plus success feedback', '<Button onClick={() => { saveIssue(data); toast.success("Saved") }}>保存</Button>'],
  ['toast displaying the result of an awaited command', '<Button busy onClick={async () => toast.success(await submitTask())}>保存</Button>'],
  ['bare toast displaying an awaited command result', '<Button busy onClick={async () => toast(await submitTask())}>保存</Button>'],
  ['loading toast with an awaited command result', '<Button busy onClick={async () => toast.loading(await submitTask())}>保存</Button>'],
  ['async mutation plus refusal feedback', '<Button busy onClick={async () => { try { await saveIssue(data) } catch { toast.error("Failed") } }}>保存</Button>'],
  ['named mutation', 'async function save() { await saveIssue(data) } const ui = <Button busy onClick={save}>保存</Button>'],
  ['shadowed callback', 'const save = () => {}; function Editor() { const save = () => setOpen(true); return <Button onClick={save}>保存</Button> }'],
  ['cancel then act', '<Button onClick={event => { event.preventDefault(); saveIssue(data) }}>保存</Button>'],
  ['conditional action', '<Button onClick={() => { if (!pending) saveIssue(data) }}>保存</Button>'],
  ['beUI trigger stops row click', '<MorphPopoverTrigger><Button type="button" onClick={event => event.stopPropagation()}>菜单</Button></MorphPopoverTrigger>'],
  ['motion button forwarded callback', 'function Wrapper({ onClick, ...rest }) { return <Button onClick={onClick} {...rest}>保存</Button> }'],
  ['tooltip with real callback', '<TooltipTrigger render={<Button onClick={save}>保存</Button>} />'],
  ['bound callback', 'const click = value => () => save(value); const ui = <Button onClick={click(true)} />'],
  ['press delegates to command', press + '<Tap accessibilityRole="button" onPress={() => save(id)} />'],
  ['Expo link supplies press', press + 'import { Link } from "expo-router"; const ui = <Link asChild href="/edit"><Link.Trigger><Tap accessibilityRole="button" /></Link.Trigger></Link>'],
  ['forwarded native press props', press + '<Tap accessibilityRole="button" {...buttonProps} />'],
  ['pressable used for gesture input', press + '<Tap onPressIn={start} onPressOut={stop} />'],
  ['portal container absorbs clicks', '<div onClick={event => event.stopPropagation()} />'],
  ['paid button handled by the owning trigger', '<DialogTrigger asChild><button /></DialogTrigger>'],
  ['native confirmation with a button action', 'import { Alert } from "react-native"; const ui = <ActionRow onPress={() => Alert.alert("Delete?", "", [{ text: "Delete", onPress: remove }])} />'],
  ['read-only native summary', '<View><Text>Priority</Text></View>'],
]) test(name, () => assert.deepEqual(adapterRules(source), []))
