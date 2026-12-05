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

## Adding a mod

Put it in its own folder at the repo root (next to `chat-sidebar/`); this repo lives at `C:zenith.claude`, add an entry to
`.claude-plugin/marketplace.json`, then commit and push.
