// Minimal ambient declarations for the Node built-ins this worker uses.
// The plugin tsconfig only loads Orca's generated typings (no @types/node), while the Orca
// worker runs in Node and resolves node:* imports at runtime. Keep this file to what is used.
declare module 'node:fs' {
  export function readFileSync(path: string, encoding: 'utf8'): string
  export function writeFileSync(path: string, data: string, options?: { mode?: number }): void
  export function mkdirSync(path: string, options?: { recursive?: boolean }): void
}

declare module 'node:os' {
  export function homedir(): string
}

declare module 'node:path' {
  export function dirname(path: string): string
  export function join(...parts: string[]): string
}

declare module 'node:crypto' {
  interface Hash {
    update(data: string): Hash
    digest(encoding: 'hex'): string
  }
  export function createHash(algorithm: string): Hash
}

declare const process: {
  env: Record<string, string | undefined>
  cwd(): string
}
