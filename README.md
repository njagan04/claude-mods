# claude-mods

Mods for [Claude Code](https://claude.com/claude-code).

## chat-sidebar

`/sidebar` opens a lazygit-style pane listing this project's past chats.

| Key | Action |
|-----|--------|
| ↑ / ↓ | move |
| Enter | open the chat |
| r | rename |
| d | delete (press d again to confirm) |
| n | new chat (press n again to confirm) |
| Esc | back out one step / close |

It also shows a notification when your 5-hour usage passes 75%.

### Install

```
/plugin marketplace add njagan04/claude-mods
/plugin install chat-sidebar@claude-mods
```

Update later with `/plugin marketplace update claude-mods`.

## usage-line

A row under the prompt, below the hint line:

```
Opus 5.5    │    Ctx 18%    │    5h 14%  ↻ 2h 3m    │    7d 57%  ↻ 4d 9h    │    [||||......] 40% ~3m
```

Context and usage turn green under 50%, yellow from 50%, red above 80%; the reset
countdowns tick every few seconds; a window that already reset is hidden. The last part
is the session's task list progress. No bash, jq or settings needed.

```
/plugin install usage-line@claude-mods
```

## Adding a mod

Put it in its own folder at the repo root (next to `chat-sidebar/`); this repo lives at `C:zenith.claude`, add an entry to
`.claude-plugin/marketplace.json`, then commit and push.
