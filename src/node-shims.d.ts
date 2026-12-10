// Minimal ambient typings for Node built-ins used by the trusted-worker runtime.
// Keeps the plugin self-contained with zero npm dependencies.

declare module 'node:os' {
  export function homedir(): string
  export function tmpdir(): string
  export function platform(): string
}

declare module 'node:path' {
  export function join(...paths: string[]): string
  export function dirname(p: string): string
  export function basename(p: string): string
  export function resolve(...paths: string[]): string
  export const sep: string
}

declare module 'node:fs/promises' {
  export function readFile(path: string, encoding: 'utf8'): Promise<string>
  export function writeFile(
    path: string,
    data: string,
    options?: 'utf8' | { encoding?: 'utf8'; mode?: number }
  ): Promise<void>
  export function mkdir(path: string, options?: { recursive?: boolean }): Promise<string | undefined>
  export function copyFile(src: string, dest: string): Promise<void>
  export function rename(oldPath: string, newPath: string): Promise<void>
  export function unlink(path: string): Promise<void>
  export function access(path: string): Promise<void>
  export function stat(
    path: string
  ): Promise<{ isFile(): boolean; isDirectory(): boolean; mtimeMs: number; mode: number }>
  export function chmod(path: string, mode: number): Promise<void>
  export function readdir(
    path: string,
    options: { withFileTypes: true }
  ): Promise<Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>>
  export function rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>
}

declare module 'node:child_process' {
  export interface ExecFileOptions {
    cwd?: string
    env?: Record<string, string | undefined>
    timeout?: number
    maxBuffer?: number
  }
  export function execFile(
    file: string,
    args: readonly string[],
    options: ExecFileOptions,
    callback: (error: (Error & { code?: number | string }) | null, stdout: string, stderr: string) => void
  ): void
}

declare module 'node:http' {
  export interface IncomingMessage {
    method?: string
    url?: string
    headers: Record<string, string | string[] | undefined>
    resume?(): void
    destroy?(error?: Error): void
    on(event: 'data', listener: (chunk: Uint8Array | string) => void): this
    on(event: 'end', listener: () => void): this
    on(event: 'error', listener: (err: Error) => void): this
  }
  export interface ServerResponse {
    statusCode: number
    headersSent: boolean
    writableEnded: boolean
    setHeader(name: string, value: string | string[]): void
    writeHead(statusCode: number, headers?: Record<string, string>): this
    write(chunk: string | Uint8Array): boolean
    end(chunk?: string | Uint8Array): this
  }
  export interface Server {
    listen(port: number, host: string, listeningListener?: () => void): this
    close(callback?: (err?: Error) => void): this
    closeAllConnections?(): void
    address(): { port: number; address: string; family: string } | string | null
    on(event: 'error', listener: (err: Error) => void): this
  }
  export function createServer(
    requestListener: (req: IncomingMessage, res: ServerResponse) => void
  ): Server
}

declare module 'node:crypto' {
  export function randomBytes(size: number): Buffer
  export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean
}

interface Buffer extends Uint8Array {
  toString(encoding?: string): string
}

interface BufferConstructor {
  from(value: string, encoding?: string): Buffer
  from(value: Uint8Array): Buffer
  concat(list: readonly Uint8Array[]): Buffer
  isBuffer(obj: unknown): obj is Buffer
}

declare var Buffer: BufferConstructor

declare const process: {
  readonly env: Record<string, string | undefined>
  readonly platform: string
}
