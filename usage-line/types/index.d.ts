// One coloured piece of the line; color undefined = the line's plain grey.
export type Seg = { text: string; color?: string }

declare module 'claude-code' {
  interface PluginState {
    'usage-line': {
      line: Shaped<Seg[]>
    }
  }
}
