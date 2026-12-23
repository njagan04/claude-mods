// Settings hook (SessionStart, for a reopened chat): the prompt bar shows only a chat's saved
// name, so give an unnamed chat its automatic title as one. A name already set is kept.
// A command hook, not a mod hook: mods can't answer these events where the org guard runs.
import { closeSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs'

// ponytail: reads the last 3 MiB; a name set further back and never re-logged is missed.
const TAIL = 3 * 1024 * 1024

try {
  const e = JSON.parse(readFileSync(0, 'utf8'))
  if (!e.session_title) {
    const fd = openSync(e.transcript_path, 'r')
    const { size } = fstatSync(fd)
    const buf = Buffer.alloc(Math.min(size, TAIL))
    readSync(fd, buf, 0, buf.length, size - buf.length)
    closeSync(fd)
    let named = false
    let title
    for (const line of buf.toString('utf8').split('\n')) {
      if (!/^\{"type":"(custom-title|agent-name|ai-title)"/.test(line)) continue
      const row = JSON.parse(line)
      if (row.customTitle || row.agentName) named = true
      if (row.aiTitle) title = row.aiTitle
    }
    if (!named && title) {
      console.log(JSON.stringify({
        hookSpecificOutput: { hookEventName: e.hook_event_name, sessionTitle: title },
      }))
    }
  }
} catch {
  // A new chat has no transcript yet; never get in the way of a start over a name.
}
