# Notifications

The factory can send a message when a run needs you, so a run doesn't wait in the Inbox until someone looks.
It sends by [ntfy](https://ntfy.sh), Telegram, or a webhook (Slack, Discord or anything that takes JSON).

## What it sends

- **waiting**: a run stopped for a person (a gate, a hard rule, a loop cap, failed checks or confirmed findings).
  The usage limit pausing `factory work` or `factory serve` counts as waiting too: one message per pause.
- **failed**: a run stopped for a person because something went wrong: an error in a stage, or an agent that failed or kept writing a broken output file.
- **merged**: a run's PR was merged, by the factory or on GitHub.

Each target hears about waiting and failed unless its `events` say otherwise.

A message says:

- the project, the issue number and title;
- what the run waits on: the gate and its reason, a loop cap, the failed checks or confirmed findings;
- what the run has cost so far;
- a link to the run in the web app, when `notify.base_url` is set.

Messages never hold `@mentions` that would notify someone, or local paths.

## When it sends

- For runs driven by `factory run`, `factory work` and `factory serve`, as the run moves.
  `factory run` doesn't send the usage-limit message: it says so where you started it.
- Once per stop: a run that waits, is resumed and waits again sends two messages.
- A message is sent from the factory's own process, with a 5-second timeout.
  A failed send never fails or holds up the run.
  `factory run` and `factory work` print a line saying which target failed and why; it isn't kept with the run.
- Moves made outside a drive aren't sent: a human cancelling a run, or `factory sync` finishing one merged on GitHub.

## Setting it up

Targets go in `.factory/config.yaml` on the default branch, like every other setting.
Secrets never go there: the file is in the repository.
They come from the environment of `factory serve`, `factory work` or `factory run`:

| Variable | For |
|---|---|
| `FACTORY_NTFY_TOKEN` | an ntfy access token, if the topic needs one |
| `FACTORY_TELEGRAM_BOT_TOKEN` | the Telegram bot's token |
| `FACTORY_WEBHOOK_URL` | a webhook target with no `url`, for webhook URLs that are secrets (Slack, Discord) |

Agents and checks never get these variables.

```yaml
notify:
  base_url: "http://my-laptop:4180"
  targets:
    - type: ntfy
      url: "https://ntfy.sh/<a topic only you know>"
    - type: telegram
      chat_id: 123456789
      topic_id: 42 # optional, a forum group's topic
      events: [waiting, failed, merged]
    - type: webhook # uses FACTORY_WEBHOOK_URL
```

- `base_url`: where `factory serve` is reached from the device that gets the message.
  Links point to the run there.
  The web app asks for its session token if that browser has none: open the link `factory serve` prints there once.
- `url`: `http` or `https` only.
- `events`: any of `waiting`, `failed`, `merged`.

Then check every target:

```sh
factory notify test
```

It sends a test message to every target, whatever its `events`, and says which failed and why.

### ntfy

- Pick a topic name nobody would guess on ntfy.sh, or use your own ntfy server.
- Subscribe to it in the ntfy app.
- With access control on the topic, set `FACTORY_NTFY_TOKEN`.
- Tapping a message opens the run, when `base_url` is set.

### Telegram

- Create a bot with [@BotFather](https://t.me/BotFather) and set its token as `FACTORY_TELEGRAM_BOT_TOKEN`.
- Send the bot a message, or add it to a group, and find the chat's id (a group's starts with `-100`).
- For a topic in a forum group, set `topic_id` too.

### Webhook

- The factory posts JSON: `text` (what Slack reads), `content` (what Discord reads), and `event`, `title`, `body` and `link` for anything else.
- Slack won't read links or `@channel` in an issue title, and Discord pings nobody (`allowed_mentions`).
- Slack and Discord webhook URLs are secrets: leave `url` out and set `FACTORY_WEBHOOK_URL`.
- Only one target can use `FACTORY_WEBHOOK_URL`; a second webhook needs its `url` in the config.

[All docs](README.md)
