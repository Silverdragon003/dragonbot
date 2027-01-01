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
  followedUp?: boolean
  notes?: Array<{text: string, quote: string, replace?: number}>
  followUps?: Array<{topic: string, quote: string, hours: number}>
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
  beforeCall?: number
  screen?: boolean
  viewDescription?: string
  topic?: string
  previous?: string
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
export interface ContextPolicy {
  window: number
  maxInput: number
  reserve: number
  trigger: number
  keep: number
  batchTokens: number
  summaryChars: number
  estimated?: boolean
}
export interface CallReview {
  summary: string
  notes: Array<{turn: number, kind: 'fact' | 'moment', text: string, quote: string, replace: number}>
  followUps?: Array<{turn: number, topic: string, quote: string, hours: number}>
  tokens?: number
}
export interface CompanionOptions {
  contextPolicy?: ContextPolicy
  id: string
  ask(history: Message[], query: string, context: ChatContext): Promise<Answer>
  storage?: Storage
  /** Opt in to manual checkIn calls. Requires durable storage. */
  outreach?: {
    available(): boolean
    deliver(text: string, request: {
      valid(): boolean
      signal: AbortSignal
      requestId: string
    }): Promise<boolean>
  }
  now?: () => number
  onEvent?: (event: UsageEvent) => void
  audio?: VoiceContract
  recall?: ReturnType<typeof createRecall>
  count?: (history: Message[], text: string, context: ChatContext) => Promise<number>
  summarize?: (previous: string, turns: Turn[]) => Promise<{summary: string, tokens?: number}>
  reviewCall?: (input: {
    time: string
    turns: Turn[]
    previous: string
    notes: Array<{text: string, ref: number}>
    signal: AbortSignal
  }) => Promise<CallReview>
}
export interface Status {
  readonly id: string
  readonly runId: string
  readonly active: boolean
  readonly calling: boolean
  readonly queued: number
  readonly reviews: number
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
export interface Recognizer {
  recognize(pcm: Uint8Array, signal: AbortSignal): Promise<string>
  close(): void | Promise<void>
}
export interface Capture {
  readonly source: 'camera' | 'screen'
  readonly version: number
  readonly id: string
  readonly at: number
}
export type DescribeFrame = (image: Uint8Array, capture: Capture, signal: AbortSignal, context: {
  recent: Turn[], currentUser: string, previous: string, previousAgeMs?: number
}) => Promise<string>
export interface LocalCallOptions {
  voice: ReadyVoice
  language?: 'zh' | 'ja'
  remember?: boolean
  pcmPlayback?: boolean
  audioStreaming?: boolean
  modelStreaming?: boolean
  recognizer?: Recognizer
  describeFrame?: DescribeFrame
}
export interface LocalCall extends Call {
  readonly route: 'local'
  poll(after: number, cancel?: AbortSignal): Promise<null | {seq: number, value: {
    type: string, id?: string, zh?: string, chunks?: string[], sound?: string, done?: boolean,
    heard?: string, version?: number, sightTicket?: string, fmt?: 'wav' | 'mp3', duration?: number
  }}>
  control(ack: {id: string, action: 'began' | 'played' | 'skipped'}): boolean
}
export interface TextInput {
  listen(event: TimedText): void
}
export interface SpeechInput {
  /** The session takes ownership of this 16 kHz mono s16le buffer and clears it after recognition. */
  hear(packet: {seq: number, phrase: number, more: boolean}, read: () => Uint8Array | Promise<Uint8Array>): Promise<boolean>
}
export interface VisionInput {
  setView(view: {version: number, on: boolean, screen?: boolean}): boolean
  frame(packet: {version: number, ticket: string}, read: null | ((signal: AbortSignal) => Uint8Array | Promise<Uint8Array>)): Promise<boolean>
}
export type AnsweredCall<T extends LocalCallOptions> = LocalCall &
  (T extends {recognizer: Recognizer} ? SpeechInput : 'recognizer' extends keyof T ? SpeechInput | TextInput : TextInput) &
  (T extends {describeFrame: DescribeFrame} ? VisionInput : {})
export interface Companion {
  readonly id: string
  start(): Status
  status(): Status
  stop(): Promise<void>
  chat(text: string, options?: {
    deliver?: (text: string, signal: AbortSignal) => Promise<boolean>
    signal?: AbortSignal
  }): Promise<string | null>
  openCall<T extends LocalCallOptions>(options: T): Promise<AnsweredCall<T>>
  openCall(options?: {remember?: boolean}): Promise<NativeCall>
  checkIn(): Promise<void>
  waitForReviews(): Promise<void>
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
