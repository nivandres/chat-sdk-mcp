import {
  createMockAdapter,
  createMockState,
  createTestMessage,
} from "@chat-adapter/tests";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { type Adapter, type Attachment, Chat } from "chat";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  type BotSource,
  type ChatMcpOptions,
  type ChatMcpToolCall,
  createChatMcpHandler,
  createChatMcpServer,
  registerChatResources,
  registerChatTools,
} from "./index";

type Options = Partial<
  Pick<
    ChatMcpOptions,
    | "preset"
    | "scope"
    | "strictScope"
    | "authorize"
    | "maxInlineBytes"
    | "maxDownloadBytes"
    | "structuredMedia"
    | "fetch"
  >
>;

function chatWith(adapter: Adapter) {
  return new Chat({
    userName: "bot",
    adapters: { slack: adapter },
    state: createMockState(),
  });
}

async function connectTo(options: ChatMcpOptions | McpServer) {
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await (
    options instanceof McpServer ? options : createChatMcpServer(options)
  ).connect(serverTransport);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(clientTransport);
  return client;
}

async function connect(
  options: Options = {},
  overrides: Partial<Adapter> = {},
) {
  const adapter = createMockAdapter("slack", overrides);
  return {
    adapter,
    client: await connectTo({ chat: chatWith(adapter), ...options }),
  };
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
) {
  const result = await client.callTool({ name, arguments: args });
  return {
    error: result.isError
      ? (result.content as { text: string }[])
          .map((block) => block.text)
          .join("\n")
      : undefined,
    data: result.structuredContent as Record<string, any>,
    content: result.content,
  };
}

/** Registers the tools through a host's own collector, as an in-app tool catalog does. */
function collect(options: ChatMcpOptions) {
  const callbacks = new Map<string, (input: object) => Promise<unknown>>();
  registerChatTools(
    {
      registerTool: (name: string, _config: never, run: never) => {
        callbacks.set(name, run);
        return {};
      },
    } as never,
    options,
  );
  return callbacks;
}

const sent = (threadId: string) => ({ id: "m1", threadId, raw: {} });

describe("createChatMcpServer", () => {
  it("exposes Chat SDK's tools and its own in snake_case, with titles and annotations", async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));

    expect(Object.keys(byName)).toEqual(
      expect.arrayContaining([
        "fetch_messages",
        "post_message",
        "fetch_message",
        "mark_as_read",
        "open_dm",
        "list_adapters",
      ]),
    );
    expect(Object.keys(byName)).not.toContain("subscribe_thread");
    expect(Object.keys(byName)).not.toContain("list_bots");
    expect(byName.fetch_messages?.annotations).toMatchObject({
      readOnlyHint: true,
    });
    expect(byName.delete_message?.annotations).toMatchObject({
      destructiveHint: true,
    });
    expect(byName.post_message?.title).toBe("Post message");
    expect(byName.post_message?.inputSchema.properties).toHaveProperty(
      "replyToMessageId",
    );
    expect(byName.get_user?.inputSchema.properties).toHaveProperty("adapter");
  });

  it("keeps to a Chat SDK preset, its own tools included", async () => {
    const { client } = await connect({ preset: "reader" });
    const names = (await client.listTools()).tools.map((tool) => tool.name);

    expect(names).toEqual(
      expect.arrayContaining([
        "fetch_messages",
        "fetch_message",
        "list_adapters",
      ]),
    );
    expect(names).not.toContain("post_message");
    expect(names).not.toContain("mark_as_read");
    expect(names).not.toContain("open_dm");
  });

  it("runs a tool through the adapter and returns its result as structured content and text", async () => {
    const postMessage = vi.fn(async (threadId: string) => sent(threadId));
    const { client } = await connect({}, { postMessage });

    const { data, content } = await call(client, "post_message", {
      threadId: "slack:C1:1",
      message: "hello",
    });

    expect(postMessage).toHaveBeenCalledWith("slack:C1:1", "hello");
    expect(data).toEqual({ messageId: "m1", threadId: "slack:C1:1" });
    expect(content).toEqual([{ type: "text", text: JSON.stringify(data) }]);
  });

  it("returns an adapter's error as a tool error", async () => {
    const { client } = await connect(
      {},
      {
        postMessage: vi.fn(async () =>
          Promise.reject(new Error("Rate limited by slack")),
        ),
      },
    );

    const { error } = await call(client, "post_message", {
      threadId: "slack:C1:1",
      message: "hi",
    });

    expect(error).toContain("Rate limited by slack");
  });

  it("replies to a message when post_message names one", async () => {
    const reply = vi.fn(async (threadId: string) => sent(threadId));
    const postMessage = vi.fn(async (threadId: string) => sent(threadId));
    const { client } = await connect({}, { reply, postMessage });

    const { data } = await call(client, "post_message", {
      threadId: "slack:C1:1",
      message: { markdown: "**yes**" },
      replyToMessageId: "m0",
    });

    expect(reply).toHaveBeenCalled();
    expect(JSON.stringify(reply.mock.calls[0])).toContain("m0");
    expect(postMessage).not.toHaveBeenCalled();
    expect(data).toEqual({ messageId: "m1", threadId: "slack:C1:1" });
  });

  it("says so when the adapter cannot reply", async () => {
    const { client } = await connect({}, { reply: undefined });

    const { error } = await call(client, "post_message", {
      threadId: "slack:C1:1",
      message: "hi",
      replyToMessageId: "m0",
    });

    expect(error).toMatch(/not supported/i);
  });

  it("looks users up and opens DMs on the adapter it is told", async () => {
    const getUser = vi.fn(async (userId: string) => ({
      userId,
      userName: "ana",
      fullName: "Ana",
      isBot: false,
    }));
    const openDM = vi.fn(async (userId: string) => `slack:D-${userId}`);
    const postMessage = vi.fn(async (threadId: string) => sent(threadId));
    const { client } = await connect({}, {
      getUser,
      openDM,
      postMessage,
    } as Partial<Adapter>);

    const user = await call(client, "get_user", {
      userId: "573@c.us",
      adapter: "slack",
    });
    const dm = await call(client, "send_direct_message", {
      userId: "573@c.us",
      adapter: "slack",
      message: "hola",
    });
    const opened = await call(client, "open_dm", {
      userId: "573@c.us",
      adapter: "slack",
    });

    expect(user.data).toEqual({
      user: expect.objectContaining({ userId: "573@c.us", fullName: "Ana" }),
    });
    expect(dm.data).toEqual({ messageId: "m1", threadId: "slack:D-573@c.us" });
    expect(opened.data).toEqual({ threadId: "slack:D-573@c.us" });
    expect(
      (await call(client, "get_user", { userId: "x", adapter: "nope" })).error,
    ).toContain('Unknown adapter "nope"');
  });

  it("keeps Chat SDK's own path when an extended tool gets no extra input", async () => {
    const getUser = vi.fn(async (userId: string) => ({
      userId,
      userName: "ana",
      fullName: "Ana",
      isBot: false,
    }));
    const { client } = await connect({}, { getUser } as Partial<Adapter>);

    const { data, error } = await call(client, "get_user", { userId: "U123" });

    expect(error).toBeUndefined();
    expect(getUser).toHaveBeenCalledWith("U123");
    expect(data).toEqual({ user: expect.objectContaining({ userId: "U123" }) });
  });

  it("wraps a result that can be null under its key", async () => {
    const { client } = await connect({}, { getUser: vi.fn(async () => null) });

    expect(
      (await call(client, "get_user", { userId: "U1", adapter: "slack" })).data,
    ).toEqual({
      user: null,
    });
  });

  it("fetches one message and marks it as read", async () => {
    const fetchMessage = vi.fn(async (threadId: string, id: string) => ({
      id,
      threadId,
      text: "hi",
      author: {
        userId: "U1",
        userName: "ana",
        fullName: "Ana",
        isBot: false,
        isMe: false,
      },
      metadata: { dateSent: new Date(0), edited: false },
      attachments: [],
    }));
    const markAsRead = vi.fn(async (..._args: unknown[]) => undefined);
    const { client } = await connect({}, {
      fetchMessage,
      markAsRead,
    } as unknown as Partial<Adapter>);

    const fetched = await call(client, "fetch_message", {
      threadId: "slack:C1:1",
      messageId: "m9",
    });
    const read = await call(client, "mark_as_read", {
      threadId: "slack:C1:1",
      messageId: "m9",
    });

    expect(fetched.data.message).toMatchObject({
      id: "m9",
      text: "hi",
      author: { userId: "U1" },
      dateSent: "1970-01-01T00:00:00.000Z",
    });
    expect(markAsRead.mock.calls[0]?.slice(0, 2)).toEqual(["slack:C1:1", "m9"]);
    expect(read.data).toEqual({
      read: true,
      threadId: "slack:C1:1",
      messageId: "m9",
    });
  });

  it("fetches what a thread is about from its first message", async () => {
    const fetchMessages = vi.fn(async () => ({
      messages: [createTestMessage("c1", "lgtm", { raw: { issue: 7 } })],
    }));
    const fetchSubject = vi.fn(async () => ({
      id: "7",
      type: "issue",
      title: "Crash on start",
      status: "open",
      raw: { secret: true },
    }));
    const { client } = await connect({}, { fetchMessages, fetchSubject });

    const { data } = await call(client, "fetch_subject", {
      threadId: "slack:C1:1",
    });

    expect(fetchMessages).toHaveBeenCalledWith("slack:C1:1", {
      limit: 1,
      direction: "forward",
    });
    expect(fetchSubject).toHaveBeenCalledWith({ issue: 7 });
    expect(data).toEqual({
      subject: {
        id: "7",
        type: "issue",
        title: "Crash on start",
        status: "open",
      },
    });
    expect(
      (await call(client, "list_adapters")).data.adapters[0].tools,
    ).toContain("fetch_subject");
  });

  it("says so when an adapter has no subjects, and lists it without fetch_subject", async () => {
    const { client } = await connect();

    const { error } = await call(client, "fetch_subject", {
      threadId: "slack:C1:1",
    });

    expect(error).toContain("slack does not support fetch_subject");
    expect(
      (await call(client, "list_adapters")).data.adapters[0].tools,
    ).not.toContain("fetch_subject");
  });

  it("lists a channel's threads with their messages, within the scope", async () => {
    const listThreads = vi.fn(async () => ({
      threads: [
        { id: "slack:C1:1", rootMessage: createTestMessage("r1", "root") },
      ],
      nextCursor: "next",
    }));
    const fetchMessages = vi.fn(async () => ({
      messages: [createTestMessage("m1", "hello")],
    }));
    const { client } = await connect(
      { scope: "slack:C1" },
      { listThreads, fetchMessages },
    );

    const { data } = await call(client, "list_threads_with_messages", {
      channelId: "slack:C1",
      maxThreads: 3,
      messagesPerThread: 2,
    });
    const outside = await call(client, "list_threads_with_messages", {
      channelId: "slack:C2",
    });

    expect(listThreads).toHaveBeenCalledWith("slack:C1", {
      cursor: undefined,
      limit: 3,
    });
    expect(fetchMessages).toHaveBeenCalledWith("slack:C1:1", { limit: 2 });
    expect(data).toMatchObject({
      threads: [
        { threadId: "slack:C1:1", messages: [{ id: "m1", text: "hello" }] },
      ],
      nextCursor: "next",
    });
    expect(outside.error).toContain("Tool call blocked");
  });

  it("keeps Chat SDK's tools and its own to the scope", async () => {
    const postMessage = vi.fn(async (threadId: string) => sent(threadId));
    const { client } = await connect(
      { scope: "slack:C1" },
      { postMessage, reply: postMessage },
    );

    const own = await call(client, "post_message", {
      threadId: "slack:C2:1",
      message: "hi",
      replyToMessageId: "m0",
    });
    const sdk = await call(client, "post_message", {
      threadId: "slack:C2:1",
      message: "hi",
    });
    const inside = await call(client, "post_message", {
      threadId: "slack:C1:9",
      message: "hi",
    });

    expect(own.error).toContain("Tool call blocked");
    expect(sdk.error).toContain("Tool call blocked");
    expect(inside.error).toBeUndefined();
    expect(postMessage).toHaveBeenCalledTimes(1);
  });

  it("lists each adapter with the tools it implements", async () => {
    const { client } = await connect(
      {},
      { listThreads: undefined, getUser: undefined },
    );

    const [slack] = (await call(client, "list_adapters")).data.adapters;

    expect(slack.name).toBe("slack");
    expect(slack.tools).toContain("post_message");
    expect(slack.tools).not.toContain("list_threads");
    expect(slack.tools).not.toContain("get_user");
  });

  it("lists only the tools still registered and enabled, by their current names", async () => {
    const server = new McpServer({ name: "test", version: "1.0.0" });
    const tools = registerChatTools(server, {
      chat: chatWith(createMockAdapter("slack")),
    });
    tools.post_message?.remove();
    tools.add_reaction?.update({ name: null });
    tools.delete_message?.disable();
    tools.fetch_message?.update({ name: "read_message" });
    const client = await connectTo(server);

    const [slack] = (await call(client, "list_adapters")).data.adapters;

    expect(slack.tools).toContain("fetch_messages");
    expect(slack.tools).toContain("read_message");
    expect(slack.tools).not.toContain("fetch_message");
    expect(slack.tools).not.toContain("post_message");
    expect(slack.tools).not.toContain("add_reaction");
    expect(slack.tools).not.toContain("delete_message");
    expect(slack.tools).toContain("edit_message");
  });

  it("runs a callback and input a host puts in through the handle", async () => {
    const server = new McpServer({ name: "test", version: "1.0.0" });
    const tools = registerChatTools(server, {
      chat: chatWith(createMockAdapter("slack")),
    });
    const callback = vi.fn(async (args: unknown) => ({
      content: [{ type: "text" as const, text: JSON.stringify(args) }],
    }));
    tools.edit_message?.update({
      paramsSchema: z.object({ text: z.string() }),
      callback,
    });
    const client = await connectTo(server);

    const edited = await call(client, "edit_message", { text: "hi" });

    expect(callback).toHaveBeenCalledOnce();
    expect(edited.content).toEqual([
      { type: "text", text: JSON.stringify({ text: "hi" }) },
    ]);
  });

  it("lists every tool to a host that collects them with its own handles", async () => {
    const callbacks = collect({ chat: chatWith(createMockAdapter("slack")) });

    const result = (await callbacks.get("list_adapters")?.({})) as {
      structuredContent: { adapters: { tools: string[] }[] };
    };

    expect(result.structuredContent.adapters[0]?.tools).toContain(
      "post_message",
    );
  });
});

describe("media", () => {
  const PNG = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const withAttachments = (...attachments: Attachment[]) => ({
    fetchMessage: vi.fn(async (threadId: string, id: string) =>
      createTestMessage(id, "see attached", { threadId, attachments }),
    ),
  });
  const image = {
    type: "image" as const,
    name: "chart.png",
    mimeType: "image/png",
    fetchData: async () => Buffer.from(PNG),
  };
  const target = { threadId: "slack:C1:1", messageId: "m1", index: 0 };
  const uri = "chat://attachments/slack%3AC1%3A1/m1/0";

  it("downloads an attachment with the adapter's credentials, inline and as a resource link", async () => {
    const { client } = await connect({}, withAttachments(image));

    const { data, content } = await call(client, "download_attachment", target);

    const attachment = {
      uri,
      name: "chart.png",
      type: "image",
      mimeType: "image/png",
      size: 8,
    };
    expect(data).toEqual({ attachment });
    expect(content).toEqual([
      { type: "text", text: JSON.stringify({ attachment }) },
      { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
      {
        type: "resource_link",
        uri,
        name: "chart.png",
        mimeType: "image/png",
        size: 8,
      },
    ]);
  });

  it("reads the linked attachment as a resource, as the tool's own call", async () => {
    const authorize = vi.fn();
    const { client } = await connect(
      { authorize, scope: "slack:C1" },
      withAttachments(image),
    );

    const { contents } = await client.readResource({ uri });

    expect(contents).toEqual([
      { uri, mimeType: "image/png", blob: "iVBORw0KGgo=" },
    ]);
    expect(authorize).toHaveBeenCalledWith({
      bot: undefined,
      tool: "download_attachment",
      input: target,
    });
    await expect(
      client.readResource({ uri: "chat://attachments/slack%3AC2%3A1/m1/0" }),
    ).rejects.toThrow("Tool call blocked");
  });

  it("links only what is over the inline limit, or not an image or text, and puts the data in structured content when asked", async () => {
    const { client } = await connect(
      { maxInlineBytes: 3, structuredMedia: true },
      withAttachments(image, {
        type: "file",
        name: "notes.md",
        mimeType: "text/markdown",
        fetchData: async () => Buffer.from("hi"),
      }),
    );

    const large = await call(client, "download_attachment", target);
    const text = await call(client, "download_attachment", {
      ...target,
      index: 1,
    });

    expect(large.content.map(({ type }) => type)).toEqual([
      "text",
      "resource_link",
    ]);
    expect(large.data.attachment.data).toBe("iVBORw0KGgo=");
    expect(text.content[1]).toEqual({
      type: "resource",
      resource: {
        uri: "chat://attachments/slack%3AC1%3A1/m1/1",
        mimeType: "text/markdown",
        text: "hi",
      },
    });
  });

  it("downloads an attachment's public url through the host's fetch, telling an image by its bytes, and says when there is none", async () => {
    const fetch = vi.fn(
      async () =>
        new Response(PNG, {
          headers: { "content-type": "application/octet-stream" },
        }),
    );
    const { client } = await connect(
      { fetch },
      withAttachments({ type: "image", url: "https://cdn.test/a" }),
    );

    const { data, content } = await call(client, "download_attachment", target);
    const missing = await call(client, "download_attachment", {
      ...target,
      index: 1,
    });

    expect(fetch).toHaveBeenCalledWith("https://cdn.test/a", {
      signal: expect.any(AbortSignal),
    });
    expect(data.attachment).toMatchObject({ mimeType: "image/png", size: 8 });
    expect(content[1]).toMatchObject({ type: "image" });
    expect(missing.error).toBe("Message m1 has no attachment 1.");
  });

  it("says why a download failed, naming only the URL's host", async () => {
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith("/offline")) throw new TypeError(`fetch failed: ${url}`);
      if (url.endsWith("/slow")) {
        throw new DOMException("The operation timed out.", "TimeoutError");
      }
      return new Response(null, { status: url.endsWith("/gone") ? 404 : 403 });
    });
    const { client } = await connect(
      { fetch },
      withAttachments(
        { type: "file", url: "https://api.telegram.test/file/botSECRET/a" },
        { type: "file", url: "https://user:SECRET@cdn.test/gone" },
        { type: "file", url: "https://cdn.test/SECRET/offline" },
        { type: "file", url: "https://cdn.test/SECRET/slow" },
        { type: "file", url: "SECRET" },
      ),
    );

    const errors = await Promise.all(
      [0, 1, 2, 3, 4].map(
        async (index) =>
          (await call(client, "download_attachment", { ...target, index }))
            .error,
      ),
    );

    expect(errors).toEqual([
      "Downloading from api.telegram.test failed with 403.",
      "Downloading from cdn.test failed with 404.",
      "Downloading from cdn.test failed with a network error.",
      "Downloading from cdn.test timed out.",
      "The media's URL is invalid.",
    ]);
  });

  it("refuses media over the download limit, before downloading it when its size is known", async () => {
    const fetchData = vi.fn(async () => Buffer.from(PNG));
    const { client } = await connect(
      { maxDownloadBytes: 3, fetch: async () => new Response(PNG) },
      withAttachments(
        image,
        { type: "image", url: "https://cdn.test/a" },
        { type: "file", name: "big.zip", size: 10, fetchData },
      ),
    );

    const at = (index: number) =>
      call(client, "download_attachment", { ...target, index });
    const downloaded = await at(0);
    const streamed = await at(1);
    const sized = await at(2);

    expect(downloaded.error).toBe("chart.png is larger than 3 bytes.");
    expect(streamed.error).toBe(
      "The file from cdn.test is larger than 3 bytes.",
    );
    expect(sized.error).toBe("big.zip is larger than 3 bytes.");
    expect(fetchData).not.toHaveBeenCalled();
  });

  it("inlines an image only when its bytes are PNG, JPEG, GIF or WebP, keeping the declared type otherwise", async () => {
    const { client } = await connect(
      {},
      withAttachments(
        ...[
          ["ffd8ffe000104a46", "application/octet-stream"],
          ["524946460000000057454250", undefined],
          ["474946383961", "image/png"],
          ["3c68746d6c3e", "image/png"],
          ["", "image/jpeg"],
          ["89504e470d0a1a", "image/png"],
          ["474946383861", "image/gif"],
          ["524946460000000057415645", "image/webp"],
        ].map(([hex, mimeType]) => ({
          type: "image" as const,
          mimeType,
          fetchData: async () => Buffer.from(String(hex), "hex"),
        })),
      ),
    );

    const results = await Promise.all(
      [0, 1, 2, 3, 4, 5, 6, 7].map((index) =>
        call(client, "download_attachment", { ...target, index }),
      ),
    );

    expect(
      results.map(({ data, content }) => [
        data.attachment.mimeType,
        (content as { type: string; mimeType?: string }[]).find(
          ({ type }) => type === "image",
        )?.mimeType,
      ]),
    ).toEqual([
      ["image/jpeg", "image/jpeg"],
      ["image/webp", "image/webp"],
      ["image/gif", "image/gif"],
      ["image/png", undefined],
      ["image/jpeg", undefined],
      ["image/png", undefined],
      ["image/gif", undefined],
      ["image/webp", undefined],
    ]);
  });

  it("inlines up to 3 MiB by default", async () => {
    const sized = (size: number) => {
      const data = new Uint8Array(size);
      data.set(PNG);
      return {
        type: "image" as const,
        fetchData: async () => Buffer.from(data),
      };
    };
    const { client } = await connect(
      {},
      withAttachments(sized(3 * 1024 * 1024), sized(3 * 1024 * 1024 + 1)),
    );

    const fits = await call(client, "download_attachment", target);
    const over = await call(client, "download_attachment", {
      ...target,
      index: 1,
    });

    expect(fits.content[1]).toMatchObject({ type: "image" });
    expect(over.content[1]).toMatchObject({ type: "resource_link" });
  });

  it("says when the message itself is not found", async () => {
    const { client } = await connect({}, { fetchMessage: async () => null });

    const { error } = await call(client, "download_attachment", target);

    expect(error).toBe("Message m1 not found.");
  });

  it("leaves the resource to registerChatResources on a server of the host's own", async () => {
    const server = new McpServer({ name: "test", version: "1.0.0" });
    registerChatTools(server, {
      chat: chatWith(createMockAdapter("slack", withAttachments(image))),
    });
    const client = await connectTo(server);

    expect(client.getServerCapabilities()?.resources).toBeUndefined();
  });

  it("serves the resource to a host that collects the tools with its own handles, downloading through its fetch", async () => {
    const fetch = vi.fn(async () => new Response(PNG));
    const server = new McpServer({ name: "test", version: "1.0.0" });
    registerChatResources(server, {
      bots: {
        acme: chatWith(
          createMockAdapter(
            "slack",
            withAttachments(image, {
              type: "image",
              url: "https://cdn.test/a",
            }),
          ),
        ),
      },
      fetch,
    });
    const client = await connectTo(server);

    const read = async (index: number) =>
      (
        await client.readResource({
          uri: `chat://attachments/acme/slack%3AC1%3A1/m1/${index}`,
        })
      ).contents[0];

    expect(await read(0)).toMatchObject({ blob: "iVBORw0KGgo=" });
    expect(await read(1)).toMatchObject({
      mimeType: "image/png",
      blob: "iVBORw0KGgo=",
    });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("downloads a user's avatar and links to its own url, or returns null without one", async () => {
    const getUser = vi.fn(async (userId: string) => ({
      userId,
      userName: "ana",
      fullName: "Ana",
      isBot: false,
      avatarUrl: userId === "U1" ? "https://cdn.test/ana.png" : undefined,
    }));
    const { client } = await connect(
      { fetch: async () => new Response(PNG) },
      { getUser },
    );

    const found = await call(client, "get_user_avatar", {
      userId: "U1",
      adapter: "slack",
    });
    const none = await call(client, "get_user_avatar", {
      userId: "U2",
      adapter: "slack",
    });

    expect(found.data.avatar).toMatchObject({
      uri: "https://cdn.test/ana.png",
      mimeType: "image/png",
    });
    expect(found.content[1]).toMatchObject({ type: "image" });
    expect(none.data).toEqual({ avatar: null });
  });
});

describe("several bots", () => {
  it("throws Chat SDK's errors, with their codes, to a host that collects the tools", async () => {
    const callbacks = collect({
      bots: {
        acme: chatWith(createMockAdapter("slack", { fetchMessage: undefined })),
      },
    });

    await expect(
      callbacks.get("list_adapters")?.({ bot: "nope" }),
    ).rejects.toMatchObject({ name: "ChatError", code: "NOT_FOUND" });
    await expect(
      callbacks.get("fetch_message")?.({
        bot: "acme",
        threadId: "nope:C1:1",
        messageId: "m1",
      }),
    ).rejects.toMatchObject({ name: "ChatError", code: "ADAPTER_NOT_FOUND" });
    await expect(
      callbacks.get("list_threads_with_messages")?.({
        bot: "acme",
        channelId: "nope:C1",
      }),
    ).rejects.toMatchObject({ name: "ChatError", code: "ADAPTER_NOT_FOUND" });
    await expect(
      callbacks.get("fetch_message")?.({
        bot: "acme",
        threadId: "slack:C1:1",
        messageId: "m1",
      }),
    ).rejects.toMatchObject({
      name: "NotImplementedError",
      code: "NOT_IMPLEMENTED",
    });
  });

  it("asks authorize before every call and before loading the bot, a callback replaced through the handle included", async () => {
    const load = vi.fn(async () => chatWith(createMockAdapter("slack")));
    const authorize = vi.fn(({ input }: ChatMcpToolCall) => {
      if (input.threadId === "slack:C1:private") {
        throw new Error("Conversation not found");
      }
    });
    const server = new McpServer({ name: "test", version: "1.0.0" });
    const tools = registerChatTools(server, {
      bots: { list: () => ["acme"], load },
      authorize,
    });
    const callback = vi.fn(async () => ({ content: [] }));
    tools.delete_message?.update({ callback });
    const client = await connectTo(server);
    const target = { bot: "acme", threadId: "slack:C1:private" };

    const posted = await call(client, "post_message", {
      ...target,
      message: "hi",
    });
    const deleted = await call(client, "delete_message", {
      ...target,
      messageId: "m1",
    });
    await call(client, "delete_message", {
      ...target,
      threadId: "slack:C1:1",
      messageId: "m1",
    });
    await call(client, "list_bots");

    expect(posted.error).toBe("Conversation not found");
    expect(deleted.error).toBe("Conversation not found");
    expect(load).not.toHaveBeenCalled();
    expect(callback).toHaveBeenCalledOnce();
    expect(authorize).toHaveBeenCalledWith({
      bot: "acme",
      tool: "post_message",
      input: { threadId: "slack:C1:private", message: "hi" },
    });
    expect(authorize).toHaveBeenLastCalledWith({
      tool: "list_bots",
      input: {},
    });
  });

  it("lists them and routes every call by its bot", async () => {
    const sales = vi.fn(async (threadId: string) => sent(threadId));
    const support = vi.fn(async (threadId: string) => sent(threadId));
    const client = await connectTo({
      bots: {
        sales: chatWith(createMockAdapter("slack", { postMessage: sales })),
        support: chatWith(createMockAdapter("slack", { postMessage: support })),
      },
    });

    const { tools } = await client.listTools();
    await call(client, "post_message", {
      bot: "support",
      threadId: "slack:C1:1",
      message: "hi",
    });

    expect((await call(client, "list_bots")).data).toEqual({
      bots: ["sales", "support"],
    });
    expect(
      tools.find((tool) => tool.name === "post_message")?.inputSchema.required,
    ).toContain("bot");
    expect(support).toHaveBeenCalledOnce();
    expect(sales).not.toHaveBeenCalled();
    expect(
      (
        await call(client, "post_message", {
          bot: "nope",
          threadId: "slack:C1:1",
          message: "hi",
        })
      ).error,
    ).toBe('Unknown bot "nope".');
  });

  it("describes the bot input as the host names its bots", async () => {
    const client = await connectTo({
      bots: { acme: chatWith(createMockAdapter("slack")) },
      botDescription: "Channel id, from list_channels",
    });

    const { tools } = await client.listTools();
    const post = tools.find((tool) => tool.name === "post_message");

    expect(post?.inputSchema.properties?.bot).toMatchObject({
      description: "Channel id, from list_channels",
    });
  });

  it("loads a bot from a source only when a call needs it", async () => {
    const bot = chatWith(createMockAdapter("slack"));
    const source: BotSource = {
      list: () => ["acme"],
      load: vi.fn(async () => bot),
    };
    const client = await connectTo({ bots: source });

    expect(source.load).not.toHaveBeenCalled();
    expect(
      (await call(client, "list_adapters", { bot: "acme" })).data.adapters[0]
        .name,
    ).toBe("slack");
    expect(source.load).toHaveBeenCalledWith("acme");
  });
});

describe("createChatMcpHandler", () => {
  it("serves the tools over Streamable HTTP from any fetch runtime", async () => {
    const handler = createChatMcpHandler({
      chat: chatWith(createMockAdapter("slack")),
    });
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
        fetch: (url, init) => handler.fetch(new Request(url, init)),
      }),
    );

    const names = (await client.listTools()).tools.map((tool) => tool.name);

    expect(names).toContain("post_message");
    await client.close();
    await handler.close();
  });
});
