import type {ReadyVoice, VoiceContract} from './audio/voice-contract.mjs'
export * from './audio/voice-contract.mjs'

export interface Message {
  role: 'user' | 'assistant'
  content: string
}
export interface Turn {
  user: string
  assistant: string
  source?: 'call'
}
export interface Answer {
  out: string
  ja?: string
  tokens?: number
  tone?: string
  notes?: Array<{text: string, quote: string, replace?: number}>
  usage?: {input?: number, cached?: number, written?: number}
}
export interface ChatContext {
  mode?: 'chat' | 'active' | 'test'
  signal: AbortSignal
  notes?: Array<{text: string}>
  time?: string
  summary?: string
  callSummary?: string
  hybrid?: boolean
  language?: 'ja' | 'zh'
  onSpeechText?: (part: {text: string, tone?: string, complete?: boolean}) => boolean
}
export interface Storage {
  load(): Record<string, unknown> | null | undefined
  save(record: Record<string, unknown>): void | boolean
}
export interface UsageEvent {
  readonly type: 'usage'
  readonly id: string
  readonly runId: string
  readonly kind: string
  readonly tokens: number
}
export interface CompanionOptions {
  id: string
  ask(history: Message[], query: string, context: ChatContext): Promise<Answer>
  storage?: Storage
  now?: () => number
  onEvent?: (event: UsageEvent) => void
  audio?: VoiceContract
  recall?: ReturnType<typeof createRecall>
  count?: (history: Message[], text: string, context: ChatContext) => Promise<number>
  summarize?: (previous: string, turns: Turn[]) => Promise<{summary: string, tokens?: number}>
  reviewCall?: (input: Record<string, unknown>) => Promise<Record<string, unknown>>
}
export interface Status {
  readonly id: string
  readonly runId: string
  readonly active: boolean
  readonly calling: boolean
  readonly queued: number
  readonly turns: number
  readonly notes: number
  readonly followUps: number
  readonly calls: number
  readonly tokens: number
}
interface Call {
  readonly id: string
  readonly signal: AbortSignal
  readonly context: {turns: Turn[], notes: Array<{text: string}>, digest?: string}
  close(options?: {graceful?: boolean}): Promise<void>
}
export interface TimedText {
  start_ms: number
  end_ms: number
  event_id?: string
  delta: string
}
export interface NativeCall extends Call {
  readonly route: 'native'
  transcript(event: TimedText & {type: 'session.input_transcript.delta' | 'session.output_transcript.delta'}): void
}
export interface LocalCallOptions {
  voice: ReadyVoice
  language?: 'zh' | 'ja'
  remember?: boolean
  pcmPlayback?: boolean
  audioStreaming?: boolean
  modelStreaming?: boolean
}
export interface LocalCall extends Call {
  readonly route: 'local'
  listen(event: TimedText): void
  poll(after: number, cancel?: AbortSignal): Promise<null | {seq: number, value: {
    type: string, id?: string, zh?: string, chunks?: string[], sound?: string, done?: boolean
  }}>
  control(ack: {id: string, action: 'began' | 'played' | 'skipped'}): boolean
}
export interface Companion {
  readonly id: string
  start(): Status
  status(): Status
  stop(): Promise<void>
  chat(text: string, options?: {
    deliver?: (text: string, signal: AbortSignal) => Promise<boolean>
    signal?: AbortSignal
  }): Promise<string | null>
  openCall(options: LocalCallOptions): Promise<LocalCall>
  openCall(options?: {remember?: boolean}): Promise<NativeCall>
  editMemory(request: Record<string, unknown>): Record<string, unknown>
}
export function createCompanion(options: CompanionOptions): Companion
export function createScheduler(options?: {period?: number}): {
  subscribe(key: string, run: () => void | Promise<void>): () => void
  tick(): void
  stop(): void
}
export interface Recall {
  readonly mode: string
  search(data: Record<string, unknown>, query: string, options?: Record<string, unknown>): Promise<Array<{text: string}>>
  sync(data: Record<string, unknown>): Promise<unknown>
  prune(data: Record<string, unknown>): void
}
export function createRecall(options?: {
  loadEncoder?: () => Promise<(texts: string[]) => Promise<ArrayLike<number>[]>>
  dimensions?: number
  version?: string
  formatQuery?: (query: string) => string
}): Recall
