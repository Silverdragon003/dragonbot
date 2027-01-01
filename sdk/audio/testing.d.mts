import type {ReadyVoice, SpeechJob, SpeechOutput, VoiceCaps, VoiceOptions} from './index.mjs'

export interface MockVoiceOptions extends VoiceOptions {
  firstPartMs?: number
  intervalMs?: number
}
export interface MockVoice extends ReadyVoice {
  readonly closed: boolean
  readonly requests: readonly {job: SpeechJob, output: SpeechOutput, signal: AbortSignal}[]
}
/** Silent WAV or two PCM chunks at 24 kHz. No devices or external services. */
export function createMockVoice(options?: MockVoiceOptions): MockVoice
export type VoiceFactory = () => ReadyVoice | Promise<ReadyVoice>
export interface VoiceCheckOptions {
  language?: 'zh' | 'ja'
  text?: string
}
export interface VoiceCheckReport {
  capabilities: VoiceCaps
  clipMs: number
  chunks: number
  pcmMs?: number
}
/** Opens one voice and releases it even if verification throws. */
export function verifyVoiceContract(open: VoiceFactory, options?: VoiceCheckOptions): Promise<VoiceCheckReport>
/** Register a test using node:test. */
export function testVoiceContract(name: string, open: VoiceFactory, options?: VoiceCheckOptions): Promise<void>
