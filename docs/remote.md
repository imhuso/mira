# Remote access

Use Mira on your Mac from another device over Tailscale or a local network. Remote access is off by default.

## Enable

Turn it on in **Settings → Remote Access & Devices**, or:

```bash
mira remote enable
mira remote status
mira remote set --bind <ip|auto> --port <port> --scopes <operate|browser-control|full>
mira remote disable
```

The default port is 43192. `auto` uses your Mac's Tailscale address. You can bind only to a Tailscale, private or loopback IP address; `0.0.0.0`, `::` and public addresses are rejected.

## Pair a device

Run `mira device pair begin`, or open the pairing dialog in the same settings page. Scan the QR code with the other device. The code works once and expires after 10 minutes. The device then keeps its own token in its keychain.

```bash
mira device list
mira device rename <deviceId> <name>
mira device revoke <deviceId>   # disconnects it immediately
```

## Command scopes

The scope limits what paired devices can do.

| Scope | Allows |
| --- | --- |
| `operate` (default) | Sessions, approvals and questions, the attention inbox, subagents, a read-only browser view, running and toggling automations, restarting and upgrading the background service, and a few appearance and default preferences |
| `browser-control` | Everything in `operate`, plus controlling the browser, for example to finish a sign-in |
| `full` | Everything except the commands listed below. It can only be turned on at the Mac |

Some things work only on the Mac, whatever the scope: reading or changing stored secrets (the `mira secret` commands); changing privacy settings, previewing the filter or viewing the word lists (devices see only privacy status and statistics); bringing the real browser window to the front; managing browser profiles; changing egress rules; installing the browser engine; and setting up or using external browser connections.

`operate` and `browser-control` do not include secrets, plugin management, model service credentials, other settings, a shell, or remote access settings. `mira commands` shows what the current caller is allowed to run.

For where browser pages run and how sign-ins are kept, see [Browser](browser.md).

## Security notes

- The connection is plain HTTP and WebSocket. It relies on Tailscale or your local network for protection. Do not use it on a network you do not trust.
- A paired device can drive your agents. Revoke devices you no longer use or have lost.
- The web app at `/app/` loads without a token. Any data requires one.

## Control from a chat app

Messaging channels and the secretary are optional [plugins](plugins.md).

```bash
mira remote-control status
mira remote-control bind <channelId>
mira remote-control test <channelId>
mira remote-control unbind <channelId>
mira remote-control set --approval-remote off
```

- Each platform binds one private chat of yours. Other chats are ignored.
- Remote approval is on by default, one action at a time, for low-risk actions only. Approve high-risk actions, such as `git push`, deleting, publishing or reading secrets, in the desktop or iOS app.
- In the chat, `/help` lists commands, `/status` shows the state, and `/session <id>` switches to a session.
- A channel that supports group topics can split messages with `mira remote-control topics sync <channelId>`. The bot needs permission to manage topics.

## iPhone

The iOS app is not distributed; [build it yourself](../apps/ios/README.md) and scan the pairing code. Mira currently sends no push notifications.
