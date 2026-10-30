import { describe, it, expect, vi } from 'vitest';
import { PathMapper } from '../src/PathMapper';
import { SecurityManager } from '../src/SecurityManager';
import { VirtualAdapter } from '../src/VirtualAdapter';
import { WebDAVAdapter } from '../src/WebDAVAdapter';
import type { MountPoint } from '../src/types';

type RenameFn = (a: string, b: string) => Promise<void>;

function setup(overrides: { onRename?: RenameFn } = {}) {
    const mount: MountPoint = {
        id: 'mount-1',
        virtualPath: 'Shared',
        realPath: '/',
        enabled: true,
        readOnly: false,
        mountType: 'webdav',
        webdavUrl: 'https://example.invalid',
    };
    const mapper = new PathMapper();
    mapper.update([mount], 'test-device');
    const onRename = vi.fn<RenameFn>(overrides.onRename ?? (async () => { }));
    const onCreateFolder = vi.fn<(p: string) => Promise<void>>(async () => { });
    const adapter = new VirtualAdapter(
        {},
        mapper,
        new SecurityManager([]),
        false,
        10 * 1024 * 1024,
        async () => 'cancel',
        async () => { },
        () => false,
        undefined,
        undefined,
        onRename,
        onCreateFolder,
    );
    const backend = new WebDAVAdapter('https://example.invalid');
    const rename = vi.spyOn(backend, 'rename').mockResolvedValue(undefined);
    const mkdir = vi.spyOn(backend, 'mkdir').mockResolvedValue(undefined);
    adapter.setWebDAVAdapter('mount-1', backend);
    return { adapter, onRename, onCreateFolder, rename, mkdir };
}

describe('VirtualAdapter remote mount notifications', () => {
    it('notifies after a WebDAV rename succeeds', async () => {
        const { adapter, onRename, rename } = setup();
        await adapter.rename('Shared/a.md', 'Shared/b.md');
        expect(rename).toHaveBeenCalledOnce();
        expect(onRename).toHaveBeenCalledExactlyOnceWith('Shared/a.md', 'Shared/b.md');
    });

    it('does not notify when the WebDAV rename fails', async () => {
        const { adapter, onRename, rename } = setup();
        rename.mockRejectedValue(new Error('404'));
        await expect(adapter.rename('Shared/a.md', 'Shared/b.md')).rejects.toThrow('404');
        expect(onRename).not.toHaveBeenCalled();
    });

    it('notifies after a WebDAV mkdir succeeds', async () => {
        const { adapter, onCreateFolder, mkdir } = setup();
        await adapter.mkdir('Shared/New');
        expect(mkdir).toHaveBeenCalledOnce();
        expect(onCreateFolder).toHaveBeenCalledExactlyOnceWith('Shared/New');
    });

    it('swallows callback errors because the backend operation already succeeded', async () => {
        const onRename: RenameFn = async () => { throw new Error('boom'); };
        const { adapter } = setup({ onRename });
        await expect(adapter.rename('Shared/a.md', 'Shared/b.md')).resolves.toBeUndefined();
    });
});
