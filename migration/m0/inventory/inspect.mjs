// Static TS 7.1 AST census, no evaluation or project loading.
import * as ts from 'typescript/ast'
import { posix } from 'node:path'

export const classifications = {
  daemon: '코어로 이전', shared: '계약·규칙으로 이전', cli: 'CLI·TUI로 이전',
  desktop: '데스크톱 기능별 대체', mobile: '모바일 PWA 유지', declaration: '형식 계약 대조',
  test: '기대값 보존', tool: '개발 도구·런타임 헬퍼 구분', template: '예제 보존',
  helper: 'Windows 헬퍼별 대체', setup: '설치·실행 호환', vendor: '제3자 고지·교체 검토',
  assets: '화면·배포 목록 검토', docs: '문서 갱신', config: '설정·형식 보존',
  other: '직접 확인',
}
export function classify(path) {
  if (/^web\/xterm-vendor\.(?:js|css)$/.test(path) || path.startsWith('third_party/')) return 'vendor'
  if (path.endsWith('.d.ts')) return 'declaration'
  if (/^(?:test|web\/tests)\//.test(path)) return 'test'
  if (path.startsWith('templates/')) return 'template'
  if (path.endsWith('.cs')) return 'helper'
  if (/\.(?:cmd|ps1)$/.test(path)) return 'setup'
  if (/^(?:docs\/|LICENSE$)|\.md$/.test(path)) return 'docs'
  if (/^web\/mobile\//.test(path)) return 'mobile'
  if (/\.(?:png|svg|ico|css|html|webmanifest)$/.test(path)) return 'assets'
  if (/\.(?:json|ya?ml)$|^\./.test(path)) return 'config'
  if (!/\.(?:[mc]?[jt]s|[jt]sx)$/.test(path)) return 'other'
  const dir = path.split('/')[0]
  return ({daemon:'daemon', shared:'shared', cli:'cli', web:'desktop', tools:'tool'})[dir] ?? 'other'
}

const K = ts.SyntaxKind
const isExported = n => n.modifiers?.some(m => m.kind === K.ExportKeyword)
const text = n => n && [K.StringLiteral, K.NoSubstitutionTemplateLiteral].includes(n.kind) ? n.text : undefined
const asMember = n => {
  if (!n) return ''
  if (ts.isIdentifier(n)) return n.text
  if (n.kind===K.MetaProperty && n.keywordToken===K.ImportKeyword) return 'import.meta'
  if (ts.isPropertyAccessExpression(n)) return asMember(n.expression) + '.' + n.name.text
  return ''
}
const dom = new Set(['document','window','navigator','localStorage','sessionStorage','indexedDB',
  'requestAnimationFrame','HTMLElement','customElements','ResizeObserver','MutationObserver'])
const clock = new Set(['Date','Date.now','performance.now','setInterval','setTimeout','setImmediate'])
const random = new Set(['Math.random','randomUUID','randomBytes','crypto.randomUUID','crypto.getRandomValues'])
const processes = new Set(['spawn','spawnSync','exec','execSync','execFile','execFileSync','fork',
  'runManaged','runIsolated'])
const io = /^(?:readFile|writeFile|mkdir|rm|unlink|stat|open|rename|watch|readdir|appendFile|copyFile)(?:Sync)?$/
const code = /^[A-Z][A-Z0-9_]{2,64}$/

// Dependency tuples contain the syntactic kind, repository-relative target
// (or a package specifier), and its one-based source line.
export function inspect(source, path, paths) {
  const declarations = path.endsWith('.d.ts')
  const requires=new Set(['require'])
  for (const stmt of source.statements) {
    if (!ts.isVariableStatement(stmt)) continue
    for (const v of stmt.declarationList.declarations) {
      if (ts.isIdentifier(v.name) && v.initializer && ts.isCallExpression(v.initializer) &&
          asMember(v.initializer.expression)==='createRequire') requires.add(v.name.text)
    }
  }
  const refs = [], missing = [], effects = new Map(), exports = new Set(), errors = new Set()
  const line = n => source.getLineAndCharacterOfPosition(n.getStart(source)).line + 1
  function note(kind,n) {
    if (!effects.has(kind)) effects.set(kind, line(n))
  }
  function link(kind, literal, n) {
    if(literal && ts.isConditionalExpression(literal)) {
      link(kind,literal.whenTrue,n)
      link(kind,literal.whenFalse,n)
      return
    }
    let target = text(literal)
    if (target === undefined) {
      refs.push([kind, null, line(n)])
      return
    }
    const local=target.startsWith('.') || kind==='service-worker'
    if (kind === 'service-worker' && target.startsWith('/') && path.startsWith('web/mobile/')) {
      target = 'web/mobile/' + target.slice(1)
    } else if (target.startsWith('.')) {
      target = posix.normalize(posix.join(posix.dirname(path),target))
      if (target.startsWith('../')) target = null
      else if (kind === 'type' && target.endsWith('.js') && !paths.has(target)) {
        const declaration = target.slice(0,-3) + '.d.ts'
        if (paths.has(declaration)) target = declaration
      }
    } else if (!/^(node:)?[@a-z0-9._/-]+$/i.test(target) || target.startsWith('/')) {
      target = null // Unresolved/external URI. Never report raw URLs or absolute paths.
    }
    if (local && target && !target.endsWith('/') && !paths.has(target)) {
      if (kind==='asset' && [...paths].some(p=>p.startsWith(target+'/'))) target+='/'
      else missing.push([kind,target,line(n)])
    }
    refs.push([kind,target,line(n)])
  }
  function visit(n) {
    if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) {
      const reexport = ts.isExportDeclaration(n)
      const clause = reexport ? n.exportClause : n.importClause?.namedBindings
      const typeOnly = declarations || (reexport ? n.isTypeOnly : n.importClause?.isTypeOnly)
      if (n.moduleSpecifier) {
        // Node strips individual "type X" specifiers, leaving import {} with
        // evaluation side effects. Only a whole import type is fully erased.
        if (!typeOnly) link(reexport ? 'reexport' : 'import',n.moduleSpecifier,n)
        if (typeOnly || clause?.elements?.some(e=>e.isTypeOnly)) link('type',n.moduleSpecifier,n)
      }
      if (reexport && !typeOnly) {
        for (const e of clause?.elements ?? []) if (!e.isTypeOnly) exports.add(e.name.text)
      }
      return
    }
    if (ts.isImportTypeNode(n)) link('type',n.argument?.literal,n)
    if (!declarations) {
      if (isExported(n)) {
        if (ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n)) {
          if (n.name) exports.add(n.name.text)
        }
        if (ts.isVariableStatement(n)) for (const v of n.declarationList.declarations) {
          if (ts.isIdentifier(v.name)) exports.add(v.name.text)
        }
        if (n.modifiers?.some(m=>m.kind === K.DefaultKeyword)) exports.add('default')
      }
      if (ts.isExportAssignment(n)) exports.add('default')
      if (ts.isIdentifier(n) && dom.has(n.text) && n.parent?.name !== n) note('browser',n)
      if (ts.isPropertyAccessExpression(n)) {
        const member = asMember(n)
        if (member === 'process.execPath') note('nodeExecutable',n)
        if (member === 'process.env' || member === 'process.platform' || member === 'process.arch') note('environment',n)
        if (member === 'import.meta.url') note('moduleUrl',n)
      }
      if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
        const callee=asMember(n.expression), args=n.arguments ?? []
        const direct = callee.split('.').at(-1)
        if (n.expression.kind === K.ImportKeyword) link('dynamic',args[0],n)
        else if (requires.has(callee) || (ts.isCallExpression(n.expression) &&
          asMember(n.expression.expression) === 'createRequire')) link('require',args[0],n)
        else if (callee === 'URL' && args[1]?.getText(source) === 'import.meta.url') link('asset',args[0],n)
        else if (callee === 'navigator.serviceWorker.register') link('service-worker',args[0],n)
        else if (callee === 'Worker' || callee === 'SharedWorker') {
          const arg = args[0]
          link('worker',arg && ts.isNewExpression(arg) ? arg.arguments?.[0] : arg,n)
        }
        if (processes.has(callee) || /^child_process\./.test(callee)) note('process',n)
        if (clock.has(callee)) note('time',n)
        if (random.has(callee)) note('random',n)
        if (io.test(direct)) note('file',n)
        if (['fetch','WebSocket','EventSource','XMLHttpRequest'].includes(direct)) note('network',n)
        if (callee === 'DatabaseSync') note('sqlite',n)
        if (['Problem','Error','ensure','requirePoint','fail'].includes(callee)) {
          for (const a of args) if (code.test(text(a) ?? '')) errors.add(text(a))
        }
      }
    }
    n.forEachChild(visit)
  }
  visit(source)
  return {
    ...(refs.length && {refs}),
    ...(missing.length && {missing}),
    ...(exports.size && {exports:[...exports].sort()}),
    ...(errors.size && {errors:[...errors].sort()}),
    ...(effects.size && {signals:Object.fromEntries(effects)}),
  }
}
