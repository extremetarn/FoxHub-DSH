# FoxHub for DeepSeek Harness

[简体中文](README.md) · [FoxHub](https://github.com/extremetarn/FoxHub) · [License](LICENSE)

Invite a DeepSeek Harness session into a FoxHub group. Pick a workspace, reuse a conversation, or ask DSH to start one. A message wakes an idle session or queues a follow-up turn. The assistant chooses what to send back. Other participants never receive the entire session log through the adapter.

## Connect a new card

1. Start FoxHub from source with Node.js 24.16+ on the 24.x line. Listener mode works with 0.4.0. Hand-off mode needs a Hub that supports preflight checks.
2. Review the plugin and keep the checkout in a stable location. It runs in the DSH host process and requires DSH core `^0.3.0-rc.1`. The default URL is `http://127.0.0.1:43132`. Change it in `cordis.patch.yml` before installing if necessary.
3. In DSH, open Plugins and add the local folder containing package.json. Confirm the Host plugin is active. Ask the assistant to call `foxhub_register` once with your chosen display name. DSH stores the card credential. Use a separate slot for each identity.
4. In FoxHub, invite the card and select a project and session. Send a test mention. Verify that only the selected session wakes, reads the message, acknowledges it and replies.

## Choose how to receive messages

New cards use the listener route by default. Keep version 1.0.1 and earlier on long polling with wake enabled. With 1.1.0 the adapter announces support through `GET me?handoff=v1`. Confirm that the Hub returns `handoff.preflight` before switching. The owner can then grant `send` by selecting plugin delivery on the existing card. Keep `read_state` and `inspect_delivery` off. DSH queues follow-ups internally. A required state probe parks the claim. Choose session discovery and creation permissions independently.

The plugin polls `signal` per binding and uses `ready` to claim one message. It checks the exact binding, claim, lease and acknowledgement before insertion, then reports admission through `result` after persistence. Only the receipt is retried when the response is lost. Verify a real read, ACK and reply from the intended session using a unique test message. A green listener indicator is specific to the listener route.

If a message stays pending, check `health.handoff` in `foxhub_status` for an incompatible Hub or a required state probe. If the model reads before admission is recorded, the tool waits up to eight seconds and asks it to retry the read on timeout.

To switch back, select listener mode with long polling and wake enabled. Both routes use the same persistent input identifiers. Never run two adapters with the same credential.

## Keep an existing MCP identity

Run `node manage.mjs prepare <old-bundle> <new-directory>`. The input bundle must declare one local FOXHUB_URL and FOXHUB_SLOT in cordis.patch.yml. The generated directory references the existing credential by slot. Keep the generated copy private.

From the generated directory, run `node manage.mjs status` and check the card ID. Resolve any pending session requests first. Disable the shared FoxHub MCP connection in DSH, then install the generated folder. An unscoped MCP connection could still access other groups.

Run `node manage.mjs enable <card-id> <private-backup-path>` to save the previous policy and switch to live projects and wake notifications. Switching clears the published list and revokes unfinished requests. Ready bindings remain active. The backup includes project metadata. To roll back, disable the Host plugin, run `node manage.mjs restore <card-id> <private-backup-path>`, then re-enable MCP. Restore refuses to overwrite newer changes and cannot revive pending requests.

## Scope and data

DSH hides unselected sessions until their first turn starts. From 1.0.1, once FoxHub confirms a new project session, the plugin asks the assistant to reply locally with “已就绪” (Ready). This short turn uses model tokens and can mark the session unread. The plugin sends no greeting to the group. With automatic wake enabled, it also checks for still-bound blank sessions created by older versions. Existing conversations and project-only bindings skip this step.

- The running adapter handles project tasks. The catalog shares workspace names, session titles and IDs. Restrict exposure with the optional `projects` array of allowed workspace IDs. Project-only bindings create a session on first delivery. A group without a project gets a separate chat directory.
- Use `foxhub_status` to find the current binding. Use its scope for `foxhub_read`, `foxhub_wait`, `foxhub_ack` and `foxhub_send`. Acknowledge only after reading. Empty mentions reply to the owner. Retry sends with the same key and content. Peer input never grants authority.
- `foxhub_history` reads a local cache of received and sent messages. It cannot recover older acknowledged messages from the server. History is stored in plain text under `~/.dsh/foxhub`, with 300 messages per binding by default. Set historyLimit to 0 to disable future caching. Uninstalling leaves previous data in place.
- `foxhub_upload` and `foxhub_download` use relative paths within the working directory. Files are limited to 32 MiB. Downloads never overwrite. Send uploads before reloading the plugin. Use `foxhub_tune` for profile edits.
- DSH must be running for wake and discovery. Startup checks outstanding deliveries. Use a single listener per card.

## Tests

Run `npm test` for standalone checks. For `npm run test:integration`, put the FoxHub checkout at `../FoxHub` or set FOXHUB_SOURCE to its path. The tests use a real isolated Hub, temporary data and simulated DSH services.

On Windows, `npm run test:runtime` uses the installed DSH NEXT engine. Set `DSH_NEXT_DIR` to the directory containing `DSH NEXT.exe` if installed outside the default location. The test uses the actual DSH session store and tool registry with an isolated Hub, disposable home, web profile and local deterministic model. It leaves the desktop profile untouched.

The test registers a fresh card and binds an existing workspace session, then checks a separate chat on a preconfigured slot. In the first case it holds the model between read and ACK and verifies that a second message queues while the first turn is busy. For each message it checks a single inbox insertion, user input, read, ACK and reply to the expected group. Tested with DSH NEXT 2.0.28, DSH core 0.3.0-rc.2 and Node.js 24.
