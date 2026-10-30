import { normalizePath } from 'obsidian';
import { logger } from './logger';
import { isVisibleFileInMount } from './mountFileFilter';
import { MountPoint } from './types';

type VaultStat = { type: 'file' | 'folder'; ctime: number; mtime: number; size: number } | null;

/** A vault entry as far as the poller cares: a path, and children when it is a folder. */
export interface PolledVaultEntry {
    path: string;
    children?: PolledVaultEntry[];
}

export interface RemoteMountPollerDependencies {
    list(folderPath: string): Promise<{ files: string[]; folders: string[] }>;
    stat(path: string): Promise<VaultStat>;
    getVaultEntry(path: string): PolledVaultEntry | null;
    isIgnored(name: string, mount: MountPoint, mountRelativePath?: string): boolean;
    isSuppressed(mount: MountPoint): boolean;
    onChange(event: string, path: string, stat: VaultStat): Promise<void>;
}

/** Remote listings cost a network round trip per folder, so the default is far slower than local polling. */
export const DEFAULT_REMOTE_POLL_INTERVAL_MS = 30_000;
export const MIN_REMOTE_POLL_INTERVAL_MS = 5_000;

const baseName = (path: string): string => path.split('/').pop() ?? '';

/**
 * Periodically re-lists a remote (WebDAV / S3 / SFTP) mount and tells Obsidian
 * about files and folders that appeared or disappeared on the server since the
 * last pass. Remote mounts have no file watcher, so without this a change made
 * by another device only shows up after reloading Obsidian.
 *
 * Only the tree structure is reconciled (creates and removes). Content changes
 * to files that already exist are not detected.
 */
export class RemoteMountPoller {
    private timers = new Map<string, ReturnType<typeof setTimeout>>();
    private tokens = new Map<string, symbol>();

    constructor(private deps: RemoteMountPollerDependencies) { }

    start(mount: MountPoint): void {
        this.stop(mount);
        const token = Symbol();
        this.tokens.set(mount.id, token);
        const interval = Math.max(MIN_REMOTE_POLL_INTERVAL_MS, mount.watcherPollingIntervalMs ?? DEFAULT_REMOTE_POLL_INTERVAL_MS);
        const tick = async () => {
            try {
                await this.pollOnce(mount, () => this.tokens.get(mount.id) === token);
            } catch (e) {
                logger.debug(`[FolderBridge] Remote poll failed for "${mount.virtualPath}":`, e);
            }
            // Re-arm only after the pass finished, so slow servers never get overlapping passes.
            if (this.tokens.get(mount.id) === token) {
                this.timers.set(mount.id, setTimeout(() => void tick(), interval));
            }
        };
        this.timers.set(mount.id, setTimeout(() => void tick(), interval));
    }

    stop(mount: MountPoint): void {
        this.tokens.delete(mount.id);
        const timer = this.timers.get(mount.id);
        if (timer) clearTimeout(timer);
        this.timers.delete(mount.id);
    }

    stopAll(): void {
        this.tokens.clear();
        for (const timer of this.timers.values()) clearTimeout(timer);
        this.timers.clear();
    }

    /** One reconcile pass over the whole mount. Exposed for tests. */
    async pollOnce(mount: MountPoint, isCurrent: () => boolean = () => true): Promise<void> {
        if (this.deps.isSuppressed(mount)) return;
        const root = normalizePath(mount.virtualPath);
        // Not injected into the vault yet (or removed meanwhile): nothing to reconcile against.
        if (!this.deps.getVaultEntry(root)) return;
        await this.reconcileFolder(mount, root, isCurrent);
    }

    private async reconcileFolder(mount: MountPoint, folderPath: string, isCurrent: () => boolean): Promise<void> {
        if (!isCurrent()) return;
        // A failed or empty-on-error listing must not be read as "everything was deleted".
        const remote = await this.deps.list(folderPath);
        if (!isCurrent()) return;
        const known = this.deps.getVaultEntry(folderPath);
        if (!known) return;
        // The adapters swallow listing errors and return an empty result, so an empty
        // listing of a folder that had children is only trusted when the server still
        // answers for the folder itself.
        if (remote.files.length + remote.folders.length === 0 && (known.children?.length ?? 0) > 0) {
            const folderStat = await this.deps.stat(folderPath);
            if (folderStat?.type !== 'folder' || !isCurrent()) return;
        }

        const remoteFolders = remote.folders.filter(p => !this.deps.isIgnored(baseName(p), mount));
        const remoteFiles = remote.files.filter(p => !this.deps.isIgnored(baseName(p), mount) && isVisibleFileInMount(p, mount));
        const remotePaths = new Set([...remoteFolders, ...remoteFiles]);

        for (const child of known.children ?? []) {
            if (remotePaths.has(child.path)) continue;
            // Removing a folder also removes everything below it in Obsidian's tree.
            await this.deps.onChange(child.children ? 'folder-removed' : 'file-removed', child.path, null);
        }

        const knownPaths = new Set((known.children ?? []).map(c => c.path));
        for (const folder of remoteFolders) {
            if (!isCurrent()) return;
            if (!knownPaths.has(folder)) await this.deps.onChange('folder-created', folder, null);
            await this.reconcileFolder(mount, folder, isCurrent);
        }
        for (const file of remoteFiles) {
            if (!isCurrent()) return;
            if (knownPaths.has(file)) continue;
            const stat = await this.deps.stat(file);
            if (stat) await this.deps.onChange('file-created', file, stat);
        }
    }
}
