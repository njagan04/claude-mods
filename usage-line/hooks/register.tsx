import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderElement, SessionContextUsage, SessionRateLimit } from 'claude-code'

import type { Seg } from '../types'

// The status line, drawn by a mod: model (effort) │ Ctx % │ 5h % ↻ reset │ 7d % ↻ reset │ [tasks] %.
// It sits on its own row right below the hint line ("auto mode on ..."). Figures come from the engine's own measurements: nothing to install.

// Non-breaking spaces: the renderer collapses runs of normal spaces.
const N = ' '
// The bar between two parts, with n blanks on each side.
const sep = (n: number): Seg => ({ text: `${N.repeat(n)}│${N.repeat(n)}` })
// The Dimidium terminal scheme's ANSI colours, as the original bash status line showed them.
const PLAIN = '#999999', GREEN = '#60B442', YELLOW = '#DB9C11', RED = '#CF494C', CYAN = '#1DB6BB', DIM = '#4C4C4C'
const TICK = 2000
const FRAME = 400 // the working arrow's step

// The parts of the row, each one or more pieces. A piece with a `drop` goes when the row is
// too narrow for all of them, lowest number first.
const line = atom({ plugin: 'usage-line', key: 'line' } as const, [] as Seg[][], { shape: 'line-2' })
// The footer's width: the whole terminal's, also while a pane is docked beside the chat.
const footer = atom({ plugin: 'usage-line', key: 'footer' } as const, 0 as number, { shape: 'footer-1' })

// The groups in rows of at most `width`, split only between groups.
const pack = (groups: Seg[][], width: number, pad: number): Seg[][] => {
  const rows: Seg[][] = []
  let used = 0
  for (const g of groups) {
    const n = g.reduce((a, s) => a + s.text.length, 0)
    const last = rows.at(-1)
    if (last && used + pad * 2 + 1 + n <= width) {
      last.push(sep(pad), ...g)
      used += pad * 2 + 1 + n
    } else {
      rows.push([...g])
      used = n
    }
  }
  return rows
}

// One row if it can hold everything, closer bars allowed; else two (in a split
// pane); fewer pieces only when two are not enough either.
const fit = (groups: Seg[][], width: number): Seg[][] => {
  let rows: Seg[][] = []
  for (const [max, pad, gone] of [
    [1, 4, 0], [1, 2, 0], [1, 1, 0], [2, 2, 0], [2, 1, 0],
    [2, 1, 1], [2, 1, 2], [2, 1, 3], [2, 1, 4], [2, 1, 5], [2, 1, 6], [2, 1, 7],
  ] as const) {
    rows = pack(groups.map(g => g.filter(s => !s.drop || s.drop > gone)).filter(g => g.length), width, pad)
    if (rows.length <= max) break
  }
  rows = rows.slice(0, 2)
  // Pinned to the right edge, blanks in place of its bar, so nothing on its left moves it.
  const end = rows.at(-1)
  const pinned = end?.at(-1)
  if (end && pinned?.right) {
    end.splice(-2) // the bar and itself
    const free = width - pinned.text.length - end.reduce((a, s) => a + s.text.length, 0)
    end.push({ text: N.repeat(Math.max(0, free)) }, pinned)
  }
  return rows
}

let context: SessionContextUsage | undefined
let limits: SessionRateLimit[] = []

// A chat just opened has no measured context until its first reply: use the engine's local
// estimate till then, dimmed (`summary` sends no request).
let estimated = false
let reading: string | undefined // the chat and the engine's figure `context` came from
const setContext = async ($: EngineInterface, measured: SessionContextUsage) => {
  context = measured
  estimated = false
  if (measured.percent != null) return
  const { breakdown } = (await $.session.usage({ breakdown: 'summary' })).context
  if (!breakdown || context !== measured) return // a reply measured it meanwhile
  context = { ...measured, percent: Math.min(100, breakdown.percentage) }
  estimated = true
  await refresh($, false)
}
// The main loop's current turn: set while it runs, for the sweeping arrow.
let turnStart: number | undefined
let frame = 0
let taskSegs: Seg[] | undefined // cached by the slow tick; undefined = no task list

// "claude-opus-5-5[1m]" -> "Opus 5.5"; anything else as given.
const modelName = (id: string) => {
  const m = /^claude-([a-z]+)-(\d+)-(\d+)/.exec(id)
  return m ? `${m[1]![0]!.toUpperCase()}${m[1]!.slice(1)} ${m[2]}.${m[3]}` : id
}

// The effort beside the model: what the last request of the main loop really used, or the
// saved setting for this model before the first one and whenever that setting changes.
let effort: string | undefined
let savedEffort: string | undefined
const readEffort = async ($: EngineInterface, model: string) => {
  const id = model.replace(/\[.*\]$/, '')
  const all = (await $.settings.read()) as {
    effortLevel?: string
    modelSettings?: Record<string, { effortLevel?: string } | undefined>
  }
  const level = all.modelSettings?.[id]?.effortLevel ?? all.effortLevel
  const key = `${id}:${level}`
  if (key === savedEffort) return
  savedEffort = key
  effort = level
}

// Green under 50%, yellow from 50%, red above 80%.
const heat = (n: number) => (n > 80 ? RED : n >= 50 ? YELLOW : GREEN)

// "42s", "3m", "1h 5m"
const dur = (s: number) =>
  s < 60 ? `${s}s` : s < 3600 ? `${Math.floor((s + 30) / 60)}m` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`

// The session's own figures come with a reply, so a new one has none, or the last session's.
// At start, ask what /usage asks: a second Claude Code runs it, with no model request, in
// about 2-3 s. True while that is under way.
let asking = false

// "Dec 24, 1:30am" or "1:30am", in this machine's time zone, to an ISO time.
const resetTime = (text: string, now: number): string | undefined => {
  const m = /(?:([A-Z][a-z]{2}) (\d+)(?:, | at ))?(\d+)(?::(\d+))?(am|pm)/.exec(text)
  if (!m) return undefined
  const d = new Date(now)
  if (m[1]) d.setMonth('JanFebMarAprMayJunJulAugSepOctNovDec'.indexOf(m[1]) / 3, Number(m[2]))
  d.setHours((Number(m[3]) % 12) + (m[5] === 'pm' ? 12 : 0), Number(m[4] ?? 0), 0, 0)
  if (d.getTime() < now) m[1] ? d.setFullYear(d.getFullYear() + 1) : d.setDate(d.getDate() + 1)
  return d.toISOString()
}

// ponytail: reads /usage's English text, the only form it has; if the wording changes, the
// figures wait for the first reply as before.
const parseUsage = (text: string, now: number): SessionRateLimit[] =>
  ([['five_hour', /^Current session: ([\d.]+)% used(.*)$/m], ['seven_day', /^Current week \(all models\): ([\d.]+)% used(.*)$/m]] as const)
    .flatMap(([kind, re]) => {
      const m = re.exec(text)
      if (!m) return []
      const resetsAt = resetTime(/resets (.*)/.exec(m[2]!)?.[1] ?? '', now)
      return [{ kind, percentUsed: Number(m[1]), ...(resetsAt && { resetsAt }) }]
    })

// Claude Code by its full path, from PATH's absolute folders only: Windows looks for a bare
// "claude" in the current folder first, where a project could have planted one.
const findClaude = async ($: EngineInterface): Promise<string | undefined> => {
  const windows = (await $.env.get('OS')) === 'Windows_NT'
  for (const dir of ((await $.env.get('PATH')) ?? '').split(windows ? ';' : ':')) {
    if (!(windows ? /^[A-Za-z]:[\\/]/ : /^\//).test(dir)) continue
    const file = `${dir.replace(/[\\/]+$/, '')}/claude${windows ? '.exe' : ''}`
    if (await $.fs.exists(file).catch(() => false)) return file
  }
  return undefined
}

const askUsage = async ($: EngineInterface) => {
  const claude = await findClaude($)
  const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME'))
  if (!claude || !home) return // wait for the first reply
  asking = true
  try {
    await refresh($, false)
    const { exitCode, stdout } = await $.process.run(
      [claude, '-p', '/usage', '--safe-mode', '--no-session-persistence'],
      { cwd: home, timeoutMs: 30000 },
    )
    const got = exitCode === 0 ? parseUsage(stdout, await $.clock.now()) : []
    if (asking && got.length) limits = got // not asking: a reply brought newer ones meanwhile
  } finally {
    asking = false
    await refresh($, false)
  }
}

// "5h 12%  ↻ 3h 4m". A figure that is unknown, or from a window that already reset, is a
// dimmed "-", or "…" while it is being fetched: no part of the row ever goes missing.
const win = (label: string, kind: string, now: number): Seg[] => {
  const week = kind === 'seven_day'
  const w = asking ? undefined : limits.find(l => l.kind === kind)
  const left = w?.resetsAt ? Math.floor((Date.parse(w.resetsAt) - now) / 1000) : undefined
  const used = w && !(left !== undefined && left <= 0) ? Math.trunc(w.percentUsed) : undefined
  const none = asking ? '…' : '-'
  const reset = left === undefined || left <= 0
    ? undefined
    : left >= 86400
      ? `${Math.floor(left / 86400)}d ${Math.floor((left % 86400) / 3600)}h`
      : `${Math.floor(left / 3600)}h ${Math.floor((left % 3600) / 60)}m`
  return [
    {
      text: `${label} ${used === undefined ? none : `${used}%`}`,
      color: used === undefined ? DIM : heat(used),
      ...(week && { drop: 7 }),
    },
    { text: `${N}${N}↻ ${reset ?? none}`, color: reset ? CYAN : DIM, drop: week ? 5 : 6 },
  ]
}

// Seconds in "2m", "1h 5m", "30s".
const secs = (s: string) =>
  [...s.matchAll(/(\d+)([smh])/g)].reduce((a, [, v, u]) => a + Number(v) * (u === 'h' ? 3600 : u === 'm' ? 60 : 1), 0)

// The task list's progress bar, from ~/.claude/tasks/<list>/*.json; estimates are read
// from "(~2m)" in task subjects.
const tasks = async ($: EngineInterface): Promise<Seg[] | undefined> => {
  const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME')) ?? ''
  const list = (await $.env.get('CLAUDE_CODE_TASK_LIST_ID')) ?? (await $.session.id())
  const dir = `${home}/.claude/tasks/${list}`
  const files = (await $.fs.list(dir).catch(() => [])).filter(f => f.kind === 'file' && f.name.endsWith('.json'))
  let done = 0, total = 0, est = 0
  for (const f of files) {
    try {
      const t = JSON.parse(await $.fs.read(`${dir}/${f.name}`)) as { status?: string; subject?: string }
      if (!t || typeof t !== 'object' || t.status === 'deleted') continue
      total++
      if (t.status === 'completed') done++
      else est += secs(/[(]~([^)]*)[)]/.exec(t.subject ?? '')?.[1] ?? '')
    } catch { /* a file mid-write: skip it this tick */ }
  }
  if (!total) return undefined
  const f = Math.floor((done * 10) / total)
  const segs: Seg[] = [
    { text: `[${f ? '-'.repeat(f - 1) + '>' : ''}${N.repeat(10 - f)}]`, color: GREEN, drop: 4 },
    { text: ` ${Math.floor((done * 100) / total)}%`, drop: 4 },
  ]
  // Last, so its changing width shifts nothing else.
  if (done < total) segs.push({ text: est ? ` ~${dur(est)}` : ' ~-', color: est ? CYAN : DIM, drop: 2 })
  return segs
}

// Without a task list: "[--->------]" moving while a turn runs, dim and empty when idle.
const progress = (): Seg[] => {
  if (taskSegs) return taskSegs
  if (turnStart === undefined) return [{ text: `[${N.repeat(10)}]`, color: DIM, drop: 4 }, { text: ' no tasks', color: DIM, drop: 1 }]
  const p = frame % 10
  return [{ text: `[${'-'.repeat(p)}>${'-'.repeat(9 - p)}]`, color: GREEN, drop: 4 }]
}

// "2 active agents": subagents and teammates still at work; dim "0 active agents" when none are.
let agents = 0
const agentsSeg = (): Seg[] => [
  { text: `${agents} active agent${agents === 1 ? '' : 's'}`, color: agents ? CYAN : DIM, drop: agents ? 3 : 1, right: true },
]

const refresh = async ($: EngineInterface, readTasks = true) => {
  const now = await $.clock.now()
  const model = await $.session.model().catch(() => '')
  if (readTasks) {
    // Another chat was opened, or this one compacted, which mods aren't told of: read anew.
    const usage = await $.session.usage().catch(() => undefined)
    const key = `${await $.session.id()}:${usage?.context.percent}`
    if (usage && key !== reading) {
      reading = key
      void setContext($, usage.context).catch(() => undefined)
    }
    await readEffort($, model).catch(() => undefined)
    taskSegs = await tasks($)
    agents = (await $.agent.list().catch(() => [])).filter(a => a.status === 'running' || a.status === 'pending').length
  }
  // A window that reset has new figures: ask for them. Dropped first, so a failed ask isn't
  // repeated; the next reply brings them then.
  const current = limits.filter(l => !l.resetsAt || Date.parse(l.resetsAt) > now)
  if (!asking && current.length < limits.length) {
    limits = current
    void askUsage($).catch(() => undefined)
  }
  const groups: Seg[][] = [
    [model ? { text: modelName(model) + (effort ? ` (${effort})` : '') } : { text: 'Model -', color: DIM }],
    context?.percent != null
      ? [{ text: `Ctx ${Math.trunc(context.percent)}%`, color: estimated ? DIM : heat(context.percent) }]
      : [{ text: 'Ctx -', color: DIM }],
    win('5h', 'five_hour', now),
    win('7d', 'seven_day', now),
    progress(),
    agentsSeg(),
  ]
  // Redraw only when something changed.
  if (JSON.stringify(groups) !== JSON.stringify(await read($, line))) await update($, line, () => groups)
}

// How wide the engine draws each permission mode's label. One not listed keeps its hints.
const LABEL: Record<string, number> = {
  default: '⏸ manual mode on'.length,
  plan: '⏸ plan mode on'.length,
  acceptEdits: '⏵⏵ accept edits on'.length,
  auto: '⏵⏵ auto mode on'.length,
  dontAsk: '⏵⏵ don\'t ask on'.length,
  bypassPermissions: '⏵⏵ bypass permissions on'.length,
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    $.ui.status(undefined) // drop the pinned line an earlier version of this mod left
    const u = await $.session.usage().catch(() => undefined)
    if (u) limits = u.rateLimits
    if (e.isInteractive) void askUsage($).catch(() => undefined)
    await refresh($)
    // Countdowns and the task bar move between measurements.
    $.clock.every(TICK, () => void refresh($).catch(() => undefined))
    $.clock.every(FRAME, () => {
      if (turnStart === undefined) return
      frame++
      void refresh($, false).catch(() => undefined)
    })
    return result
  })

  // The main loop's turns (a subagent's carry agentId): run the arrow while one is going.
  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) { turnStart = await $.clock.now(); frame = 0; void refresh($, false) }
    return next(e)
  })
  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined) { turnStart = undefined; void refresh($, false) }
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    if (e.agentId === undefined) {
      effort = e.effort === undefined ? undefined : String(e.effort)
      void refresh($, false).catch(() => undefined)
    }
    return yield* next(e) // the reply streams through untouched
  })

  on('session.measure', async ($, e, next) => {
    void setContext($, e.context).catch(() => undefined)
    // Unchanged ones may be older than what askUsage got.
    if (e.changed.includes('rateLimits')) {
      limits = e.rateLimits
      asking = false
    }
    await refresh($)
    return next(e)
  })

  // Learns the footer's width; draws nothing of its own.
  on('ui.render', { component: 'StatusLine' }, async ($, e, next) => {
    const columns = e.props.columns
    if (columns !== (await read($, footer))) {
      $.clock.after(0, () => void update($, footer, () => columns).catch(() => undefined))
    }
    return next(e)
  })

  // The permission mode ("⏵⏵ auto mode on") without its hints, and the usage on a row below.
  // The engine draws the mode and " ·" itself, left of whatever stands in for the hints, so
  // the usage moves back left under it. Dialogs hide both.
  on('ui.render', { component: 'PromptHint' }, async ($, e, next) => {
    const { Box, Text } = $.ui.resolve(e)
    const groups = await read($, line)
    if (!groups.length) return next(e)
    const mode = LABEL[(await $.state.get({ plugin: 'engine', key: 'mode' })).value ?? '']
    // The viewport is only the chat's side while a pane is docked. 4: the footer's margins.
    const width = (await read($, footer)) || (e.viewport?.columns ?? 200) - 4
    const usage = (
      <Box flexDirection="column">
        {fit(groups, width).map((row, r) => (
          <Text key={`row${r}`} wrap="truncate-end">
            {row.map((s, i) => (
              <Text key={String(i)} color={(s.color ?? PLAIN) as `#${string}`}>{s.text}</Text>
            ))}
          </Text>
        ))}
      </Box>
    )
    // Shell mode ("!") draws no label to line up with.
    if (!mode || e.props.isShellMode) return <Box flexDirection="column">{await next(e)}{usage}</Box>
    return (
      <Box flexDirection="column">
        <Box marginLeft={-2}><Text>{N + N}</Text></Box>
        <Box marginLeft={-(mode + 3)} width={width}>{usage}</Box>
      </Box>
    )
  })
}
