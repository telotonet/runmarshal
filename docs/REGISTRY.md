# Registry

Open **Overview → Registry**. The demo at `/ui?desk=1&registry=1#demo` uses an in-memory database. Its sample records disappear on restart. In the installed app the registry lives in the daemon's existing SQLite database. No external service is required for search or history.

## Set up a workspace

1. Open an empty registry and select **Create network template** to add English and Russian networks, six account placeholders, a monitoring hub and a Telegram bot. Templates contain no live credentials. To start from scratch choose **New record**.
2. Give a record a stable ID such as `media-en`. Keep this ID when the name changes. Add aliases and record links. A parent places a record in the tree. A link records a separate dependency.
3. Choose a team under **Team context** on the shared root. Children inherit that team unless overridden. Shared preferences with no team apply globally. Private cards are visible to the dashboard only. Create separate shared cards for the facts agents should see. Configured teams are discovered as private cards. A team assignment controls automatic injection. All clients with the main token can read the shared registry.
4. Create decisions, goals, notes and preferences as records. Use a change note to explain why. The previous name becomes an alias. History retains all versions and returns the newest 100. Archiving preserves history. A change to a parent does not archive its children.
5. To check a profile, select **Connect**, enter the provider ID and vault slot, then **Sync now**. A manual sync applies returned fields immediately. Compare the history before raising autonomy. The account must be accessible with the supplied credentials.

## Ask an agent

The existing MCP server exposes two additional tools. Restart an already connected MCP client to refresh its tool list. The equivalent CLI commands are `baton registry` and `baton context`. These examples use a separate project.

```sh
baton registry upsert --kind project --id studio --name Studio
baton registry upsert --kind network --id studio-en --parent studio --name English --aliases "EN studio"
baton registry upsert --kind account --id studio-yt --parent studio-en --name "Channel" --fields '{"platform":"YouTube"}'
baton context --query "EN studio"
baton registry get --id studio-yt
baton registry upsert --id studio-yt --version 1 --name "Field Notes" --reason "Confirmed on channel page" --event rename-001
baton registry history --id studio-yt
baton registry changes --id studio
```

| MCP tool | Arguments |
| --- | --- |
| `baton_context` | Optional `query` and subtree `id`. Returns bounded, untrusted data. |
| `baton_registry` | `op` is `search`, `get`, `history`, `changes`, `link`, `request_sync` or `upsert`. Use `request_sync` for a linked account after a rename. The owner controls whether a detected change can be applied. Supply `target` for a link. Changes accept optional `since` inclusive and `until` exclusive in UTC milliseconds, up to 50 revisions. |

The same operations are JSON requests to `POST /api/registry`. Send the current numeric `version` on updates. A stale edit returns HTTP 409. Re-read and resolve differences before retrying. Repeat a request using the same `event` and body to deduplicate it. Edits merge fields. Use `null` to remove a field. Arrays replace the previous list. Names and aliases support multilingual search. SQLite FTS5 adds keyword retrieval when available. The context budget counts characters, not model tokens.

The page session also provides `GET /api/registry` and the operations `policy`, `networks`, `bind` and `sync`. Agents cannot use these operations through their main token. A host process with access to the owner's files or the ability to open an owner session must be trusted. Run untrusted tools under a separate OS identity.

## Local activity

Start the real dashboard with `node scripts/live.ts`. The Active tab keeps a working subagent alongside its parent. Recent lists inactive trees. Failed includes trees with a failed member. Status is inferred from the client, never from a simulated task. The last snapshot is marked disconnected if polling fails.

Enable **Registry → Autopilot → Observe external session metadata** for project history. Expand a session and select **Project history**. The monitor samples once per minute, so short-lived steps can be missed. A digest of the local working directory separates unrelated folders with the same name. Paths that differ by symlink or checkout are tracked separately. The local database retains up to 3,000 changes across folders including session ID, source, status, folder basename, model, parent ID, timestamp and last tool name. It excludes transcripts, session titles, tool arguments and absolute paths. Use **Activity → Clear session history** to clear those records. Disable recording first to prevent repopulation.

## Credentials and profile checks

The local vault encrypts each provider and slot independently using AES-256-GCM and a random nonce. Supply a separate 32-byte binary key file owned by your user, mode 0600. Keep its backup separate from the vault. Losing it loses access to the encrypted credentials. A process with access to the key and vault files can decrypt them. For an unattended launchd service, the service must receive the same key **path** in its environment. A shell export affects processes started from that shell.

```sh
# One-time example in a private directory outside any repository. Never overwrite a key.
umask 077
export RUNMARSHAL_VAULT_KEY_FILE="$PWD/registry-master.bin"
node --input-type=module -e "import {writeFileSync} from 'node:fs'; import {randomBytes} from 'node:crypto'; writeFileSync(process.env.RUNMARSHAL_VAULT_KEY_FILE,randomBytes(32),{flag:'wx',mode:0o600})"
```

From the RunMarshal checkout, pipe a token from a trusted password manager to `node src/vault.ts put youtube media-en`. The command reads standard input only. Repeat it to rotate the value. `node src/vault.ts delete youtube media-en` removes the local slot. Revoke the token at the provider as well. The dashboard accepts the slot name `media-en` only. Never enter credentials in the registry, change notes, shell arguments, chat or a task. The database and history are plaintext. Detection of credential-shaped input is best effort.

| Provider | Immutable ID | Credential |
| --- | --- | --- |
| GitHub | Numeric repository ID | Public repo needs no slot. Private repo needs a read token. |
| YouTube | Channel ID | OAuth bearer token for channel metadata |
| Instagram | Graph user ID returned for the authenticated professional account | Instagram Login access token |
| TikTok | `open_id` | User token with basic and profile read scopes |
| Telegram | Bot ID | Bot token for `getMe` |

These are fixed-origin, read-only profile requests with redirects disabled. They compare identity before updating the display name and returned public fields. They cannot publish, rename an external channel, refresh OAuth or collect analytics. If a provider omits an optional field, the existing field is retained. A failed request preserves the last good data. **Last verified** refers to a profile check, not every field. Vault provider `login` is reserved for local storage and is never used by profile checks.

## Autopilot

| Level | Automatic behavior |
| --- | --- |
| L0 | Observe local task states. Block agent registry writes and scheduled profile checks. |
| L1 · default | Allow reported changes, discover teams and flag profile differences for review. |
| L2 | Also flag running tasks without state updates for an hour. This is a diagnostic hint. |
| L3 | Apply verified changes to linked profiles and retain prior versions. |
| L4 | On a verified name change, optionally submit the exact owner-defined task to a selected team. |

Enable L4 only for reviewed tasks. The task runs with the team's normal permissions. Set the fixed prompt and team per connection. A busy, unavailable, moved or restricted team does not run. Automatic dispatch is limited to one attempt per connection per day. Skipped work is not queued for later. Perform an initial manual sync before enabling L4.

The monitor wakes once a minute without calling a model. The profile interval defaults to 60 minutes. External session observation is opt-in. It retains recent state, project folder name, session and parent IDs, source and tool name. No transcripts are copied. Add a `folder` field containing the project directory basename to a project record to request an earlier check after an observed session completes. Rechecks have a five-minute floor. The Activity view shows the latest 100 signals from a rolling set of 500, coalesced by source ID. Sessions alone cannot prove a channel rename.

**Economy routing** limits parallel launches and failed retries. It reorders eligible agents by configurable substrings for discovery, building and review. A role's last 100 completed or failed runs lower an agent's priority after at least five samples with a majority of failures. Explicit assignments, role queues, blocked providers and quota checks stay in effect. The policy does not install models or control independent subagents launched by a third-party client. Usage totals cover retained runs and reported usage only.
