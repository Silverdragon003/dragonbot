export interface VoiceCaps {
  readonly version: 1
  readonly textInput: 'phrase' | 'phrase-and-deltas'
  readonly audioOutput: 'clip' | 'clip-and-pcm24'
  readonly tones: readonly string[]
  readonly cancel: 'interrupt' | 'discard'
}
export interface VoiceOptions {
  streaming?: boolean
  interruptible?: boolean
  tones?: readonly string[]
}
export function voiceCaps(options?: VoiceOptions): VoiceCaps
export function parseVoiceCaps(raw: unknown): VoiceCaps | null

export interface SpeechJob {
  readonly requestId: string
  readonly utteranceId: string
  readonly segmentId: string
  readonly language: string
  readonly text: string
  readonly tone?: string
}
export type SpeechOutput = 'clip' | 'pcm24'
export type AudioPart =
  | {kind: 'clip', mime: 'audio/wav' | 'audio/mpeg', bytes: Uint8Array, durationMs: number}
  /** Zero-based chunks of mono signed 16-bit little-endian audio at 24 kHz. */
  | {kind: 'pcm', index: number, bytes: Uint8Array}
  | {kind: 'done', totalSamples: number}

export interface ReadyVoice {
  readonly capabilities: VoiceCaps
  synthesize(job: SpeechJob, output: SpeechOutput, signal: AbortSignal): AsyncIterable<AudioPart>
  release(): Promise<void>
}
export interface BoundVoice extends Pick<ReadyVoice, 'capabilities' | 'synthesize'> {
  readonly ready: Promise<unknown>
  readonly closed: boolean
  close(): void
}
export interface SpeechRequest {
  line: string
  language: string
  tone?: string
  id?: string
  utteranceId?: string
  signal?: AbortSignal
  streaming?: boolean
  /** Called as soon as a validated PCM chunk is ready. */
  onChunk?: (base64: string) => void
}
export type SpeechResult =
  | {sound: string, fmt: 'wav' | 'mp3', duration: number}
  | {sound?: never, fmt?: never, duration: number}
export interface VoiceContract {
  voiceCapabilities(voice: ReadyVoice | BoundVoice): VoiceCaps
  usePcm(voice: ReadyVoice | BoundVoice, enabled: boolean, language: string, client?: {pcmPlayback?: boolean}): boolean
  bindVoice(voice: ReadyVoice | BoundVoice, owner?: object): BoundVoice
  renderSpeech(voice: ReadyVoice | BoundVoice, request: SpeechRequest): Promise<SpeechResult>
}
/** Share one contract across leases of the same worker. */
export function createVoiceContract(): VoiceContract
