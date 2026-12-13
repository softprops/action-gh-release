import { open, type FileHandle } from 'fs/promises';
import { types } from 'mime-types';
import { extname } from 'node:path';
import { createHash, hash as hashBytes } from 'node:crypto';
import type { Snapshot } from './upload-queue';
import type { Releaser, RemoteAsset, UploadResponse } from './github';

export type UploadedFile = { response: UploadResponse; digest: string };

export type UploadBody = ReadableStream<Uint8Array<ArrayBufferLike>> | Buffer<ArrayBuffer>;

export function checkDigest(asset: RemoteAsset, expected: string): 'verified' | 'unavailable' {
  if (typeof asset.digest !== 'string' || !/^sha256:/i.test(asset.digest)) return 'unavailable';
  if (asset.digest.toLowerCase() !== expected) {
    throw new Error(`SHA-256 mismatch for release asset ${asset.id} (${asset.name})`);
  }
  return 'verified';
}

export const mimeOrDefault = (path: string): string => {
  // Match mime-types.lookup, including bare extensions and dotfiles.
  const extension = extname('x.' + path)
    .toLowerCase()
    .slice(1);
  return Object.hasOwn(types, extension) ? types[extension] : 'application/octet-stream';
};

export async function prepareFile(
  path: string,
  name: string,
  previous: { id: number } | undefined,
  remove: (id: number) => Promise<void>,
  read?: Snapshot,
) {
  if (previous && (!Number.isSafeInteger(previous.id) || previous.id <= 0)) {
    throw new Error(`Invalid release asset ID for ${name}; refusing to delete`);
  }
  if (read) {
    const data = await read(path, previous !== undefined);
    if (previous) await remove(previous.id);
    return data;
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
  prepared: { fh: FileHandle; size: number } | Buffer<ArrayBuffer>,
): Promise<UploadedFile> {
  if (Buffer.isBuffer(prepared)) {
    const digest = `sha256:${hashBytes('sha256', prepared)}`;
    const response = await releaser.uploadReleaseAsset({
      url: endpoint.toString(),
      size: prepared.length,
      mime,
      token,
      data: prepared,
    });
    return { response, digest };
  }
  const { fh, size } = prepared;
  try {
    console.log(`⬆️ Uploading ${name}...`);
    const hash = createHash('sha256');
    let remaining = size;
    // Read on demand in bounded chunks. Hash exactly the bytes supplied to
    // this POST, without a second file read or a tee that can buffer the file.
    const data: UploadBody = new ReadableStream(
      {
        async pull(controller) {
          if (remaining > 0) {
            const buffer = Buffer.allocUnsafe(Math.min(remaining, 128 * 1024));
            const { bytesRead } = await fh.read(buffer);
            if (!bytesRead) throw new Error(`Unexpected end of file uploading ${name}`);
            const chunk = buffer.subarray(0, bytesRead);
            hash.update(chunk);
            controller.enqueue(chunk);
            remaining -= chunk.length;
          }
          if (remaining === 0) controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const response = await releaser.uploadReleaseAsset({
      url: endpoint.toString(),
      size,
      mime,
      token,
      data,
    });
    if (response.status === 201 && remaining !== 0) throw new Error(`Incomplete upload of ${name}`);
    return { response, digest: `sha256:${hash.digest('hex')}` };
  } finally {
    await fh.close();
  }
}
