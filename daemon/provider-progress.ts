import { clean, looksSecret } from '../shared/contracts.ts'
import type { ProviderRequest, Proposal, ProviderProgress } from './provider-types.ts'

type Source = 'codex' | 'claude' | 'gemini' | 'ollama' | 'lmstudio'
const startText = {
  codex: 'Codex · exec JSONL',
  claude: 'Claude Code · stream-json',
  gemini: 'Gemini CLI · stream-json',
  ollama: 'Ollama · 로컬 스트림',
  lmstudio: 'LM Studio · 로컬 요청',
}
const sensitive =
  /-----BEGIN |(?:access|refresh|session|id|auth)?[_-]?token["'\s]*[:=]|(?:password|passwd|secret|api[_-]?key|cookie|authorization|시크릿|비밀번호)["'\s]*[:=]|(?:[A-Za-z\d_-]{12,128}\.){2}[A-Za-z\d_-]{8,}|(?:^|\s)Bearer\s+\S+|<\/?(?:think|thinking|analysis|reasoning)(?:\s|>)|\b(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[\w-]{35}/i

export function safeAssistantFragment(value:string) {
  // Also inspect JSON-escaped keys and values, including truncated escape sequences.
  const decoded=value.replace(/\\u([0-9a-f]{4})/gi,(_,hex)=>String.fromCharCode(parseInt(hex,16)))
    .replace(/\\(["\\/])/g,'$1').replace(/\\[ntr]/g,' ')
  return value.isWellFormed() && clean(value)===value &&
    [value,decoded].every(v=>!looksSecret(v)&&!sensitive.test(v)&&
      !/(?:sk-|gh[pousr]_|github_pat_|xai-|AIza)[\w-]{4,}|["'](?:thinking|reasoning|analysis)["']\s*:/i.test(v))
}

// Only these public event names cross the observer boundary. No stdout,
// diagnostic fields, session identifiers, tool payloads or partial JSON.
function status(provider: Source, event: Record<string, unknown>): string | undefined {
  if (provider === 'codex') {
    if (event.type === 'thread.started') return 'thread.started'
    if (event.type === 'turn.started') return 'turn.started'
    if (event.type === 'turn.completed') return 'turn.completed'
    if (event.type === 'item.started' || event.type === 'item.completed') {
      const item = event.item as { type?: unknown } | null
      if (item?.type === 'agent_message') return event.type + ' · agent_message'
    }
  } else if (provider === 'claude') {
    if (event.type === 'system' && event.subtype === 'init') return 'system.init'
    if (event.type === 'assistant') {
      const content = (event.message as { content?: unknown } | null)?.content
      if (Array.isArray(content) && content.some((x) => x?.type === 'text')) return 'assistant · text'
    }
    if (event.type === 'result') return 'result'
  } else if (provider === 'gemini') {
    if (event.type === 'init') return 'init'
    if (event.type === 'message' && event.role === 'assistant') return 'message · assistant'
    if (event.type === 'result') return 'result'
  }
}

// A console observer never interprets or changes the authorization, validation,
// metering, or success of the provider call. Publish only verified answer fields.
export function providerProgress(source: Source, req: ProviderRequest) {
  const callback = req.onProgress
  let started = false,
    ended = false,
    last = '',
    lastBytes = 0,
    lastTime = 0
  const emit = (kind: ProviderProgress['kind'], text: string) => {
    if (!callback || ended || !started || req.signal.aborted || last === text) return
    last = text
    try {
      callback({ kind, text })
    } catch {
      /* Observation cannot affect model execution. */
    }
  }
  return {
    start() {
      if (started) return
      started = true
      emit('start', source === 'codex' && req.native ? 'Codex · App Server' : startText[source])
    },
    onJsonLine: callback
      ? (event: Record<string, unknown>) => {
          const value = status(source, event)
          if (value) emit('status', value)
        }
      : undefined,
    received: callback
      ? (bytes: number) => {
          const now = Date.now()
          if (bytes > lastBytes && (!lastBytes || now - lastTime >= 350)) {
            lastTime = now
            lastBytes = bytes
            emit('status', '응답 수신 · ' + bytes + ' B')
          }
        }
      : undefined,
    finish<T extends Proposal>(result: T) {
      const text = result.question || result.summary
      if (callback && text) {
        const publicText =
          looksSecret(text) || sensitive.test(text) || clean(text) !== text ? '[비공개]' : text
        emit('output', publicText)
      }
      emit('end', '응답 형식 검증 완료')
      ended = true
      return result
    },
    failed() {
      emit('end', '응답 검증 전 종료')
      ended = true
    },
  }
}
