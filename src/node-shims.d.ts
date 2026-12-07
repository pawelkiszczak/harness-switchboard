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
  export function writeFile(path: string, data: string, encoding?: 'utf8'): Promise<void>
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

declare const process: {
  readonly env: Record<string, string | undefined>
  readonly platform: string
}
