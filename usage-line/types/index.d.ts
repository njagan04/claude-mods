// One coloured piece of the line; color undefined = the line's plain grey; drop = how soon
// it goes in a narrow pane (1 first, absent never); right = pinned to
// the right edge.
export type Seg = { text: string; color?: string; drop?: number; right?: true }

declare module 'claude-code' {
  interface PluginState {
    'usage-line': {
      line: Shaped<Seg[][]>
      footer: Shaped<number>
    }
  }
}
