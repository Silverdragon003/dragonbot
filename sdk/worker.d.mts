/** Versioned private stdio. A run is scoped to the pipe opened by the host. */
export const workerVersion: 1;
export const commandLimit: number;
export const eventLimit: number;
export type ResultType = 'controlResult' | 'memoryResult' | 'importResult' | 'nativeResult' | 'auditionResult';
export type CommandType = 'activity' | 'retire' | 'qqConnection' | 'preference' | 'call' | 'bili'
  | 'avatarStudio' | 'phoneTunnel' | 'memory' | 'nativeVoice' | 'import' | 'export' | 'audition';
export type Packet = Readonly<{ v: 1, type: string, request?: number } & Record<string, unknown>>;
export type ResultPacket = Packet & { type: ResultType, request: number, result: string };
export type RequestPacket = Packet & { type: CommandType, request: number };
export type Notification = Packet & { type: 'refreshVoices' | 'refreshRvc' | 'selectBot' | 'confirmBinding' | 'nativeVoice' | 'audition', request?: never };
export function resultFor(type: unknown): ResultType | undefined;
export function isResult(type: unknown): type is ResultType;
export function validStartup(item: unknown): item is { v: 1 } & Record<string, unknown>;
export function validCommand(item: unknown): item is RequestPacket | Notification;
export function validEvent(item: unknown): item is Packet;
export function matchesResult(expected: unknown, packet: unknown): packet is ResultPacket;
export function createCommandReader(): (item: unknown) => item is RequestPacket | Notification;
