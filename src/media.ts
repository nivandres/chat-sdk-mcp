import { type Attachment, ChatError } from "chat";

/** A downloaded image or file, as `mediaResult` returns it. */
export interface Media {
  data: Uint8Array;
  mimeType: string;
  name?: string;
  type: Attachment["type"];
}

/** How `mediaResult` returns media. */
export interface MediaSettings {
  /** The largest image or text file, in bytes, returned inline. 3 MiB by default. */
  maxInlineBytes?: number;
  /** Also puts the base64 `data` in `structuredContent`. */
  structuredMedia?: boolean;
}

export interface DownloadSettings {
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  maxDownloadBytes: number;
}

const MAX_INLINE_BYTES = 3 * 1024 * 1024;

const DOWNLOAD_TIMEOUT = 30_000;

const TEXT_TYPES = [
  "text/",
  "application/json",
  "application/xml",
  "application/javascript",
  "application/typescript",
  "application/yaml",
  "application/x-yaml",
  "application/toml",
];

const SIGNATURES: [RegExp, string][] = [
  [/^89504e470d0a1a0a/, "image/png"],
  [/^ffd8ff/, "image/jpeg"],
  [/^474946383[79]61/, "image/gif"],
  [/^52494646.{8}57454250/, "image/webp"],
];

const isText = (mimeType: string) =>
  TEXT_TYPES.some((prefix) => mimeType.startsWith(prefix));

export const tooLarge = (name: string, maxBytes: number) =>
  new ChatError(`${name} is larger than ${maxBytes} bytes.`, "DOWNLOAD_FAILED");

function imageTypeOf(data: Uint8Array) {
  const head = Buffer.from(data.subarray(0, 12)).toString("hex");
  return SIGNATURES.find(([signature]) => signature.test(head))?.[1];
}

export function mimeTypeOf(
  data: Uint8Array,
  ...declared: (string | undefined)[]
) {
  return (
    imageTypeOf(data) ?? declared.find(Boolean) ?? "application/octet-stream"
  );
}

export async function download(
  url: string,
  { fetch = globalThis.fetch, maxDownloadBytes }: DownloadSettings,
) {
  if (!URL.canParse(url)) {
    throw new ChatError("The media's URL is invalid.", "DOWNLOAD_FAILED");
  }
  const { host } = new URL(url);
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new ChatError(
        `Downloading from ${host} failed with ${response.status}.`,
        response.status === 404 ? "NOT_FOUND" : "DOWNLOAD_FAILED",
      );
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body ?? []) {
      size += chunk.byteLength;
      if (size > maxDownloadBytes) {
        throw tooLarge(`The file from ${host}`, maxDownloadBytes);
      }
      chunks.push(chunk);
    }
    return {
      data: Buffer.concat(chunks),
      mimeType: response.headers.get("content-type")?.split(";")[0],
    };
  } catch (error) {
    if (error instanceof ChatError) throw error;
    throw new ChatError(
      (error as Error).name === "TimeoutError"
        ? `Downloading from ${host} timed out.`
        : `Downloading from ${host} failed with a network error.`,
      "DOWNLOAD_FAILED",
    );
  }
}

/**
 * The `contents` entry of a `resources/read` result for media: text for a text
 * file, base64 `blob` for anything else.
 */
export function mediaContents(uri: string, { data, mimeType }: Media) {
  return isText(mimeType)
    ? { uri, mimeType, text: new TextDecoder().decode(data) }
    : { uri, mimeType, blob: Buffer.from(data).toString("base64") };
}

/**
 * A tool result for media, as `download_attachment` and `get_user_avatar`
 * return it: its details under `key`, an image whose bytes are PNG, JPEG, GIF
 * or WebP, or a text file, inline when small enough, and a resource link to `uri`. A host that replaces either tool's
 * callback returns its own media the same way.
 *
 * @example
 * ```ts
 * tools.download_attachment?.update({
 *   callback: async (input) =>
 *     mediaResult("attachment", uri, await storedMedia(input)),
 * });
 * ```
 */
export function mediaResult(
  key: string,
  uri: string,
  media: Media,
  {
    maxInlineBytes = MAX_INLINE_BYTES,
    structuredMedia = false,
  }: MediaSettings = {},
) {
  const { name, type, mimeType } = media;
  const size = media.data.byteLength;
  const inline = size <= maxInlineBytes;
  const image = inline && imageTypeOf(media.data);
  const base64 =
    image || structuredMedia ? Buffer.from(media.data).toString("base64") : "";
  const data = {
    [key]: {
      uri,
      name,
      type,
      mimeType,
      size,
      ...(structuredMedia && { data: base64 }),
    },
  };
  return {
    content: [
      { type: "text" as const, text: JSON.stringify(data) },
      ...(image
        ? [{ type: "image" as const, data: base64, mimeType: image }]
        : []),
      ...(inline && isText(mimeType)
        ? [{ type: "resource" as const, resource: mediaContents(uri, media) }]
        : []),
      {
        type: "resource_link" as const,
        uri,
        name: name ?? key,
        mimeType,
        size,
      },
    ],
    structuredContent: data,
  };
}
