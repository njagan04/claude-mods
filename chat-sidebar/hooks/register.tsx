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
const QUIET = { id: PANE, title: 'Chats', closeOnEscape: true, rows: 30, backgroundColor: 'transparent' } as const
const OPEN = { ...QUIET, focus: true } as const // QUIET leaves the keys with the prompt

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
// True from a chat switch until the person moves in the list: the pane stays up and may still
// hold the keys, so r, d and n are off, or the first letter of a message could press one.
const resting = atom({ plugin: 'chat-sidebar', key: 'resting' } as const, false as boolean, {
  shape: 'resting-1',
})
// One-line message shown in the frame's last inside row instead of a toast.
const note = atom({ plugin: 'chat-sidebar', key: 'note' } as const, null as string | null, {
  shape: 'note-1',
})

// A message goes away by itself.
const NOTE_MS = 4000
let noteSeq = 0
const say = async ($: EngineInterface, text: string | null) => {
  const seq = ++noteSeq
  await update($, note, () => text)
  if (text) {
    $.clock.after(NOTE_MS, () => {
      if (seq === noteSeq) void update($, note, () => null)
    })
  }
}

const lastField = (text: string, field: string): string | undefined => {
  const all = [...text.matchAll(new RegExp(`"${field}":("(?:[^"\\\\]|\\\\.)*")`, 'g'))]
  const raw = all.at(-1)?.[1]
  try {
    return raw ? (JSON.parse(raw) as string) : undefined
  } catch {
    return undefined
  }
}

const titleIn = (text: string) =>
  lastField(text, 'customTitle') ?? lastField(text, 'aiTitle') ?? lastField(text, 'lastPrompt')

// When the last message was sent or answered. A file's own date also moves on a rename or
// on just opening the chat.
const lastMessageMs = (text: string): number | undefined => {
  for (const line of text.split('\n').reverse()) {
    if (!/"type":"(user|assistant)"/.test(line)) continue
    const ms = Date.parse(lastField(line, 'timestamp') ?? '')
    if (ms) return ms
  }
  return undefined
}

// Whether anyone wrote in the chat: slash commands like /sidebar or /model alone don't count.
const hasMessage = (text: string) =>
  text.split('\n').some(l =>
    /"type":"assistant"/.test(l) ||
    (/"type":"user"/.test(l) && !/"isMeta":true|<command-name>|<local-command-/.test(l)))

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

// Write a title where Claude Code itself keeps it: a custom-title and an agent-name line at
// the end of the chat's transcript, as /rename does, so /resume and the prompt bar show it. $.fs has no append, and
// rewriting a whole transcript could lose lines, so this goes through the OS.
const saveTitle = async ($: EngineInterface, id: string, title: string): Promise<boolean> => {
  const file = `${await projectDir($)}/${id}.jsonl`
  if (!(await $.fs.exists(file))) return false
  const windows = (await $.env.get('OS')) === 'Windows_NT'
  const { exitCode } = await $.process.run(
    windows
      ? ['cmd', '/c', 'findstr', '^^', '>>', file.replace(/\//g, '\\')] // copies stdin as is
      : ['sh', '-c', 'cat >> "$1"', 'sh', file],
    {
      stdin:
        JSON.stringify({ type: 'custom-title', customTitle: title, sessionId: id }) + '\n' +
        JSON.stringify({ type: 'agent-name', agentName: title, sessionId: id }) + '\n',
    },
  )
  return exitCode === 0
}

const DAY = 24 * 60 * 60 * 1000

// The process that has this chat open right now, in any pane: Claude Code keeps one file per
// running session beside its projects folder. A crash can leave one behind, so the process
// is checked too.
const openElsewhere = async ($: EngineInterface, id: string): Promise<boolean> => {
  if (id === (await $.session.id())) return false
  const dir = `${await projectDir($)}/../../sessions`
  for (const f of await $.fs.list(dir).catch(() => [])) {
    if (!f.name.endsWith('.json')) continue
    try {
      const row = JSON.parse(await $.fs.read(`${dir}/${f.name}`)) as { pid?: number; sessionId?: string }
      if (row.sessionId !== id || !row.pid) continue
      const windows = (await $.env.get('OS')) === 'Windows_NT'
      const { exitCode, stdout } = await $.process.run(
        windows ? ['tasklist', '/NH', '/FI', `PID eq ${row.pid}`] : ['kill', '-0', String(row.pid)],
      )
      if (windows ? stdout.includes(String(row.pid)) : exitCode === 0) return true
    } catch { /* a file mid-write, or gone since the listing */ }
  }
  return false
}

const loadChats = async ($: EngineInterface): Promise<Chat[]> => {
  const dir = await projectDir($)
  const current = await $.session.id()
  const files = (await $.fs.list(dir).catch(() => []))
    .filter(f => f.kind === 'file' && f.name.endsWith('.jsonl'))
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .filter((f, i) => i < MAX || f.name === `${current}.jsonl`)

  const list: Chat[] = []
  for (const f of files) {
    const id = f.name.replace(/\.jsonl$/, '')
    const custom = (await $.store.get(`rename:${id}`)) as string | undefined
    let title: string | undefined = custom
    // Renames made before 0.3.0 live only in the store: move them into the transcript.
    if (custom && id !== current && (await saveTitle($, id, custom).catch(() => false))) {
      await $.store.delete(`rename:${id}`)
    }
    let mtimeMs = f.mtimeMs
    // Only the tail: titles are appended as the chat goes, and a whole read of a long
    // chat is refused past 4 MiB. null = the read failed, which never means "empty".
    const text = await $.fs
      .read(`${dir}/${f.name}`, { offset: Math.max(0, f.size - TAIL), length: TAIL })
      .catch(() => null)
    if (text !== null) {
      title ??= titleIn(text)
      mtimeMs = lastMessageMs(text) ?? mtimeMs
      // Empty chat (opened, then left or switched away before any prompt), known only when the
      // read covered the whole file: never listed. Deleted once it is a day old and open
      // nowhere, as another pane may have just begun it.
      if (!title && f.size <= TAIL && id !== current && !hasMessage(text)) {
        if (
          !/"type":"(user|assistant)"/.test(text) &&
          (await $.clock.now()) - f.mtimeMs > DAY &&
          !(await openElsewhere($, id))
        ) {
          await removeFile($, `${dir}/${f.name}`).catch(() => undefined)
        }
        continue
      }
    }
    // Title unknown (read failed or none in the tail): still list it, by its short id.
    title ??= id === current ? 'New chat' : id.slice(0, 8)
    list.push({ id, title: title.replace(/\s+/g, ' ').trim(), mtimeMs })
  }
  list.sort((a, b) => b.mtimeMs - a.mtimeMs)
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
  if (switching) return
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
    // Saved and listed at once, even while Claude is replying.
    const isCurrent = chat.id === (await $.session.id())
    const saved = await saveTitle($, chat.id, answer).catch(() => false)
    if (saved || isCurrent) {
      await $.store.delete(`rename:${chat.id}`)
      await update($, chats, l => l.map(c => (c.id === chat.id ? { ...c, title: answer } : c)))
    } else {
      await say($, 'Rename failed.')
    }
    if (isCurrent) {
      // This session also holds its name in memory, which only /rename changes. It waits for
      // the reply to end, so it is not awaited here.
      await say($, 'Renamed. The prompt bar follows once Claude is idle.')
      void $.command.run({ command: 'rename', args: answer }).then(
        () => say($, null),
        () => say($, 'The prompt bar kept the old name.'),
      )
    } else if (saved && (await openElsewhere($, chat.id))) {
      await say($, 'Open in another pane, which may put its old name back.')
    }
  }
  if (id) await $.ui.focus({ requestId: PANE, key: rowKey(id) }).catch(() => undefined)
}

// $.fs has no delete, so this goes through the OS. The transcript is gone for good, so
// the first "d" arms the row (shown red in the pane) and a second "d" on it deletes.
const deleteFocused = async ($: EngineInterface) => {
  if (switching) return
  const { list, chat } = await focusedChat($)
  if (!chat) return say($, 'No chats to delete.')
  if (chat.id === (await $.session.id())) return say($, "Can't delete the chat you're in.")
  if ((await read($, armedDelete)) !== chat.id) {
    await say($, null) // also clears a pending "new chat?" question
    await update($, armedDelete, () => chat.id)
    return
  }
  await update($, armedDelete, () => null)
  if (await openElsewhere($, chat.id)) return say($, "Can't delete: open in another pane.")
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
  // Once the shorter list is drawn: the engine keeps the pointer by position, so moved now it
  // would land one row below the chat.
  if (next) {
    $.clock.after(80, () => {
      void $.ui.focus({ requestId: PANE, key: rowKey(next.id) }).catch(() => undefined)
    })
  }
}

// Reload the list and select the chat the session is in, wherever it sits.
const refresh = async ($: EngineInterface) => {
  const list = await loadChats($)
  const current = await $.session.id()
  await update($, chats, () => list)
  await update($, focused, () => current)
  return { list, current }
}

// Whether the person went into the sidebar and has not pressed Esc since.
let inSidebar = false

// Open the sidebar, or go back into it, on the current chat with r, d and n on.
const enterSidebar = async ($: EngineInterface) => {
  await $.ui.open(OPEN)
  await settleIn($)
}

const settleIn = async ($: EngineInterface) => {
  inSidebar = true
  await update($, armedDelete, () => null)
  await update($, renaming, () => null)
  await update($, resting, () => false)
  await say($, null)
  const key = rowKey(await $.session.id())
  await $.ui.focus({ requestId: PANE, key }).catch(() => undefined)
}

// Hand the keys to the prompt if the pane still has them, and leave it on screen.
const leaveSidebar = async ($: EngineInterface) => {
  inSidebar = false
  if (!(await $.ui.panes()).some(p => p.id === PANE && p.isFocused)) return
  await $.ui.close({ id: PANE })
  await $.ui.open(QUIET)
}

const closeSidebar = async ($: EngineInterface) => {
  inSidebar = false
  await update($, armedDelete, () => null)
  await say($, null)
  await $.ui.close({ id: PANE })
}

// Change chat with the sidebar left up: closing and reopening it would blink. Until the chat
// has loaded, which waits for a running reply, Enter, r, d and n do nothing.
let switching = false
const switchChat = async ($: EngineInterface, run: { command: string; args?: string }) => {
  if (switching) return
  switching = true
  const failed = await $.command.run(run).then(() => false, () => true)
  switching = false
  if (failed) return say($, "Couldn't switch chat.")
  await update($, resting, () => true)
  inSidebar = true
  const { current } = await refresh($)
  await $.ui.focus({ requestId: PANE, key: rowKey(current) }).catch(() => undefined)
}

// Plain /clear carries the chat's name into the new one; "/clear <name>" leaves that name on
// the old chat and starts the new one unnamed. '' when the open chat has no title.
const openChatTitle = async ($: EngineInterface): Promise<string> => {
  try {
    const file = `${await projectDir($)}/${await $.session.id()}.jsonl`
    const { size } = await $.fs.stat(file)
    const text = await $.fs.read(file, { offset: Math.max(0, size - TAIL), length: TAIL })
    return (titleIn(text) ?? '').replace(/\s+/g, ' ').trim().slice(0, 80)
  } catch {
    return ''
  }
}

// Give the open chat Claude's own title as its name once there is one, so the prompt bar
// shows it after the first reply. Only /rename can do that at this point: the title hook
// (title.mjs) runs only as a chat starts. A chat that has a name keeps it.
const NAME_TAIL = 3 * 1024 * 1024
const settled = new Set<string>() // chats known to have a name
const nameOpenChat = async ($: EngineInterface) => {
  const id = await $.session.id()
  if (settled.has(id)) return
  const file = `${await projectDir($)}/${id}.jsonl`
  const { size } = await $.fs.stat(file)
  const text = await $.fs.read(file, { offset: Math.max(0, size - NAME_TAIL), length: NAME_TAIL })
  if (lastField(text, 'customTitle') || lastField(text, 'agentName')) return void settled.add(id)
  const title = lastField(text, 'aiTitle')
  if (!title || (await $.session.id()) !== id) return // not written yet: the next reply retries
  settled.add(id)
  try {
    await $.command.run({ command: 'rename', args: title })
    await update($, chats, l => l.map(c => (c.id === id ? { ...c, title } : c)))
  } catch {
    settled.delete(id)
  }
}

// Same two-press confirm as delete, armed with a sentinel no chat id can equal.
const NEW = 'new-chat'
const newChat = async ($: EngineInterface) => {
  if (switching) return
  if ((await read($, armedDelete)) !== NEW) {
    await say($, null)
    await update($, armedDelete, () => NEW)
    return
  }
  await update($, armedDelete, () => null)
  await say($, null)
  await switchChat($, { command: 'clear', args: await openChatTitle($) })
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
    // Loaded ahead, so Alt+S, which opens the pane at once, has a list to show.
    if (e.isInteractive) $.clock.after(1000, () => void refresh($).catch(() => undefined))
    return next(e)
  })

  // A typed /clear starts an unnamed chat too, as "n" does.
  on('command.run', { command: 'clear' }, async ($, e, next) =>
    e.args.trim() ? next(e) : next({ ...e, args: await openChatTitle($) }),
  )

  // A moment later, not now: /rename waits for the turn, which waits for this hook, and the
  // title may land just after the reply.
  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId === undefined && (await $.session.surfaces()).length > 0) {
      $.clock.after(1500, () => void nameOpenChat($).catch(() => undefined))
    }
    return result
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
    const { list } = await refresh($)
    await enterSidebar($)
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
    if (!editing && !armed) {
      // Esc inside the sidebar only hands the keys to the prompt; the next one closes it.
      if (!inSidebar) return next(e)
      inSidebar = false
      await update($, resting, () => false)
      return { value: undefined }
    }
    await update($, renaming, () => null)
    await update($, armedDelete, () => null)
    await say($, null)
    // Esc also handed the keys back to the prompt; take them again and land on the row.
    await $.ui.open(OPEN)
    const sel = editing ?? (await read($, focused))
    if (sel) await $.ui.focus({ requestId: PANE, key: rowKey(sel) }).catch(() => undefined)
    return { value: undefined } // answered without next: the pane stays open
  })

  // Alt+S goes into the sidebar from the prompt, opening it if need be, and back out of it.
  // Right after a switch the person is typing at the prompt, though the pane still has the
  // keys: there it goes in, by turning r, d and n back on.
  on('ui.key', { key: 's', meta: true }, async ($, e, next) => {
    if (e.component === 'Prompt') {
      // A pane can't take the keys over typed text, but the engine's own focus action can: with
      // the key bound to it in keybindings.json, let it run. It needs the pane on screen.
      if (e.action === 'abovePrompt:focus' && (await $.ui.panes()).some(p => p.id === PANE && p.isShown)) {
        $.clock.after(80, () => {
          void settleIn($).then(() => refresh($)).catch(() => undefined)
        })
        return next(e)
      }
      // Opened before the list is reloaded: the engine waits only 50 ms for the open.
      void enterSidebar($).then(() => refresh($)).catch(() => undefined)
      return {}
    }
    if (e.requestId !== PANE) return next(e)
    if (await read($, resting)) {
      await update($, resting, () => false)
      return {}
    }
    await update($, armedDelete, () => null)
    await update($, renaming, () => null)
    // Bound to abovePrompt:leave in keybindings.json, the engine may hand the keys back
    // itself. Where it did not, reopen the pane without them, which may flicker.
    const bound = e.action === 'abovePrompt:leave'
    $.clock.after(bound ? 80 : 0, () => void leaveSidebar($).catch(() => undefined))
    return bound ? next(e) : {}
  })

  // Esc on a rename, delete or new-chat question cancels just that. Taken here, before the
  // engine hands the keys to the prompt; answered at once, as it waits only 50 ms.
  on('ui.key', { key: 'escape', component: 'Pane', requestId: PANE }, async ($, e, next) => {
    const editing = await read($, renaming)
    if (!editing && !(await read($, armedDelete))) return next(e)
    const row = editing ?? (await read($, focused))
    const cancel = async () => {
      // The ring leaves the field before the field goes.
      if (row) await $.ui.focus({ requestId: PANE, key: rowKey(row) }).catch(() => undefined)
      await update($, renaming, () => null)
      await update($, armedDelete, () => null)
      await say($, null)
    }
    void cancel().catch(() => undefined)
    return {}
  })

  // q closes the sidebar from inside it, also while Claude is replying. Not in the rename
  // field, nor right after a switch, where it may be the first letter of a message.
  on('ui.key', { key: 'q', component: 'Pane', requestId: PANE }, async ($, e, next) => {
    if (e.ctrl || e.meta || (await read($, renaming)) || (await read($, resting))) return next(e)
    void closeSidebar($).catch(() => undefined)
    return {}
  })

  on('ui.focus', { requestId: PANE }, async ($, e, next) => {
    const el = e.element
    if (el) inSidebar = true
    if (el && el.startsWith('row:')) {
      const id = el.slice(4)
      const moved = (await read($, focused)) !== id
      await update($, focused, () => id)
      if (moved) await update($, resting, () => false)
      if (moved || (await read($, armedDelete)) === NEW) await say($, null)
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
    const now = await $.clock.now()
    const current = await $.session.id()

    const NB = ' '
    const MARGIN = 1 // columns kept clear of the splitter between the chat and a docked pane
    const W = Math.max(23, e.props.bodyColumns - MARGIN) // frame width, corners included
    const said = await read($, note)
    const message = said && truncate(said, W - 4) // a wrapped one would push the hints down
    const inner = W - 4 // between "│ " and " │"
    const AGE_W = 4
    const PAD = 1 // extra left padding inside the frame, beyond the border's own space
    const titleRoom = Math.max(6, inner - PAD - 2 - AGE_W - 1) // 2 = "* " marker
    const edge = 'inactive' // one color whether or not the pane has the keys
    const bar = (n: number) => '─'.repeat(Math.max(0, n))

    const label = `${NB}Chats${NB}`
    const hint = `${NB}alt+s${NB}` // the key that goes into the sidebar
    const at = list.findIndex(c => c.id === sel)
    const count = list.length ? `${NB}${at + 1 || 1} of ${list.length}${NB}` : ''
    const side = <Text color={edge}>{'│' + NB.repeat(1 + PAD)}</Text>
    const sideR = <Text color={edge}>{NB + '│'}</Text>
    // An empty framed row: the padding inside the box and the fill below the chats.
    const blank = <Text color={edge}>{'│' + NB.repeat(W - 2) + '│'}</Text>
    // Rows outside the list: 2 edges, 2 padding rows inside and the hints on the pane's last
    // row. A message takes the lower padding row, so nothing moves. The rest is fill.
    const fill = Math.max(0, e.props.scroll.bodyRows - 5 - Math.max(1, list.length))
    const isResting = await read($, resting)
    const key = (hotkey: string) => (isResting ? {} : { hotkey })
    const editingChat = list.find(c => c.id === editing)
    const armedChat = list.find(c => c.id === armed)

    return (
      <Box flexDirection="column" paddingLeft={MARGIN}>
        <Box flexDirection="row">
          <Text color={edge}>╭─</Text>
          <Text bold>{label}</Text>
          <Text color={edge}>{bar(W - 4 - label.length - hint.length)}</Text>
          <Text dimColor>{hint}</Text>
          <Text color={edge}>─╮</Text>
        </Box>
        {blank}
        {list.length === 0 && blank /* not loaded yet: the open chat is always listed */}
        {list.map(chat => {
          const isCurrent = chat.id === current
          const color = chat.id === sel ? 'claude' : undefined
          const title = chat.title
          return (
            <Box key={chat.id} flexDirection="column">
            <Box flexDirection="row">
              <Button
                key={rowKey(chat.id)}
                plain
                autoFocus={isCurrent ? true : undefined}
                onPress={async () => {
                  if (isCurrent) return
                  await switchChat($, { command: 'resume', args: chat.id })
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
        {message ? (
          <Box flexDirection="row">
            <Text color={edge}>│</Text>
            <Text color="claude">
              {(NB.repeat(Math.floor((W - 2 - message.length) / 2)) + message).padEnd(W - 2, NB)}
            </Text>
            <Text color={edge}>│</Text>
          </Box>
        ) : (
          blank
        )}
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
              <Button plain {...key('r')} onPress={() => startRename($)}>
                rename
              </Button>
            )}
            {list.length > 0 && <Text dimColor>│</Text>}
            {list.length > 0 && (
              <Button plain {...key('d')} onPress={() => deleteFocused($)}>
                delete
              </Button>
            )}
            <Text dimColor>│</Text>
            <Button plain {...key('n')} onPress={() => newChat($)}>
              new
            </Button>
            {W >= 50 && <Text dimColor>│</Text>}
            {W >= 50 && (
              <Button plain {...key('q')} onPress={() => closeSidebar($)}>
                quit
              </Button>
            )}
          </Box>
        )}
      </Box>
    )
  })
}
