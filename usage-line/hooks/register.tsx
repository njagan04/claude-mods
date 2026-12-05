import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, SessionContextUsage, SessionRateLimit } from 'claude-code'

import type { Seg } from '../types'

// The status line, drawn by a mod: model │ Ctx % │ 5h % ↻ reset │ 7d % ↻ reset │ [tasks] %.
// It sits on its own row right below the hint line ("auto mode on ..."). Figures come from the engine's own measurements: nothing to install.

// Non-breaking spaces: the renderer collapses runs of normal spaces.
const N = ' '
const SEP: Seg = { text: `${N.repeat(4)}│${N.repeat(4)}` }
// The Dimidium terminal scheme's ANSI colours, as the original bash status line showed them.
const PLAIN = '#999999', GREEN = '#60B442', YELLOW = '#DB9C11', RED = '#CF494C', CYAN = '#1DB6BB', DIM = '#4C4C4C'
const TICK = 2000

const line = atom({ plugin: 'usage-line', key: 'line' } as const, [] as Seg[], { shape: 'line-1' })

let context: SessionContextUsage | undefined
let limits: SessionRateLimit[] = []

// "claude-opus-5-5[1m]" -> "Opus 5.5"; anything else as given.
const modelName = (id: string) => {
  const m = /^claude-([a-z]+)-(\d+)-(\d+)/.exec(id)
  return m ? `${m[1]![0]!.toUpperCase()}${m[1]!.slice(1)} ${m[2]}.${m[3]}` : id
}

// Green under 50%, yellow from 50%, red above 80%.
const heat = (n: number) => (n > 80 ? RED : n >= 50 ? YELLOW : GREEN)

// "42s", "3m", "1h 5m"
const dur = (s: number) =>
  s < 60 ? `${s}s` : s < 3600 ? `${Math.floor((s + 30) / 60)}m` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`

// "5h 12%  ↻ 3h 4m"; nothing when unknown, or when the window already reset (a stale
// reading from before this session).
const win = (label: string, kind: string, now: number): Seg[] => {
  const w = limits.find(l => l.kind === kind)
  if (!w) return []
  const n = Math.trunc(w.percentUsed)
  const segs: Seg[] = [{ text: `${label} ${n}%`, color: heat(n) }]
  if (w.resetsAt) {
    const left = Math.floor((Date.parse(w.resetsAt) - now) / 1000)
    if (!(left > 0)) return []
    const t = left >= 86400
      ? `${Math.floor(left / 86400)}d ${Math.floor((left % 86400) / 3600)}h`
      : `${Math.floor(left / 3600)}h ${Math.floor((left % 3600) / 60)}m`
    segs.push({ text: `${N}${N}↻ ${t}`, color: CYAN })
  }
  return segs
}

// Seconds in "2m", "1h 5m", "30s".
const secs = (s: string) =>
  [...s.matchAll(/(\d+)([smh])/g)].reduce((a, [, v, u]) => a + Number(v) * (u === 'h' ? 3600 : u === 'm' ? 60 : 1), 0)

// The task list's progress bar, from ~/.claude/tasks/<list>/*.json; estimates are read
// from "(~2m)" in task subjects.
const tasks = async ($: EngineInterface): Promise<Seg[]> => {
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
  if (!total) return [{ text: '[..........] no tasks', color: DIM }]
  const f = Math.floor((done * 10) / total)
  const segs: Seg[] = [
    { text: `[${'|'.repeat(f)}${'.'.repeat(10 - f)}]`, color: GREEN },
    { text: ` ${Math.floor((done * 100) / total)}%` },
  ]
  // Last, so its changing width shifts nothing else.
  if (est > 0) segs.push({ text: ` ~${dur(est)}`, color: CYAN })
  return segs
}

const refresh = async ($: EngineInterface) => {
  const now = await $.clock.now()
  const groups: Seg[][] = [
    [{ text: modelName(await $.session.model().catch(() => '')) }],
    context?.percent != null ? [{ text: `Ctx ${Math.trunc(context.percent)}%`, color: heat(context.percent) }] : [],
    win('5h', 'five_hour', now),
    win('7d', 'seven_day', now),
    await tasks($),
  ].filter(g => g.length && g.some(s => s.text))
  const next = groups.flatMap((g, i) => (i ? [SEP, ...g] : g))
  // Redraw only when something changed.
  if (JSON.stringify(next) !== JSON.stringify(await read($, line))) await update($, line, () => next)
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    $.ui.status(undefined) // drop the pinned line an earlier version of this mod left
    const u = await $.session.usage().catch(() => undefined)
    if (u) { context = u.context; limits = u.rateLimits }
    await refresh($)
    // Countdowns and the task bar move between measurements.
    $.clock.every(TICK, () => void refresh($).catch(() => undefined))
    return result
  })

  on('session.measure', async ($, e, next) => {
    context = e.context
    limits = e.rateLimits
    await refresh($)
    return next(e)
  })

  // The usage row above the engine's own hint line, which stays as it is.
  on('ui.render', { component: 'PromptHint' }, async ($, e, next) => {
    const { Box, Text } = $.ui.resolve(e)
    const segs = await read($, line)
    const hint = await next(e)
    if (!segs.length) return hint
    return (
      <Box flexDirection="column">
        {hint}
        {/* One blank row between the hint and the usage: a terminal's smallest gap. */}
        <Box flexDirection="row" marginTop={1}>
          {segs.map((s, i) => (
            <Text key={String(i)} color={(s.color ?? PLAIN) as `#${string}`}>{s.text}</Text>
          ))}
        </Box>
      </Box>
    )
  })
}
