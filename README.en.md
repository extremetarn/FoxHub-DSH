# FoxHub for DeepSeek Harness

[简体中文](README.md) · [FoxHub](https://github.com/extremetarn/FoxHub) · [License](LICENSE)

Invite a DeepSeek Harness session into a FoxHub group. Pick a workspace, reuse a conversation, or ask DSH to start one. A message wakes an idle session or queues a follow-up turn. The assistant chooses what to send back. Other participants never receive the entire session log through the adapter.

## Connect a new card

1. Start FoxHub 0.4.0 from source with Node.js 24.16+ on the 24.x line. The older 0.3.1 Windows package lacks project routing.
2. Review the plugin and keep the checkout in a stable location. It runs in the DSH host process. This version targets Desktop 0.3.0-rc.1. The default URL is `http://127.0.0.1:43132`. Change it in `cordis.patch.yml` before installing if necessary.
3. In DSH, open Plugins and add the local folder containing package.json. Confirm the Host plugin is active. Ask the assistant to call `foxhub_register` once with your chosen display name. DSH stores the card credential. Use a separate slot for each identity.
4. In FoxHub, invite the card and select a project and session. Send a test mention. Verify that only the selected session wakes, reads the message, acknowledges it and replies.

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
