import type { Readable } from 'node:stream';

import {
  BlobSASPermissions,
  type BlobSASSignatureValues,
  BlobServiceClient,
  generateBlobSASQueryParameters,
  SASProtocol,
  type SASQueryParameters,
  StorageSharedKeyCredential,
} from '@azure/storage-blob';

import type { AzureCredentials } from '../../credentials/index.js';
import { ProviderError, wrapProviderError } from '../../errors.js';
import type {
  BucketInfo,
  MultipartCreateOptions,
  MultipartPart,
  PresignGetOptions,
  Storage,
  StorageDeleteError,
  StorageListOptions,
  StorageObject,
  StorageOperation,
  StoragePutOptions,
  UploadOptions,
} from '../types/storage.js';
import { azureCredential } from './auth.js';

const CLOCK_SKEW_MS = 5 * 60 * 1000;
const DEFAULT_MULTIPART_THRESHOLD = 64 * 1024 * 1024;
const CROSS_ACCOUNT_COPY_EXPIRY_SECONDS = 24 * 60 * 60;

async function readAll(reader: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of reader) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

/**
 * Mirrors the container naming of the S3-to-Azure conversion: dots become
 * dashes, runs of dashes collapse, edge dashes go.
 */
export function migratedContainerName(bucket: string): string {
  return bucket
    .replaceAll('.', '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '');
}

function blobUrl(client: BlobServiceClient, container: string, blobName: string): string {
  return `${client.url.replace(/\/+$/, '')}/${container}/${blobName}`;
}

/**
 * Azure Blob Storage. bucketAccounts maps a bucket name to the storage account
 * it lives in (e.g. after an S3-to-Azure migration); those buckets use the
 * service principal and the migrated container name. storageAccount is
 * optional when every bucket is mapped.
 */
export class BlobStorage implements Storage {
  private readonly client?: BlobServiceClient;
  private readonly sharedKeyCred?: StorageSharedKeyCredential;
  /** One client per bucket that lives in its own storage account; unlisted buckets use client. */
  private readonly clients = new Map<string, BlobServiceClient>();

  constructor(creds: AzureCredentials, storageAccount: string, bucketAccounts?: Record<string, string>) {
    const entries = Object.entries(bucketAccounts ?? {});
    if (entries.length > 0) {
      const credential = azureCredential(creds);
      for (const [bucket, account] of entries) {
        this.clients.set(bucket, new BlobServiceClient(`https://${account}.blob.core.windows.net/`, credential));
      }
    }

    const accountName = creds.storageAccountName || storageAccount;
    if (!accountName) return;
    const serviceUrl = `https://${accountName}.blob.core.windows.net/`;

    if (creds.storageAccountKey) {
      this.sharedKeyCred = new StorageSharedKeyCredential(accountName, creds.storageAccountKey);
      this.client = new BlobServiceClient(serviceUrl, this.sharedKeyCred);
    } else {
      this.client = new BlobServiceClient(serviceUrl, azureCredential(creds));
    }
  }

  /** Returns the client and container name for a bucket. */
  private resolve(bucket: string): { client: BlobServiceClient; container: string } {
    const mapped = this.clients.get(bucket);
    if (mapped) return { client: mapped, container: migratedContainerName(bucket) };
    if (!this.client) {
      throw new ProviderError('azure', 'resolve', new Error(`bucket "${bucket}" has no storage account`));
    }
    return { client: this.client, container: bucket };
  }

  async get(container: string, blobName: string): Promise<Buffer> {
    const stream = await this.getStream(container, blobName);
    return readAll(stream);
  }

  async getStream(container: string, blobName: string): Promise<Readable> {
    try {
      const { client, container: name } = this.resolve(container);
      const resp = await client.getContainerClient(name).getBlobClient(blobName).download();
      return resp.readableStreamBody as unknown as Readable;
    } catch (err) {
      wrapProviderError('azure', 'DownloadStream', err);
    }
  }

  async put(
    container: string,
    blobName: string,
    data: Buffer | Uint8Array | string,
    _opts?: StoragePutOptions,
  ): Promise<void> {
    try {
      const { client, container: name } = this.resolve(container);
      const buffer = typeof data === 'string' ? Buffer.from(data) : Buffer.from(data);
      await client.getContainerClient(name).getBlockBlobClient(blobName).uploadData(buffer);
    } catch (err) {
      wrapProviderError('azure', 'UploadBuffer', err);
    }
  }

  async putStream(
    container: string,
    blobName: string,
    reader: Readable,
    _size: number,
    opts?: StoragePutOptions,
  ): Promise<void> {
    const data = await readAll(reader);
    await this.put(container, blobName, data, opts);
  }

  async delete(container: string, blobName: string): Promise<void> {
    try {
      const { client, container: name } = this.resolve(container);
      await client.getContainerClient(name).deleteBlob(blobName);
    } catch (err) {
      wrapProviderError('azure', 'DeleteBlob', err);
    }
  }

  async list(container: string, opts?: StorageListOptions): Promise<StorageObject[]> {
    try {
      const { client, container: name } = this.resolve(container);
      const pager = client
        .getContainerClient(name)
        .listBlobsFlat({ prefix: opts?.prefix })
        .byPage({ maxPageSize: opts?.maxKeys && opts.maxKeys > 0 ? opts.maxKeys : undefined });

      const objects: StorageObject[] = [];
      for await (const page of pager) {
        for (const blob of page.segment.blobItems) {
          objects.push({
            key: blob.name,
            size: blob.properties.contentLength ?? 0,
            lastModified: blob.properties.lastModified ?? new Date(0),
            etag: blob.properties.etag ?? '',
            contentType: blob.properties.contentType ?? '',
          });
        }
      }
      return objects;
    } catch (err) {
      wrapProviderError('azure', 'ListBlobs', err);
    }
  }

  async head(container: string, blobName: string): Promise<StorageObject> {
    try {
      const { client, container: name } = this.resolve(container);
      const props = await client.getContainerClient(name).getBlobClient(blobName).getProperties();
      return {
        key: blobName,
        size: props.contentLength ?? 0,
        lastModified: props.lastModified ?? new Date(0),
        etag: props.etag ?? '',
        contentType: props.contentType ?? '',
      };
    } catch (err) {
      wrapProviderError('azure', 'GetBlobProperties', err);
    }
  }

  async exists(container: string, blobName: string): Promise<boolean> {
    try {
      await this.head(container, blobName);
      return true;
    } catch {
      return false;
    }
  }

  async getRange(container: string, blobName: string, offset: number, length: number): Promise<Buffer> {
    try {
      const { client, container: name } = this.resolve(container);
      const resp = await client.getContainerClient(name).getBlobClient(blobName).download(offset, length);
      return readAll(resp.readableStreamBody as unknown as Readable);
    } catch (err) {
      wrapProviderError('azure', 'DownloadStream(Range)', err);
    }
  }

  async deleteBulk(container: string, keys: string[]): Promise<StorageDeleteError[]> {
    if (keys.length === 0) return [];
    const { client, container: name } = this.resolve(container);
    const containerClient = client.getContainerClient(name);
    const concurrency = 10;
    const errors: StorageDeleteError[] = [];
    let index = 0;

    const worker = async (): Promise<void> => {
      while (index < keys.length) {
        const key = keys[index++];
        try {
          await containerClient.deleteBlob(key);
        } catch (err) {
          errors.push({ key, code: '', message: err instanceof Error ? err.message : String(err) });
        }
      }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, keys.length) }, () => worker()));
    return errors;
  }

  async copy(srcBucket: string, srcBlob: string, dstContainer: string, dstBlob: string): Promise<void> {
    try {
      const src = this.resolve(srcBucket);
      const dst = this.resolve(dstContainer);
      const srcUrl =
        src.client.url === dst.client.url
          ? blobUrl(src.client, src.container, srcBlob)
          : await this.signSAS(
              'Copy',
              srcBucket,
              srcBlob,
              CROSS_ACCOUNT_COPY_EXPIRY_SECONDS,
              BlobSASPermissions.parse('r'),
              undefined,
            );
      await dst.client.getContainerClient(dst.container).getBlobClient(dstBlob).beginCopyFromURL(srcUrl);
    } catch (err) {
      wrapProviderError('azure', 'StartCopyFromURL', err);
    }
  }

  async move(srcContainer: string, srcBlob: string, dstContainer: string, dstBlob: string): Promise<void> {
    await this.copy(srcContainer, srcBlob, dstContainer, dstBlob);
    await this.delete(srcContainer, srcBlob);
  }

  async multipartCreate(_container: string, _blobName: string, _opts?: MultipartCreateOptions): Promise<string> {
    return process.hrtime.bigint().toString();
  }

  async multipartUploadPart(
    container: string,
    blobName: string,
    uploadId: string,
    partNumber: number,
    data: Buffer | Uint8Array,
  ): Promise<string> {
    try {
      const blockId = Buffer.from(`${uploadId}-${String(partNumber).padStart(6, '0')}`).toString('base64');
      const { client, container: name } = this.resolve(container);
      const blockBlobClient = client.getContainerClient(name).getBlockBlobClient(blobName);
      await blockBlobClient.stageBlock(blockId, Buffer.from(data), data.length);
      return blockId;
    } catch (err) {
      wrapProviderError('azure', 'StageBlock', err);
    }
  }

  async multipartComplete(
    container: string,
    blobName: string,
    _uploadId: string,
    parts: MultipartPart[],
  ): Promise<void> {
    try {
      const { client, container: name } = this.resolve(container);
      const blockBlobClient = client.getContainerClient(name).getBlockBlobClient(blobName);
      await blockBlobClient.commitBlockList(parts.map((p) => p.etag));
    } catch (err) {
      wrapProviderError('azure', 'CommitBlockList', err);
    }
  }

  /** No-op: Azure has no abort; uncommitted blocks expire automatically. */
  async multipartAbort(_container: string, _blobName: string, _uploadId: string): Promise<void> {}

  async upload(
    container: string,
    blobName: string,
    reader: Readable,
    size: number,
    opts?: UploadOptions,
  ): Promise<void> {
    const threshold =
      opts?.multipartThreshold && opts.multipartThreshold > 0 ? opts.multipartThreshold : DEFAULT_MULTIPART_THRESHOLD;

    if (size > 0 && size < threshold) {
      const data = await readAll(reader);
      await this.put(container, blobName, data);
      return;
    }

    try {
      const { client, container: name } = this.resolve(container);
      const blockBlobClient = client.getContainerClient(name).getBlockBlobClient(blobName);
      await blockBlobClient.uploadStream(reader);
    } catch (err) {
      wrapProviderError('azure', 'UploadStream', err);
    }
  }

  async listAll(container: string, opts?: StorageListOptions): Promise<StorageObject[]> {
    try {
      const objects: StorageObject[] = [];
      const { client, container: name } = this.resolve(container);
      for await (const blob of client.getContainerClient(name).listBlobsFlat({ prefix: opts?.prefix })) {
        objects.push({
          key: blob.name,
          size: blob.properties.contentLength ?? 0,
          lastModified: blob.properties.lastModified ?? new Date(0),
          etag: blob.properties.etag ?? '',
          contentType: blob.properties.contentType ?? '',
        });
      }
      return objects;
    } catch (err) {
      wrapProviderError('azure', 'ListBlobs(All)', err);
    }
  }

  async presignGet(
    container: string,
    blobName: string,
    expiresInSeconds: number,
    opts?: PresignGetOptions,
  ): Promise<string> {
    const disposition = opts?.filename ? `attachment; filename="${opts.filename}"` : undefined;
    return this.signSAS(
      'PresignGet',
      container,
      blobName,
      expiresInSeconds,
      BlobSASPermissions.parse('r'),
      disposition,
    );
  }

  async presignPut(container: string, blobName: string, expiresInSeconds: number): Promise<string> {
    return this.signSAS('PresignPut', container, blobName, expiresInSeconds, BlobSASPermissions.parse('cw'), undefined);
  }

  private async signSAS(
    op: string,
    container: string,
    blobName: string,
    expiresInSeconds: number,
    permissions: BlobSASPermissions,
    contentDisposition?: string,
  ): Promise<string> {
    if (expiresInSeconds <= 0) {
      wrapProviderError('azure', op, new Error(`expiry must be positive, got ${expiresInSeconds}s`));
    }

    const { client, container: name } = this.resolve(container);
    const now = new Date();
    const values: BlobSASSignatureValues = {
      protocol: SASProtocol.Https,
      startsOn: new Date(now.getTime() - CLOCK_SKEW_MS),
      expiresOn: new Date(now.getTime() + expiresInSeconds * 1000),
      permissions,
      containerName: name,
      blobName,
      contentDisposition,
    };

    try {
      let sas: SASQueryParameters;
      if (client === this.client && this.sharedKeyCred) {
        sas = generateBlobSASQueryParameters(values, this.sharedKeyCred);
      } else {
        const udk = await client.getUserDelegationKey(values.startsOn as Date, values.expiresOn as Date);
        sas = generateBlobSASQueryParameters(values, udk, client.accountName);
      }
      return `${blobUrl(client, name, blobName)}?${sas.toString()}`;
    } catch (err) {
      wrapProviderError('azure', op, err);
    }
  }

  async getMetadata(container: string, blobName: string): Promise<Record<string, string>> {
    try {
      const { client, container: name } = this.resolve(container);
      const props = await client.getContainerClient(name).getBlobClient(blobName).getProperties();
      return props.metadata ?? {};
    } catch (err) {
      wrapProviderError('azure', 'GetBlobProperties(Metadata)', err);
    }
  }

  async setMetadata(container: string, blobName: string, metadata: Record<string, string>): Promise<void> {
    try {
      const { client, container: name } = this.resolve(container);
      await client.getContainerClient(name).getBlobClient(blobName).setMetadata(metadata);
    } catch (err) {
      wrapProviderError('azure', 'SetBlobMetadata', err);
    }
  }

  async getTags(container: string, blobName: string): Promise<Record<string, string>> {
    try {
      const { client, container: name } = this.resolve(container);
      const resp = await client.getContainerClient(name).getBlobClient(blobName).getTags();
      return resp.tags ?? {};
    } catch (err) {
      wrapProviderError('azure', 'GetBlobTags', err);
    }
  }

  async setTags(container: string, blobName: string, tags: Record<string, string>): Promise<void> {
    try {
      const { client, container: name } = this.resolve(container);
      await client.getContainerClient(name).getBlobClient(blobName).setTags(tags);
    } catch (err) {
      wrapProviderError('azure', 'SetBlobTags', err);
    }
  }

  async deleteTags(container: string, blobName: string): Promise<void> {
    await this.setTags(container, blobName, {});
  }

  async createBucket(container: string): Promise<void> {
    try {
      const { client, container: name } = this.resolve(container);
      await client.createContainer(name);
    } catch (err) {
      wrapProviderError('azure', 'CreateContainer', err);
    }
  }

  async deleteBucket(container: string): Promise<void> {
    try {
      const { client, container: name } = this.resolve(container);
      await client.deleteContainer(name);
    } catch (err) {
      wrapProviderError('azure', 'DeleteContainer', err);
    }
  }

  async bucketExists(container: string): Promise<boolean> {
    try {
      const { client, container: name } = this.resolve(container);
      for await (const c of client.listContainers({ prefix: name })) {
        if (c.name === name) return true;
      }
      return false;
    } catch (err) {
      wrapProviderError('azure', 'ListContainers', err);
    }
  }

  async listBuckets(): Promise<BucketInfo[]> {
    try {
      if (!this.client) throw new ProviderError('azure', 'ListContainers', new Error('no default storage account'));
      const buckets: BucketInfo[] = [];
      for await (const c of this.client.listContainers()) {
        buckets.push({ name: c.name, createdAt: c.properties.lastModified ?? new Date(0), region: '' });
      }
      return buckets;
    } catch (err) {
      wrapProviderError('azure', 'ListContainers', err);
    }
  }

  supports(_op: StorageOperation): boolean {
    return true;
  }

  provider(): string {
    return 'azure';
  }
}
