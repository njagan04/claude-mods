# claude-mods

Mods for [Claude Code](https://claude.com/claude-code).

## chat-sidebar

`/sidebar` opens a lazygit-style pane listing this project's past chats.

| Key | Action |
|-----|--------|
| Alt+S | go into the sidebar from the prompt, opening it if needed, and back out |
| ↑ / ↓ | move |
| Enter | open the chat |
| r | rename |
| d | delete (press d again to confirm) |
| n | new chat (press n again to confirm) |
| q | close the sidebar |
| Esc | back out one step, then back to the prompt; again closes it |

The sidebar stays open when you switch chats. While Claude is replying, a switch waits for the
reply to end. A chat without a name gets Claude's own title as its name after the first reply,
so the prompt bar shows it; naming a chat as it is reopened needs Node.js on the PATH.

For Alt+S to work with text in the prompt, and to leave without a flicker, add these to `bindings`
in `~/.claude/keybindings.json`:

```json
{ "context": "Chat", "bindings": { "alt+s": "abovePrompt:focus" } },
{ "context": "Pane", "bindings": { "alt+s": "abovePrompt:leave" } }
```

It also shows a notification when your 5-hour usage passes 75%.

### Install

```
/plugin marketplace add njagan04/claude-mods
/plugin install chat-sidebar@claude-mods
```

Update later with `/plugin marketplace update claude-mods`.

## usage-line

A row of its own under the permission mode, whose hints (`shift+tab to cycle` and so on) it hides:

```
⏵⏵ auto mode on
Opus 5.6 (medium)    │    Ctx 18%    │    5h 14%  ↻ 2h 3m    │    7d 57%  ↻ 4d 9h    │    [--->      ] 40% ~3m            2 active agents
```

In a narrow pane the bars move closer, then the row splits in two between parts; only a very
narrow one leaves the least important parts out.

Until a chat's first reply, `Ctx` is Claude Code's own estimate, dimmed. Any figure not
known yet is a dimmed `-`, never left out.

When Claude Code opens, usage shows `…` for a few seconds while a background `claude -p "/usage"` gets
the current figures (no model request). After that it follows each reply.

Context and usage turn green under 50%, yellow from 50%, red above 80%; the reset
countdowns tick every few seconds; when a window resets, its new figures are fetched. The last part
is the session's task list progress (a moving `[--->------]` while Claude works with no
task list), then how many subagents are running, at the right edge. No bash, jq or settings needed.

```
/plugin install usage-line@claude-mods
```

## Adding a mod

Put it in its own folder at the repo root (next to `chat-sidebar/`); this repo lives at `C:zenith.claude`, add an entry to
`.claude-plugin/marketplace.json`, then commit and push.
