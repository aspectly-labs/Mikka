import ts from 'typescript'

const behaviorControls = /^(?:MorphPopoverTrigger|(?:Dialog|AlertDialog|Sheet|Drawer)(?:Trigger|Close|Cancel)|(?:DropdownMenu|ContextMenu|Menubar|Popover|HoverCard|Collapsible|Accordion|Select|Combobox|NavigationMenu)(?:Trigger|SubTrigger)|(?:Tabs|ToggleGroup|RadioGroup)(?:Trigger|Item)|Toggle|SidebarTrigger|SidebarRail|KanbanItemHandle)$/
const ignoredCalls = /^(?:console\.(?:log|info|debug|warn|error)|(?:[\w.]+\.)?(?:preventDefault|stopPropagation|stopImmediatePropagation))$/
// A toast or native alert conveys feedback; on its own it never performs the button's command.
// A handler that mutates state and then reports its result remains a valid action.
const notificationOnlyCalls = /^(?:(?:window\.)?alert|toast(?:\.(?:info|success|warning|warn|error|loading|message|custom))?)$/
const placeholderText = /(?:coming\s+soon|not\s+implemented|待实现|尚未实现|敬请期待|功能开发中)/i

export function auditActionBindings(file, text) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, /\.jsx?$/.test(file) ? ts.ScriptKind.JSX : ts.ScriptKind.TSX)
  const diagnostics = [], imports = new Map(), declarations = new Map()
  const nativePressables = new Set(), nativeAlerts = new Set(), expoLinks = new Set()
  const opening = node => node && (ts.isJsxElement(node) ? node.openingElement : ts.isJsxSelfClosingElement(node) ? node : null)
  const attr = (node, name) => node.attributes.properties.find(p => ts.isJsxAttribute(p) && p.name.getText(source) === name)
  const expression = attribute => attribute?.initializer && (ts.isJsxExpression(attribute.initializer) ? attribute.initializer.expression : attribute.initializer)
  const literal = node => node && ts.isStringLiteralLike(node) ? node.text : undefined
  const nameOf = node => imports.get(node.tagName.getText(source)) ?? node.tagName.getText(source)
  const add = (node, rule, message) => {
    const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source))
    diagnostics.push({ file, line: line + 1, column: character + 1, rule, message })
  }
  function index(node) {
    if (ts.isImportDeclaration(node) && node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings)) {
      for (const spec of node.importClause.namedBindings.elements) {
        const original = spec.propertyName?.text ?? spec.name.text
        imports.set(spec.name.text, original)
        if (node.moduleSpecifier.text === 'react-native' && /^(?:Button|Pressable|TouchableOpacity|TouchableHighlight)$/.test(original)) nativePressables.add(spec.name.text)
        if (node.moduleSpecifier.text === 'react-native' && original === 'Alert') nativeAlerts.add(spec.name.text)
        if (node.moduleSpecifier.text === 'expo-router' && original === 'Link') expoLinks.add(spec.name.text)
      }
    }
    if ((ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) || ts.isFunctionDeclaration(node) && node.name) {
      const entries = declarations.get(node.name.text) ?? []
      entries.push(node); declarations.set(node.name.text, entries)
    }
    ts.forEachChild(node, index)
  }
  index(source)
  function binding(node) {
    const scopes = new Set()
    for (let p = node; p; p = p.parent) scopes.add(p)
    return (declarations.get(node.text) ?? []).findLast(entry => {
      let scope = entry.parent
      while (scope && !ts.isBlock(scope) && !ts.isSourceFile(scope)) scope = scope.parent
      return scopes.has(scope)
    })
  }
  function unwrap(node) {
    while (node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node))) node = node.expression
    return node
  }
  function hasEffects(node, seen) {
    node = unwrap(node)
    if (!node || ts.isIdentifier(node) || ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isThrowStatement(node)) return false
    if (ts.isCallExpression(node)) return meaningful(node, seen)
    if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) return meaningful(node, seen)
    if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) && [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(node.operator)) return true
    let result = false
    ts.forEachChild(node, child => { if (hasEffects(child, seen)) result = true })
    return result
  }
  function meaningful(node, seen = new Set()) {
    node = unwrap(node)
    if (!node) return false
    if (ts.isIdentifier(node)) {
      if (['undefined', 'null', 'false', 'true', 'NaN', 'noop', 'noOp'].includes(node.text)) return false
      const entry = binding(node)
      if (!entry) return true
      if (seen.has(entry)) return false
      // onClick={makeHandler(value)} invokes the returned callback on press.
      const callback = entry.initializer?.body
      if (callback && ts.isArrowFunction(callback) && ts.isCallExpression(node.parent) && ts.isJsxExpression(node.parent.parent)) {
        return meaningful(callback, new Set([...seen, entry]))
      }
      return ts.isFunctionDeclaration(entry) ? hasEffects(entry.body, new Set([...seen, entry])) : meaningful(entry.initializer, new Set([...seen, entry]))
    }
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return hasEffects(node.body, seen)
    if (ts.isCallExpression(node)) {
      const call = node.expression.getText(source)
      const nativeNotice = ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'alert'
        && nativeAlerts.has(node.expression.expression.getText(source)) && node.arguments.length < 3
      if (notificationOnlyCalls.test(call) || nativeNotice) {
        // A localized label is feedback. An awaited command can supply the text after completing its action.
        return node.arguments.some(argument => {
          const value = unwrap(argument)
          return ts.isAwaitExpression(value) && hasEffects(value.expression, seen)
        })
      }
      if (ignoredCalls.test(call) || /^Promise\.(?:resolve|reject)$/.test(call) && !node.arguments.some(arg => hasEffects(arg, seen))) return false
      if (node.arguments.some(arg => ts.isStringLiteralLike(arg) && placeholderText.test(arg.text))) return false
      if (ts.isIdentifier(node.expression) && binding(node.expression)) return meaningful(node.expression, seen)
      return true
    }
    if (ts.isConditionalExpression(node)) return meaningful(node.whenTrue, seen) || meaningful(node.whenFalse, seen)
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      if (ts.isIdentifier(node.expression)) {
        const entry = binding(node.expression)
        const value = unwrap(entry?.initializer)
        const key = ts.isPropertyAccessExpression(node) ? node.name.text : literal(node.argumentExpression)
        if (value && ts.isObjectLiteralExpression(value) && key) {
          const property = value.properties.find(prop => prop.name && (ts.isIdentifier(prop.name) ? prop.name.text : literal(prop.name)) === key)
          if (property && ts.isPropertyAssignment(property)) return meaningful(property.initializer, seen)
          if (property && ts.isMethodDeclaration(property)) return meaningful(property.body, seen)
        }
      }
      return true
    }
    if (ts.isThrowStatement(node)) return false
    if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) return !/^\w+\.(?:returnValue|cancelBubble)$/.test(node.left.getText(source))
    if (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) {
      if ([ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(node.operator)) return true
    }
    if (ts.isReturnStatement(node) || ts.isAwaitExpression(node) || ts.isVoidExpression(node)) return meaningful(node.expression, seen)
    if (ts.isIfStatement(node)) return meaningful(node.thenStatement, seen) || meaningful(node.elseStatement, seen)
    if (ts.isBinaryExpression(node)) return meaningful(node.left, seen) || meaningful(node.right, seen)
    if (ts.isBlock(node) || ts.isExpressionStatement(node) || ts.isTryStatement(node) || ts.isVariableStatement(node) || ts.isVariableDeclarationList(node) || ts.isVariableDeclaration(node)) {
      let result = false
      ts.forEachChild(node, child => { if (meaningful(child, seen)) result = true })
      return result
    }
    return false
  }
  function surrounding(node) {
    const parents = []
    for (let p = node.parent; p; p = p.parent) {
      if (ts.isJsxElement(p) && p.openingElement !== node) parents.push(p.openingElement)
      if (ts.isJsxAttribute(p) && ['render', 'asChild'].includes(p.name.getText(source)) && opening(p.parent?.parent)) parents.push(opening(p.parent.parent))
    }
    return [...new Set(parents)]
  }
  function realHref(node) {
    const href = expression(attr(node, 'href'))
    function valid(value, seen = new Set()) {
      value = unwrap(value)
      if (value && ts.isConditionalExpression(value)) return valid(value.whenTrue, seen) && valid(value.whenFalse, seen)
      if (value && ts.isIdentifier(value)) {
        const entry = binding(value)
        const initializer = unwrap(entry?.initializer)
        if (initializer && (ts.isStringLiteralLike(initializer) || ts.isTemplateExpression(initializer) || ts.isIdentifier(initializer))) {
          if (seen.has(entry)) return false
          return valid(initializer, new Set([...seen, entry]))
        }
      }
      if (value && ts.isTemplateExpression(value)) return true
      const target = literal(value)
      if (target !== undefined) return !!target.trim() && target.trim() !== '#' && !/^javascript:/i.test(target.trim())
      return meaningful(value)
    }
    return valid(href)
  }
  function checkAdapterBindings(tag) {
    const name = nameOf(tag)
    // A non-action DOM container may absorb clicks, for example inside a portal.
    if (/^[a-z]/.test(name) && !['button', 'a', 'input', 'select'].includes(name)
      && !['button', 'link', 'menuitem'].includes(literal(expression(attr(tag, 'role'))))) return
    const parents = surrounding(tag)
    const native = nativePressables.has(tag.tagName.getText(source))
    const isLinkChild = parents.some(parent => expoLinks.has(parent.tagName.getText(source)) && attr(parent, 'asChild') && realHref(parent))
    const inTrigger = parents.some(parent => behaviorControls.test(nameOf(parent)))
    const handlers = ['onClick', 'onSelect', 'onPress', 'onLongPress'].map(key => attr(tag, key)).filter(Boolean)
    for (const handler of handlers) {
      if (!meaningful(expression(handler)) && !isLinkChild && !inTrigger) {
        add(handler, 'interaction/no-placeholder-action', '操作回调仅反馈或没有可执行动作。')
      }
    }
    // An Expo Link or forwarded PressableProps can own the native action.
    const button = name === 'Button' || literal(expression(attr(tag, 'accessibilityRole'))) === 'button'
    if (native && button && !attr(tag, 'onPress') && !attr(tag, 'onLongPress') && !isLinkChild && !tag.attributes.properties.some(ts.isJsxSpreadAttribute)
      && !['onPressIn', 'onPressOut'].some(key => meaningful(expression(attr(tag, key))))) {
      add(tag, 'interaction/no-dead-control', '原生按钮没有按压、手势或导航操作。')
    }
  }
  function visit(node) {
    const tag = opening(node)
    if (tag) checkAdapterBindings(tag)
    ts.forEachChild(node, visit)
  }
  visit(source)
  return diagnostics
}
