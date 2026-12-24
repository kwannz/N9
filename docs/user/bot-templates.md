# Bot templates

Bot templates are reusable bot definitions stored on an environment. You manage them from the **Bot templates** page (`/bot-templates`), opened from the **Bots** page (`/bots`) or the command palette, and instantiate them into [Rooms](./rooms.md) as isolated member copies. You can also create a Bot directly with custom settings from the sidebar **Add bot** action or the command palette **New Bot** action.

## Templates vs. room member instances

A template is a versioned blueprint; a room member is an isolated instance copied from one specific version of that template.

- **Pinned versions.** Adding a template to a room pins that member instance to the version you selected and saves a copy of its baseline configuration inside the room.
- **No silent drift.** Editing, exporting, or deleting a template never modifies members already running in rooms.
- **Explicit upgrades.** Changes to a template reach an existing room member only when you open **Upgrade** on that member inside the room and confirm the 3-way diff.
- **Room-scoped authority.** Templates never store global admin flags or room project grants. Project access, runtime mode ceilings, and per-room MCP overrides are always granted on the member instance inside each room.
- **Custom Bots stay private.** A Bot created with custom settings is backed by an internal snapshot template. That snapshot never appears in template lists or `@` summon suggestions, and it cannot be added to a room as a legacy member.

## Create and edit templates

Open **Bots**, choose **Bot templates**, pick the connected environment if you have more than one, and choose **New template**.

Each template defines:

- **Name.** Unique among active templates on that environment.
- **Persona.** Description of the bot's role and style (exported as `SOUL.md`).
- **Default model.** Provider instance and model used by members created from this template, plus any model options carried by the template spec (for example reasoning effort levels). The template editor edits the default model; the **Add member** dialog offers a per-room model and reasoning-level choice for both template members and existing Bots joining a room, and member settings can override them per room. Choosing inherit stops overriding the room-level model (stored as an inherit override) and follows the Bot/template baseline, including its reasoning options. Updating or upgrading a Bot syncs its linked room members and active threads; stopped, archived, and legacy rooms defer thread model updates until they are resumed, restored, or bound to a project, while runtime-mode reductions and MCP revocation still apply; Bot-level changes never overwrite a custom member display name.
- **Runtime mode limit.** Default maximum permission mode for members instantiated from this template.
- **Allow MCP tools.** Default MCP setting (`Allowed` or `Blocked`) inherited by new members unless overridden in a room.
- **Optional fields.** System prompt, specialty, and **seed notes** (copied into a member's room-local notes by default only when you add a member through the **Add member** dialog, not on the legacy `@` summon path, and never overwritten during template upgrades). Avatar, allowed tools, and attached skills from existing or imported templates are kept when you edit the template, but are not shown in the form.

Saving edits to an existing template creates a new numbered version (`v1`, `v2`, ...) with an optional change note. Older versions stay immutable and can be inspected at any time under **Versions**.

## Clone a template

Choose **Clone** on an active template to create a new independent template with a different name. You can clone from the latest version or from any earlier version in its history. The cloned template starts at `v1` and keeps a record of the source template and version it came from. Cloning validates and normalizes the default model against the current provider catalog, and rejects unavailable, disabled, legacy, image-only, or invalid-option selections.

## Delete and restore templates

Choosing **Delete** on a template performs a soft delete:

- The template is hidden from the default list. Enable **Show deleted** to view soft-deleted templates.
- Soft-deleted templates hide **Clone** in the UI, and the server rejects instantiating them into rooms or using them as an upgrade target.
- Existing room member instances created from that template continue running normally from their pinned baseline snapshot.
- Templates still referenced by any room member history (including removed members) cannot be hard-deleted.

Choose **Restore** on a soft-deleted template to make it active again. The **Restore** dialog always provides an optional **New name** field so you can avoid a name collision with an active template.

## Import and export directories

You can import a bot template from a local folder on the host environment or export any template version to a folder. Import and export are one-shot operations: N9 does not watch directories on disk or auto-import repository `n9-bots/` folders.

### Directory layout

A template bundle directory uses these files:

- `bot.json`: template metadata (`name`, `defaultModel`, `runtimeModeLimit`, `allowMcp`, and optional `avatar`, `systemPrompt`, `specialty`, `allowedTools`). If `defaultModel` is omitted, import resolves it from the environment's current default model and fails with a clear error when no usable text model exists. Aliases are normalized to the advertised model slug while keeping any model options. If `runtimeModeLimit` is omitted, the template is limited to **Approval required**.
- `SOUL.md`: template persona text.
- `MEMORY.md` (optional): bullet lines imported as `seedNotes` (one fact per line).
- `skills/<name>/SKILL.md` (optional): attached skills, where `<name>` uses safe path characters (`A-Z`, `a-z`, `0-9`, `.`, `_`, `-`).

### Safety checks and limits

Directory import and export enforce strict containment and size limits on the host environment:

- **No symlink escape.** N9 resolves the canonical path via `realpath` and fails closed if the bundle root, any subdirectory, or any file is a symbolic link or resolves outside the bundle directory.
- **Filtered files.** Dotfiles, credential files (`.env*`, `credentials`, `credentials.json`, `secrets`, `secrets.json`, SSH keys, and `.pem`/`.key`/`.p12`/`.pfx`/`.jks`/`.kdbx` files), binary or non-UTF-8 files, and unrecognized files are skipped during import with warnings.
- **No legacy admin escalation.** If an imported `bot.json` contains a legacy `admin` field, N9 strips it and reports a warning.
- **Bundle caps.** A bundle may contain at most 64 files, at most 256 KiB per file, and at most 2 MiB total.
- **Atomic exports.** Exports validate the entire file plan and limits before writing to disk, write files atomically via temporary files in the target directory, and refuse to overwrite existing files unless you enable overwrite.

### Permissions

- Viewing templates and version history requires read access to the environment.
- Creating, editing, cloning, deleting, and restoring templates require environment management permission.
- Importing a directory additionally requires filesystem read permission; exporting a directory additionally requires filesystem write permission.
- Room bots cannot call template management actions over MCP.
