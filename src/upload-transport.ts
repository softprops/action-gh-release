import { open, type FileHandle } from 'fs/promises';
import { lookup } from 'mime-types';
import type { Releaser } from './github';
type UploadChunk = ArrayBuffer | Uint8Array<ArrayBufferLike>;
export type UploadBody = ReadableStream<Uint8Array<ArrayBufferLike>>;
const fileUploadStream = (fileHandle: FileHandle): UploadBody => {
  const source = fileHandle.readableWebStream() as ReadableStream<UploadChunk>;
  return source.pipeThrough(
    new TransformStream<UploadChunk, Uint8Array<ArrayBufferLike>>({
      transform(chunk, controller) {
        controller.enqueue(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk));
      },
    }),
  );
};

export const mimeOrDefault = (path: string): string => {
  return lookup(path) || 'application/octet-stream';
};

export async function prepareFile(
  path: string,
  name: string,
  previous: { id: number } | undefined,
  remove: (id: number) => Promise<void>,
) {
  if (previous && (!Number.isSafeInteger(previous.id) || previous.id <= 0)) {
    throw new Error(`Invalid release asset ID for ${name}; refusing to delete`);
  }
  const fh = await open(path);
  try {
    const info = await fh.stat();
    if (!info.isFile()) throw new Error(`Not a regular file: ${path}`);
    if (previous) {
      console.log(`♻️ Deleting previously uploaded asset ${name}...`);
      await remove(previous.id);
    }
    return { fh, size: info.size };
  } catch (error) {
    await fh.close();
    throw error;
  }
}
export async function sendFile(
  releaser: Releaser,
  token: string,
  endpoint: URL,
  name: string,
  mime: string,
  { fh, size }: { fh: FileHandle; size: number },
) {
  try {
    console.log(`⬆️ Uploading ${name}...`);
    return await releaser.uploadReleaseAsset({
      url: endpoint.toString(),
      size,
      mime,
      token,
      data: fileUploadStream(fh),
    });
  } finally {
    await fh.close();
  }
}
