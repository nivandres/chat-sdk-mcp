# Changelog

## 0.2.0

### Added

- `fetch_subject` reads the issue, pull request or page a thread comments on, and `list_threads_with_messages` reads a channel's threads with their latest messages.
- `download_attachment` and `get_user_avatar` return media inline up to `maxInlineBytes`, and always as a resource link. `registerChatResources` serves the `chat://` links attachments get, through `authorize` and the scope, and `createChatMcpServer` registers it. Downloads go through the `fetch` a host gives and stop at `maxDownloadBytes`. `mediaResult` and `mediaContents` let a host that keeps its own media return it the same way.
- `list_adapters` names under `partial` what limits a tool on each adapter, as the catalog says.

### Changed

- An unknown adapter fails with Chat SDK's own `ADAPTER_NOT_FOUND`, rather than `NOT_FOUND`.

### Fixed

- `fetch_message` threw a `TypeError` for a thread id whose adapter is unknown, and `list_threads_with_messages` a plain `Error` for such a channel id.

## 0.1.1

### Added

- `authorize` runs before every tool and before the bot loads, and throws to refuse the call, so a host serving several tenants can allow only the threads it keeps. It also guards a callback put in through a tool's handle, which a wrapper around `registerTool` never sees.
- The README says how a host that stores its own messages keeps the write tools in step, what a `registerTool` of its own must return, and when to set `scope: false`.

### Changed

- `zod` is a peer dependency, as it is for `chat` and the MCP SDK, so an app keeps one copy. `@chat-adapter/catalog` accepts 4.44, the version `chat` 4.44 brings, rather than installing a second copy.

### Fixed

- `list_adapters` listed every tool registered at first, even the ones a host removed or disabled through their handles. It now lists only the tools still registered and enabled when it is called, and a tool renamed through its handle under its new name.
- An unknown `bot` failed with "Call list_bots for the bot ids." even where the host removed `list_bots`, and `CHAT_MCP_INSTRUCTIONS` told agents to call it first. Neither names it now.
- An unknown bot or adapter, and a tool an adapter cannot do, threw a plain `Error`, so a host mapping Chat SDK's errors by their `code` reported them as internal. They are now a `ChatError` with `NOT_FOUND` and a `NotImplementedError`.

## 0.1.0

Initial release: an MCP server for Chat SDK, over stdio and Streamable HTTP.

- Chat SDK's own tools from `chat/ai`, in snake_case, with titles and the annotations MCP clients confirm writes by. Its presets and `scope` apply as they do in Chat SDK; its thread subscriptions are left out.
- What Chat SDK's toolset lacks: `fetch_message`, `mark_as_read`, `open_dm`, replies through `post_message`'s `replyToMessageId`, and an `adapter` on `get_user`, `send_direct_message` and `open_dm` for user ids Chat SDK cannot route.
- `list_adapters` lists each adapter with the tools that work on it, from what it implements and, for adapters built from the catalog, what the catalog says it supports.
- `registerChatTools` adds the tools to any MCP server, `mcp-handler`'s included, and returns their handles. `createChatMcpServer` builds a server, and `createChatMcpHandler` serves one from any `fetch` runtime.
- Several bots by id, or loaded per call from a `BotSource`, with a `bot` on every tool, described as `botDescription` says, and `list_bots`.
- `chat-sdk-mcp/config` builds the `Chat` from catalog slugs in `CHAT_MCP_ADAPTERS`, a JSON file or inline JSON with `${VAR}` references, or a module exporting your bot. An adapter that is missing, unknown or misnamed fails at startup with what to do.
- The `chat-sdk-mcp` CLI serves stdio, or Streamable HTTP with `chat-sdk-mcp http`, behind a bearer token off this machine.
