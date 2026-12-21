import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Chat } from '../types'

const PANE = 'chat-sidebar'
const MAX = 30
const TAIL = 256 * 1024 // bytes read from the end of a chat file to find its title
const RENAME_KEY = 'rename-input'
// rows: ask for a tall pane above the prompt (the engine caps it at what the layout
// spares; default is a third), so the box reaches down to the typing area.
// backgroundColor transparent: no pane fill, so the terminal's own background (a colour,
// acrylic or image) shows through instead of a black block.
const OPEN = { id: PANE, title: 'Chats', focus: true, closeOnEscape: true, rows: 30, backgroundColor: 'transparent' } as const

const chats = atom({ plugin: 'chat-sidebar', key: 'chats' } as const, [] as Chat[], {
  shape: 'chats-2',
})
const focused = atom({ plugin: 'chat-sidebar', key: 'focused' } as const, null as string | null, {
  shape: 'focused-1',
})
// Everything the pane asks or says stays inside the pane: a dialog ($.ui.ask) or a toast
// is drawn under the prompt and pushes the layout down.
// Chat id waiting for a second "d" press.
const armedDelete = atom({ plugin: 'chat-sidebar', key: 'armedDelete' } as const, null as string | null, {
  shape: 'armed-1',
})
// Chat id whose title is being edited in the pane's input.
const renaming = atom({ plugin: 'chat-sidebar', key: 'renaming' } as const, null as string | null, {
  shape: 'renaming-1',
})
// One-line message shown under the frame instead of a toast.
const note = atom({ plugin: 'chat-sidebar', key: 'note' } as const, null as string | null, {
  shape: 'note-1',
})

const say = ($: EngineInterface, text: string | null) => update($, note, () => text)

const lastField = (text: string, field: string): string | undefined => {
  const all = [...text.matchAll(new RegExp(`"${field}":("(?:[^"\\\\]|\\\\.)*")`, 'g'))]
  const raw = all.at(-1)?.[1]
  try {
    return raw ? (JSON.parse(raw) as string) : undefined
  } catch {
    return undefined
  }
}

const ago = (ms: number, now: number) => {
  const m = Math.round((now - ms) / 60000)
  if (m < 1) return 'now'
  if (m < 60) return `${m}m`
  if (m < 1440) return `${Math.round(m / 60)}h`
  const d = Math.round(m / 1440)
  if (d < 30) return `${d}d`
  return `${Math.round(d / 30)}mo`
}

const rowKey = (id: string) => `row:${id}`

// The folder of this chat's own transcript: the folder the session started in, which
// stays put when a command moves the session's cwd. Built from the cwd only when the
// session keeps no transcript.
const projectDir = async ($: EngineInterface) => {
  const { transcriptPath } = await $.session.info()
  if (transcriptPath) return transcriptPath.replace(/[\\/][^\\/]*$/, '')
  const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME')) ?? ''
  return `${home}/.claude/projects/${(await $.session.cwd()).replace(/[^a-zA-Z0-9]/g, '-')}`
}

const removeFile = async ($: EngineInterface, file: string) => {
  const windows = (await $.env.get('OS')) === 'Windows_NT'
  return $.process.run(
    windows ? ['cmd', '/c', 'del', '/q', file.replace(/\//g, '\\')] : ['rm', '-f', file],
  )
}

const loadChats = async ($: EngineInterface): Promise<Chat[]> => {
  const dir = await projectDir($)
  const files = (await $.fs.list(dir).catch(() => []))
    .filter(f => f.kind === 'file' && f.name.endsWith('.jsonl'))
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, MAX)

  const current = await $.session.id()
  const list: Chat[] = []
  for (const f of files) {
    const id = f.name.replace(/\.jsonl$/, '')
    const custom = (await $.store.get(`rename:${id}`)) as string | undefined
    let title: string | undefined = custom
    if (!title) {
      // Only the tail: titles are appended as the chat goes, and a whole read of a long
      // chat is refused past 4 MiB. null = the read failed, which never means "empty".
      const text = await $.fs
        .read(`${dir}/${f.name}`, { offset: Math.max(0, f.size - TAIL), length: TAIL })
        .catch(() => null)
      if (text !== null) {
        title =
          lastField(text, 'customTitle') ?? lastField(text, 'aiTitle') ?? lastField(text, 'lastPrompt')
        // Abandoned empty chat (opened, then left or switched away before any prompt):
        // delete it, but only when the read covered the whole file and still found no title.
        if (!title && f.size <= TAIL && id !== current) {
          await removeFile($, `${dir}/${f.name}`).catch(() => undefined)
          continue
        }
      }
    }
    // Title unknown (read failed or none in the tail): still list it, by its short id.
    title ??= id.slice(0, 8)
    list.push({ id, title: title.replace(/\s+/g, ' ').trim(), mtimeMs: f.mtimeMs })
  }
  // The current chat may have no prompt yet (or no file at all): list it at the top.
  if (!list.some(c => c.id === current)) {
    const custom = (await $.store.get(`rename:${current}`)) as string | undefined
    list.unshift({ id: current, title: custom ?? 'New chat', mtimeMs: await $.clock.now() })
  }
  return list
}

const focusedChat = async ($: EngineInterface) => {
  const list = await read($, chats)
  const id = await read($, focused)
  return { list, chat: list.find(c => c.id === id) ?? list[0] }
}

const startRename = async ($: EngineInterface) => {
  const { chat } = await focusedChat($)
  if (!chat) return say($, 'No chats to rename.')
  await update($, armedDelete, () => null)
  await say($, null)
  await update($, renaming, () => chat.id)
  await $.ui.focus({ requestId: PANE, key: RENAME_KEY }).catch(() => undefined)
}

const finishRename = async ($: EngineInterface, value: string) => {
  const id = await read($, renaming)
  await update($, renaming, () => null)
  const answer = value.trim()
  const chat = (await read($, chats)).find(c => c.id === id)
  if (chat && answer && answer !== chat.title) {
    await $.store.set(`rename:${chat.id}`, answer)
    await update($, chats, l => l.map(c => (c.id === chat.id ? { ...c, title: answer } : c)))
  }
  if (id) await $.ui.focus({ requestId: PANE, key: rowKey(id) }).catch(() => undefined)
}

// $.fs has no delete, so this goes through the OS. The transcript is gone for good, so
// the first "d" arms the row (shown red in the pane) and a second "d" on it deletes.
const deleteFocused = async ($: EngineInterface) => {
  const { list, chat } = await focusedChat($)
  if (!chat) return say($, 'No chats to delete.')
  if (chat.id === (await $.session.id())) return say($, "Can't delete the chat you're in.")
  if ((await read($, armedDelete)) !== chat.id) {
    await say($, null) // also clears a pending "new chat?" question
    await update($, armedDelete, () => chat.id)
    return
  }
  await update($, armedDelete, () => null)
  const file = `${await projectDir($)}/${chat.id}.jsonl`
  const { exitCode, stderr } = await removeFile($, file)
  if (exitCode !== 0 || (await $.fs.exists(file))) {
    return say($, `Delete failed: ${stderr.trim() || 'file still there'}`)
  }
  await $.store.delete(`rename:${chat.id}`)
  const rest = list.filter(c => c.id !== chat.id)
  await update($, chats, () => rest)
  const next = rest[Math.min(list.indexOf(chat), rest.length - 1)]
  await update($, focused, () => next?.id ?? null)
  if (next) await $.ui.focus({ requestId: PANE, key: rowKey(next.id) }).catch(() => undefined)
}

// Same two-press confirm as delete, armed with a sentinel no chat id can equal.
const NEW = 'new-chat'
const newChat = async ($: EngineInterface) => {
  if ((await read($, armedDelete)) !== NEW) {
    await say($, null)
    await update($, armedDelete, () => NEW)
    return
  }
  await update($, armedDelete, () => null)
  await say($, null)
  await $.ui.close({ id: PANE })
  await $.command.run({ command: 'clear' })
}

// Title is cut to the room left of the age column; Button children can't flex-shrink.
const truncate = (s: string, width: number) =>
  s.length <= width ? s : s.slice(0, Math.max(1, width - 1)) + '…'

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'sidebar',
      description: "Show this project's past chats; ↑↓ to pick, Enter to resume, r rename, d delete, n new",
      immediate: true, // opens mid-turn, like /btw, instead of waiting for the turn to end
    })
    return next(e)
  })

  // Not sidebar-related; lives here because this is the mod every session loads.
  // Warns once per 5h window (keyed by its reset time) when usage passes 75%.
  on('session.measure', async ($, e, next) => {
    const w = e.rateLimits.find(r => r.kind === 'five_hour')
    const key = `warned5h:${w?.resetsAt}`
    if (w && w.percentUsed > 75 && !(await $.store.get(key))) {
      await $.store.set(key, true)
      const reset = w.resetsAt
        ? ` Resets at ${new Date(w.resetsAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.`
        : ''
      const text = `5h usage at ${Math.round(w.percentUsed)}%.${reset}`
      $.ui.toast(text, { timeoutMs: 8000 })
      await $.ui.notify(text, { title: 'Claude usage' }).catch(() => undefined)
    }
    return next(e)
  })

  on('command.run', { command: 'sidebar' }, async $ => {
    const list = await loadChats($)
    await update($, chats, () => list)
    if (list.length > 0) await update($, focused, () => list[0]!.id)
    await update($, armedDelete, () => null)
    await update($, renaming, () => null)
    await say($, null)
    await $.ui.open(OPEN)
    return {
      text: list.length ? `${list.length} chats loaded.` : 'No past chats for this project.',
    }
  })

  // Esc backs out one step: a rename, delete or new-chat question pending is cancelled
  // and the pane stays; with nothing pending, Esc closes the pane as before.
  on('ui.close', async ($, e, next) => {
    if (e.id !== PANE || e.origin.kind !== 'person') return next(e)
    const editing = await read($, renaming)
    const armed = await read($, armedDelete)
    if (!editing && !armed) return next(e)
    await update($, renaming, () => null)
    await update($, armedDelete, () => null)
    await say($, null)
    // Esc also handed the keys back to the prompt; take them again and land on the row.
    await $.ui.open(OPEN)
    const sel = editing ?? (await read($, focused))
    if (sel) await $.ui.focus({ requestId: PANE, key: rowKey(sel) }).catch(() => undefined)
    return { value: undefined } // answered without next: the pane stays open
  })

  on('ui.focus', { requestId: PANE }, async ($, e, next) => {
    const el = e.element
    if (el && el.startsWith('row:')) {
      const id = el.slice(4)
      await update($, focused, () => id)
      if ((await read($, armedDelete)) === NEW) await say($, null)
      await update($, armedDelete, a => (a === id ? a : null)) // moving away cancels a delete or new
      await update($, renaming, () => null) // and an unfinished rename
    }
    return next(e)
  })

  // Lazygit-style panel: a hand-drawn rounded frame (Box borders can't carry a title or
  // counter), the title in the top edge, "n of N" in the bottom edge, key hints below.
  // Only the left border cell of a row is its Button: the engine always inverts a focused
  // Button and no prop turns that off, so the selection shows as orange text instead.
  // Padding is non-breaking spaces: the renderer collapses runs of normal ones.
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Input } = $.ui.resolve(e)
    const list = await read($, chats)
    const sel = await read($, focused)
    const armed = await read($, armedDelete)
    const editing = await read($, renaming)
    const message = await read($, note)
    const now = await $.clock.now()
    const current = await $.session.id()

    const NB = ' '
    const W = Math.max(24, e.props.bodyColumns) // frame width, corners included
    const inner = W - 4 // between "│ " and " │"
    const AGE_W = 4
    const PAD = 1 // extra left padding inside the frame, beyond the border's own space
    const titleRoom = Math.max(6, inner - PAD - 2 - AGE_W - 1) // 2 = "* " marker
    const edge = 'inactive' // one color whether or not the pane has the keys
    const bar = (n: number) => '─'.repeat(Math.max(0, n))

    const label = `${NB}Chats${NB}`
    const at = list.findIndex(c => c.id === sel)
    const count = list.length ? `${NB}${at + 1 || 1} of ${list.length}${NB}` : ''
    const side = <Text color={edge}>{'│' + NB.repeat(1 + PAD)}</Text>
    const sideR = <Text color={edge}>{NB + '│'}</Text>
    // An empty framed row: the padding inside the box and the fill below the chats.
    const blank = <Text color={edge}>{'│' + NB.repeat(W - 2) + '│'}</Text>
    // Rows outside the list: 2 edges, 2 padding rows inside, the hints, and the message
    // when there is one. The rest is fill, so the box's bottom edge sits on the hints.
    const fill = Math.max(
      0,
      e.props.scroll.bodyRows - 5 - (message ? 1 : 0) - Math.max(1, list.length),
    )
    const editingChat = list.find(c => c.id === editing)
    const armedChat = list.find(c => c.id === armed)

    return (
      <Box flexDirection="column">
        <Box flexDirection="row">
          <Text color={edge}>╭─</Text>
          <Text bold>{label}</Text>
          <Text color={edge}>{bar(W - 3 - label.length) + '╮'}</Text>
        </Box>
        {blank}
        {list.length === 0 && (
          <Box flexDirection="row">
            {side}
            <Text dimColor>{'No past chats for this project.'.slice(0, inner - PAD).padEnd(inner - PAD, NB)}</Text>
            {sideR}
          </Box>
        )}
        {list.map((chat, i) => {
          const isCurrent = chat.id === current
          const color = chat.id === sel ? 'claude' : undefined
          const title = chat.title
          return (
            <Box key={chat.id} flexDirection="column">
            <Box flexDirection="row">
              <Button
                key={rowKey(chat.id)}
                plain
                autoFocus={i === 0 ? true : undefined}
                onPress={async () => {
                  if (isCurrent) return say($, "You're already in this chat.")
                  await $.ui.close({ id: PANE })
                  await $.command.run({ command: 'resume', args: chat.id })
                }}
              >
                <Text color={edge}>│</Text>
              </Button>
              <Text color={color}>
                {NB.repeat(1 + PAD) + (isCurrent ? '*' + NB : NB + NB)}
                {truncate(title, titleRoom).padEnd(titleRoom + 1, NB)}
              </Text>
              <Text color={color} dimColor={!color}>
                {ago(chat.mtimeMs, now).padStart(AGE_W, NB)}
              </Text>
              {sideR}
            </Box>
            </Box>
          )
        })}
        {Array.from({ length: fill }, (_, i) => (
          <Box key={`fill${i}`} flexDirection="row">
            {blank}
          </Box>
        ))}
        {blank}
        <Text color={edge}>{'╰' + bar(W - 3 - count.length) + count + '─╯'}</Text>
        {editingChat ? (
          // The engine draws the field's ↵ mark right after its text and offers no way to
          // move it; the word label is blanked so only the mark shows.
          <Input
            key={RENAME_KEY}
            label="Rename:"
            value={editingChat.title}
            submitLabel={NB}
            onSubmit={value => finishRename($, value)}
          />
        ) : armedChat || armed === NEW ? (
          // The confirm takes the hint line's place, like the rename field. Its Button keeps
          // the hotkey mounted, so the second press still reaches it.
          <Box flexDirection="row" gap={1}>
            <Text color="error">
              {armedChat
                ? `Delete "${truncate(armedChat.title, Math.max(10, W - 34))}"?`
                : 'Start a new chat?'}
            </Text>
            {armedChat ? (
              <Button plain hotkey="d" onPress={() => deleteFocused($)}>
                yes, delete
              </Button>
            ) : (
              <Button plain hotkey="n" onPress={() => newChat($)}>
                yes, new chat
              </Button>
            )}
          </Box>
        ) : (
          <Box flexDirection="row" gap={1}>
            <Text dimColor>{`open: ↵${list.length > 0 ? ' │' : ''}`}</Text>
            {list.length > 0 && (
              <Button plain hotkey="r" onPress={() => startRename($)}>
                rename
              </Button>
            )}
            {list.length > 0 && <Text dimColor>│</Text>}
            {list.length > 0 && (
              <Button plain hotkey="d" onPress={() => deleteFocused($)}>
                delete
              </Button>
            )}
            <Text dimColor>│</Text>
            <Button plain hotkey="n" onPress={() => newChat($)}>
              new
            </Button>
          </Box>
        )}
        {message && <Text color="claude">{message}</Text>}
      </Box>
    )
  })
}
