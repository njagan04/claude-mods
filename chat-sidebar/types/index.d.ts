export type Chat = { id: string; title: string; mtimeMs: number }

declare module 'claude-code' {
  interface PluginState {
    'chat-sidebar': {
      chats: Shaped<Chat[]>
      focused: Shaped<string | null>
      armedDelete: Shaped<string | null>
      renaming: Shaped<string | null>
      note: Shaped<string | null>
      resting: Shaped<boolean>
    }
  }
}
