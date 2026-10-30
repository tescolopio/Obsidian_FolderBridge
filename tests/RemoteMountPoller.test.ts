import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { RemoteMountPoller, PolledVaultEntry, RemoteMountPollerDependencies } from '../src/RemoteMountPoller';
import type { MountPoint } from '../src/types';

const mount: MountPoint = {
    id: 'm1',
    virtualPath: 'Shared',
    realPath: '/',
    enabled: true,
    readOnly: false,
    mountType: 'webdav',
    watcherUsePolling: true,
};

const folderStat = { type: 'folder' as const, ctime: 0, mtime: 0, size: 0 };
const fileStat = { type: 'file' as const, ctime: 0, mtime: 1, size: 3 };

/** Builds deps over an in-memory "server" tree and "vault" tree of path -> children. */
function makeDeps(server: Record<string, { files: string[]; folders: string[] }>, vault: Record<string, string[] | null>) {
    const onChange = vi.fn().mockResolvedValue(undefined);
    const deps: RemoteMountPollerDependencies = {
        list: async p => server[p] ?? { files: [], folders: [] },
        stat: async p => (p in server ? folderStat : fileStat),
        getVaultEntry: (p): PolledVaultEntry | null => {
            if (!(p in vault)) return null;
            const kids = vault[p];
            return { path: p, children: kids === null ? undefined : kids.map(k => ({ path: k, children: k in vault && vault[k] !== null ? [] : undefined })) };
        },
        isIgnored: name => name.startsWith('.'),
        isSuppressed: () => false,
        onChange,
    };
    return { deps, onChange };
}

describe('RemoteMountPoller.pollOnce', () => {
    it('announces files and folders that appeared on the server', async () => {
        const { deps, onChange } = makeDeps(
            { Shared: { files: ['Shared/a.md'], folders: ['Shared/New'] }, 'Shared/New': { files: [], folders: [] } },
            { Shared: [] },
        );
        await new RemoteMountPoller(deps).pollOnce(mount);
        expect(onChange).toHaveBeenCalledWith('folder-created', 'Shared/New', null);
        expect(onChange).toHaveBeenCalledWith('file-created', 'Shared/a.md', fileStat);
    });

    it('removes entries that disappeared from the server', async () => {
        const { deps, onChange } = makeDeps(
            { Shared: { files: ['Shared/keep.md'], folders: [] } },
            { Shared: ['Shared/keep.md', 'Shared/old.md'], 'Shared/keep.md': null, 'Shared/old.md': null },
        );
        await new RemoteMountPoller(deps).pollOnce(mount);
        expect(onChange).toHaveBeenCalledExactlyOnceWith('file-removed', 'Shared/old.md', null);
    });

    it('does not treat an empty listing as mass deletion when the server cannot confirm the folder', async () => {
        const { deps, onChange } = makeDeps({}, { Shared: ['Shared/a.md'], 'Shared/a.md': null });
        deps.stat = async () => null;
        await new RemoteMountPoller(deps).pollOnce(mount);
        expect(onChange).not.toHaveBeenCalled();
    });

    it('removes everything when the folder is confirmed empty on the server', async () => {
        const { deps, onChange } = makeDeps({ Shared: { files: [], folders: [] } }, { Shared: ['Shared/a.md'], 'Shared/a.md': null });
        await new RemoteMountPoller(deps).pollOnce(mount);
        expect(onChange).toHaveBeenCalledExactlyOnceWith('file-removed', 'Shared/a.md', null);
    });

    it('skips ignored names and suppressed mounts', async () => {
        const { deps, onChange } = makeDeps({ Shared: { files: ['Shared/.hidden.md'], folders: [] } }, { Shared: [] });
        await new RemoteMountPoller(deps).pollOnce(mount);
        expect(onChange).not.toHaveBeenCalled();

        const second = makeDeps({ Shared: { files: ['Shared/a.md'], folders: [] } }, { Shared: [] });
        second.deps.isSuppressed = () => true;
        await new RemoteMountPoller(second.deps).pollOnce(mount);
        expect(second.onChange).not.toHaveBeenCalled();
    });

    it('does nothing before the mount exists in the vault', async () => {
        const { deps, onChange } = makeDeps({ Shared: { files: ['Shared/a.md'], folders: [] } }, {});
        await new RemoteMountPoller(deps).pollOnce(mount);
        expect(onChange).not.toHaveBeenCalled();
    });
});

describe('RemoteMountPoller scheduling', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('polls at the clamped interval and stops when asked', async () => {
        const { deps } = makeDeps({ Shared: { files: [], folders: [] } }, { Shared: [] });
        const list = vi.spyOn(deps, 'list');
        const poller = new RemoteMountPoller(deps);
        poller.start({ ...mount, watcherPollingIntervalMs: 500 }); // below the 5 s minimum
        await vi.advanceTimersByTimeAsync(4_999);
        expect(list).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(list).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(list).toHaveBeenCalledTimes(2);
        poller.stop(mount);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(list).toHaveBeenCalledTimes(2);
    });
});
