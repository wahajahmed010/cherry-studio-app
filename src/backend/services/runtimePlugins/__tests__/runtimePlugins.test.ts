import * as FileSystem from 'expo-file-system/legacy';

import { StorageMutationGate } from '@/backend/core/storage/StorageMutationGate';

import { createRuntimePlugins, createRuntimePluginsModule, type RuntimePluginEngine } from '..';
import { getRuntimeDevice } from '../device';
import { selectRegistry } from '../registries';
import { catalogPin, catalogText, createDisk, directory, objectUri } from './_files';
import { base, linux, node, python, target } from './_fixtures';

jest.mock('../registries', () => ({ selectRegistry: jest.fn() }));
jest.mock('../device', () => ({ getRuntimeDevice: jest.fn() }));
jest.mock('expo-file-system/legacy', () => ({
  makeDirectoryAsync: jest.fn(async () => {}),
  deleteAsync: jest.fn(),
  moveAsync: jest.fn(),
  getInfoAsync: jest.fn(),
  readAsStringAsync: jest.fn(),
  writeAsStringAsync: jest.fn(),
  getFreeDiskStorageAsync: jest.fn(),
  createDownloadResumable: jest.fn(),
}));
jest.mock('@/backend/services/file/hash', () => ({ hashLocalFile: jest.fn() }));

const signal = new AbortController().signal;
const catalog = catalogPin.sha256;
const selection = { catalog, plugins: [node] };

const bundle = {
  directory: 'file:///Cherry.app/CherryWorkspace.bundle',
  version: linux.version,
  digests: [catalog, base.host.sha256, base.kernel.sha256, base.rootfs.sha256],
};

function setup(resources?: typeof bundle) {
  const disk = createDisk();
  jest.mocked(FileSystem.getFreeDiskStorageAsync).mockResolvedValue(1_000);
  jest.mocked(FileSystem.writeAsStringAsync).mockImplementation(async (uri, text) => {
    disk.contents.set(uri, { bytes: text.length, text, digest: 'b'.repeat(64) });
  });
  const getRegion = jest.fn(async () => 'CN' as const);
  const prepare = jest.fn<
    ReturnType<RuntimePluginEngine['prepare']>,
    Parameters<RuntimePluginEngine['prepare']>
  >(async ({ systemImage }) => {
    disk.contents.set(systemImage, { bytes: 80, digest: 'c'.repeat(64) });
  });
  const probe = jest.fn<
    ReturnType<RuntimePluginEngine['probe']>,
    Parameters<RuntimePluginEngine['probe']>
  >(async ({ releases }) => releases.flatMap((plugin) => plugin.checks.map(() => 0)));
  const execute = jest.fn<
    ReturnType<RuntimePluginEngine['execute']>,
    Parameters<RuntimePluginEngine['execute']>
  >(async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }));
  const create = (fingerprint = 'engine-1') =>
    createRuntimePlugins({
      directory,
      catalogs: [catalogPin],
      bundle: resources,
      getRegion,
      engine: { prepare, probe, execute, target, fingerprint },
    });
  return { ...disk, getRegion, prepare, probe, execute, create, runtime: create() };
}

beforeEach(() => jest.clearAllMocks());

function withBundle() {
  const disk = setup(bundle);
  for (const { sha256, bytes } of [catalogPin, base.host, base.kernel, base.rootfs]) {
    disk.contents.set(`${bundle.directory}/${sha256}`, {
      bytes,
      digest: sha256,
      ...(sha256 === catalog ? { text: catalogText } : {}),
    });
  }
  return disk;
}

test('the bundled Linux base is selected without downloads, then initialized once by approved offline use', async () => {
  const { runtime, create, getRegion, requests, prepare, probe, execute, contents } = withBundle();
  const selected = { catalog, plugins: [linux] };
  expect(await runtime.selected(signal)).toEqual(selected);
  await runtime.readCatalog(catalog, 'download', signal);
  expect(await runtime.preview(selected, signal)).toMatchObject({
    status: 'ready',
    downloadBytes: 0,
    reusedBytes: 30,
  });
  expect(prepare).not.toHaveBeenCalled();
  const job = { kind: 'run' as const, argv: ['uname', '-m'], files: [] };
  await Promise.all([
    runtime.execute('orders', job, signal),
    runtime.execute('other', job, signal),
  ]);
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(probe).toHaveBeenCalledTimes(1);
  expect(execute.mock.calls[0]![0].objects.get(base.host.sha256)).toBe(
    bundle.directory + '/' + base.host.sha256,
  );
  expect([...contents.keys()].some((uri) => uri.includes('/objects/'))).toBe(false);
  await runtime.dispose();
  const newer = create('upgrade');
  await newer.execute('orders', job, signal);
  expect(probe).toHaveBeenCalledTimes(2);
  expect(prepare).toHaveBeenCalledTimes(1);
  const installation = execute.mock.calls[0]![0];
  expect(execute.mock.calls.at(-1)![0].systemImage).toBe(installation.systemImage);
  contents.delete(installation.systemImage.replace('system.img', 'receipt.json'));
  await expect(newer.execute('orders', job, signal)).rejects.toMatchObject({ code: 'not-ready' });
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(getRegion).not.toHaveBeenCalled();
  expect(requests).toEqual([]);
});

test('iOS downloads only tool archives and restores a selected toolchain across app upgrades', async () => {
  const { runtime, create, requests, contents, prepare, execute, getRegion } = withBundle();
  expect(await runtime.preview(selection, signal)).toMatchObject({
    status: 'absent',
    downloadBytes: 20,
    reusedBytes: 30,
  });
  await runtime.install(selection, signal);
  expect(requests.map((url) => url.split('/').at(-1)).sort()).toEqual(['node.apk', 'shared.apk']);
  expect(contents.has(objectUri(base.kernel.sha256))).toBe(false);
  const job = { kind: 'run' as const, argv: ['node', '-v'], files: [] };
  await runtime.execute('orders', job, signal);
  await runtime.dispose();
  getRegion.mockClear();
  const newer = create('upgraded');
  expect(await newer.selected(signal)).toEqual({ catalog, plugins: [linux, node] });
  await newer.execute('orders', job, signal);
  expect(execute.mock.calls[1]![0].systemDigest).toBe(execute.mock.calls[0]![0].systemDigest);
  expect(execute.mock.calls[1]![1].project).toBe(execute.mock.calls[0]![1].project);
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(getRegion).not.toHaveBeenCalled();
  expect(requests).toHaveLength(2);
});

test.each([catalog, base.host.sha256, base.kernel.sha256, base.rootfs.sha256])(
  'corrupt or absent app asset %s never falls back to the network or a cached copy',
  async (digest) => {
    const { runtime, getRegion, contents, requests, prepare } = withBundle();
    const uri = bundle.directory + '/' + digest;
    const local = contents.get(uri)!;
    contents.set(objectUri(digest), local);
    contents.set(uri, { ...local, digest: 'e'.repeat(64) });
    await expect(runtime.install(selection, signal)).rejects.toMatchObject({
      code: 'verification',
    });
    contents.delete(uri);
    await expect(runtime.install(selection, signal)).rejects.toMatchObject({
      code: 'verification',
    });
    expect(requests).toEqual([]);
    expect(getRegion).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
  },
);

test('nothing starts until requested and only a trusted catalog pin can initiate a network transfer', async () => {
  const { runtime, getRegion, requests, prepare } = setup();
  await expect(runtime.readCatalog('untrusted', 'download', signal)).rejects.toMatchObject({
    code: 'untrusted-catalog',
  });
  await expect(runtime.open(selection, signal)).rejects.toMatchObject({ code: 'missing-catalog' });
  expect(getRegion).not.toHaveBeenCalled();
  await runtime.readCatalog(catalog, 'download', signal);
  expect(await runtime.preview(selection, signal)).toMatchObject({
    status: 'absent',
    releases: [linux, node],
    downloadBytes: 50,
    reusedBytes: 0,
    extraDiskBytes: 60,
  });
  expect(requests).toHaveLength(1);
  expect(prepare).not.toHaveBeenCalled();
});

test('two installs share the same published image and a fresh owner can open it entirely offline', async () => {
  const { runtime, create, getRegion, prepare, probe, requests, contents } = setup();
  await runtime.readCatalog(catalog, 'download', signal);
  const both = { catalog, plugins: [node, python] };
  const [key, other] = await Promise.all([
    runtime.install(both, signal),
    runtime.install({ catalog, plugins: [python, node] }, signal),
  ]);
  expect(other).toBe(key);
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(probe).toHaveBeenCalledTimes(1);
  expect(requests).toHaveLength(7);
  expect([...contents.keys()].some((uri) => uri.includes('.part'))).toBe(false);
  await runtime.dispose();
  getRegion.mockClear();
  const next = create();
  expect(await next.preview(both, signal)).toMatchObject({
    key,
    status: 'ready',
    downloadBytes: 0,
    reusedBytes: 60,
    extraDiskBytes: 0,
  });
  const opened = await next.open(both, signal);
  expect(opened.systemImage).toBe(`${directory}/installations/${key}/system.img`);
  expect(opened.objects.get(base.kernel.sha256)).toBe(objectUri(base.kernel.sha256));
  expect(getRegion).not.toHaveBeenCalled();
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(probe).toHaveBeenCalledTimes(1);
});

test.each([
  [0, 0],
  [0, 0, 1],
])(
  'a failed or missing check never replaces a working Linux installation (%s, %s)',
  async (...codes) => {
    const { runtime, probe, contents } = setup();
    await runtime.readCatalog(catalog, 'download', signal);
    const linuxOnly = { catalog, plugins: [linux] };
    const key = await runtime.install(linuxOnly, signal);
    probe.mockResolvedValueOnce(codes);
    await expect(runtime.install(selection, signal)).rejects.toMatchObject({ code: 'probe' });
    expect(await runtime.preview(selection, signal)).toMatchObject({
      status: 'absent',
      downloadBytes: 0,
    });
    expect(await runtime.preview(linuxOnly, signal)).toMatchObject({ status: 'ready', key });
    expect([...contents.keys()].some((uri) => uri.includes('.part'))).toBe(false);
  },
);

test('no probing or publishing after cancellation even if the engine completes late', async () => {
  const { runtime, prepare, probe, contents } = setup();
  await runtime.readCatalog(catalog, 'download', signal);
  const controller = new AbortController();
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  prepare.mockImplementationOnce(async ({ systemImage }) => {
    started.resolve();
    await finish.promise;
    contents.set(systemImage, { bytes: 80, digest: 'c'.repeat(64) });
  });
  const result = runtime.install(selection, controller.signal);
  await started.promise;
  controller.abort(new Error('cancelled'));
  finish.resolve();
  await expect(result).rejects.toThrow('cancelled');
  expect(probe).not.toHaveBeenCalled();
  expect([...contents.keys()].every((key) => key.includes('/objects/'))).toBe(true);
  await expect(runtime.open(selection, signal)).rejects.toMatchObject({ code: 'not-ready' });
});

test('a stale candidate and insufficient space never count as an installation', async () => {
  const { runtime, contents, prepare, requests } = setup();
  await runtime.readCatalog(catalog, 'download', signal);
  const { key } = await runtime.preview(selection, signal);
  const stale = `${directory}/installations/${key}.part/receipt.json`;
  contents.set(stale, { bytes: 5, digest: '0'.repeat(64) });
  jest.mocked(FileSystem.getFreeDiskStorageAsync).mockResolvedValueOnce(3);
  await expect(runtime.install(selection, signal)).rejects.toMatchObject({ code: 'disk-space' });
  expect(prepare).not.toHaveBeenCalled();
  await expect(runtime.open(selection, signal)).rejects.toMatchObject({ code: 'not-ready' });
  await runtime.install(selection, signal);
  expect(contents.has(stale)).toBe(false);
  expect(requests).toHaveLength(6);
});

test('opening a corrupt image or missing artifact is strictly offline, repair only fetches missing bytes', async () => {
  const { runtime, contents, requests, prepare } = setup();
  await runtime.readCatalog(catalog, 'download', signal);
  await runtime.install(selection, signal);
  const opened = await runtime.open(selection, signal);
  contents.delete(objectUri(base.kernel.sha256));
  await expect(runtime.open(selection, signal)).rejects.toMatchObject({ code: 'not-ready' });
  expect(await runtime.preview(selection, signal)).toMatchObject({
    status: 'repair',
    downloadBytes: 10,
  });
  expect(requests).toHaveLength(6);
  await runtime.install(selection, signal);
  expect(prepare).toHaveBeenCalledTimes(1);
  contents.set(opened.systemImage, { bytes: 80, digest: '0'.repeat(64) });
  await expect(runtime.open(selection, signal)).rejects.toMatchObject({ code: 'not-ready' });
  await runtime.install(selection, signal);
  expect(prepare).toHaveBeenCalledTimes(2);
  expect(requests).toHaveLength(7);
});

test('offline use still works after deleting setup archives', async () => {
  const { runtime, contents, requests } = setup();
  await runtime.readCatalog(catalog, 'download', signal);
  await runtime.install(selection, signal);
  contents.delete(objectUri('4'.repeat(64)));
  contents.delete(objectUri('a'.repeat(64)));
  await expect(runtime.preview(selection, signal)).resolves.toMatchObject({
    status: 'ready',
    downloadBytes: 0,
  });
  await runtime.install(selection, signal);
  await expect(
    runtime.execute('orders', { kind: 'run', argv: ['node', '-v'], files: [] }, signal),
  ).resolves.toMatchObject({ exitCode: 0 });
  expect(requests).toHaveLength(6);
});

test('an OS change rechecks the original disk offline without moving an existing project', async () => {
  const { runtime, create, probe, requests, prepare, execute } = setup();
  await runtime.readCatalog(catalog, 'download', signal);
  const original = await runtime.install(selection, signal);
  const job = { kind: 'run' as const, argv: ['pwd'], files: [] };
  await runtime.execute('orders', job, signal);
  await runtime.dispose();
  const updated = create('engine-2');
  probe.mockResolvedValueOnce([1]);
  await expect(updated.execute('orders', job, signal)).rejects.toMatchObject({ code: 'probe' });
  expect(execute).toHaveBeenCalledTimes(1);
  await updated.execute('orders', job, signal);
  expect((await updated.open(selection, signal)).key).toBe(original);
  expect(probe).toHaveBeenCalledTimes(3);
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(execute.mock.calls[1][0].key).toBe(original);
  expect(execute.mock.calls[1][1].project).toBe(execute.mock.calls[0][1].project);
  expect(requests).toHaveLength(6);
});

test('changing a picker while the catalog is being read cannot swap an approved selection', async () => {
  const { runtime } = setup();
  await runtime.readCatalog(catalog, 'download', signal);
  const choice = { catalog, plugins: [node] };
  const pending = runtime.install(choice, signal);
  choice.plugins[0] = python;
  const key = await pending;
  expect(await runtime.preview(selection, signal)).toMatchObject({ key, status: 'ready' });
  expect(await runtime.preview(choice, signal)).toMatchObject({ status: 'absent' });
});

test('a failed publication leaves no ready receipt and can retry without refetching', async () => {
  const { runtime, requests } = setup();
  await runtime.readCatalog(catalog, 'download', signal);
  const move = jest.mocked(FileSystem.moveAsync);
  const original = move.getMockImplementation()!;
  move.mockImplementation(async (paths) => {
    if (paths.from.includes('/installations/')) throw new Error('interrupted');
    return original(paths);
  });
  await expect(runtime.install(selection, signal)).rejects.toThrow('interrupted');
  expect(await runtime.preview(selection, signal)).toMatchObject({ status: 'absent' });
  move.mockImplementation(original);
  await runtime.install(selection, signal);
  expect(requests).toHaveLength(6);
});

function createWorkflow() {
  const fixture = setup();
  const releaseWorkspace = jest.fn();
  const gate = new StorageMutationGate();
  jest.mocked(getRuntimeDevice).mockReturnValue({
    catalogs: [catalogPin],
    directory,
    engine: {
      target,
      releaseWorkspace,
      execute: fixture.execute,
      prepare: fixture.prepare,
      probe: fixture.probe,
      fingerprint: 'engine-1',
    },
  });
  const workflow = createRuntimePluginsModule({
    getRegion: fixture.getRegion,
    assertWritable: () => gate.assertWritable(),
  });
  return { ...fixture, workflow, gate, releaseWorkspace };
}

test('the workflow exposes only catalog metadata and permits local reads during backup', async () => {
  const { workflow, gate, requests } = createWorkflow();
  const plugins = workflow.module;
  expect(plugins.availability()).toEqual({ status: 'supported', catalogs: [catalog] });
  expect(requests).toHaveLength(0);
  const entries = await plugins.readCatalog(catalog, 'download', signal);
  expect(entries[1]).toMatchObject({ ...node, kind: 'tool', requires: [linux] });
  expect(JSON.stringify(entries)).not.toMatch(/sha256|kernel.wasm|host.js|checks|packages/);
  const thaw = gate.freeze();
  await expect(plugins.readCatalog(catalog, 'download', signal)).rejects.toMatchObject({
    code: 'busy',
  });
  await expect(plugins.install(selection, signal)).rejects.toMatchObject({ code: 'busy' });
  expect(await plugins.readCatalog(catalog, 'offline', signal)).toEqual(entries);
  expect((await plugins.preview(selection, signal)).status).toBe('absent');
  expect(requests).toHaveLength(1);
  thaw();
  const install = plugins.install(selection, signal);
  expect(workflow.busy()).toBe(true);
  await install;
  expect(workflow.busy()).toBe(false);
  expect((await plugins.preview(selection, signal)).status).toBe('ready');
  await workflow.dispose();
  expect(plugins.availability().status).toBe('unavailable');
  await expect(plugins.install(selection, signal)).rejects.toMatchObject({ code: 'unavailable' });
});

test('the public workflow hides native paths and keeps actionable compatibility errors', async () => {
  const { workflow, prepare } = createWorkflow();
  const plugins = workflow.module;
  await plugins.readCatalog(catalog, 'download', signal);
  const missing = { catalog, plugins: [{ ...node, version: 'future' }] };
  await expect(plugins.preview(missing, signal)).rejects.toMatchObject({ code: 'missing' });
  prepare.mockRejectedValueOnce(new Error('Cannot open file:///private/customer'));
  await expect(plugins.install(selection, signal)).rejects.toMatchObject({
    code: 'failed',
    message: 'failed',
  });
  expect(workflow.busy()).toBe(false);
});

test('teardown cancels an active installation and drains work before releasing the host', async () => {
  const { workflow, prepare, probe, releaseWorkspace } = createWorkflow();
  const started = Promise.withResolvers<AbortSignal>();
  const stopped = Promise.withResolvers<void>();
  prepare.mockImplementationOnce(async (_, nativeSignal) => {
    started.resolve(nativeSignal);
    await stopped.promise;
  });
  await workflow.module.readCatalog(catalog, 'download', signal);
  const pending = workflow.module.install(selection, signal);
  const rejected = expect(pending).rejects.toMatchObject({ code: 'unavailable' });
  const nativeSignal = await started.promise;
  const disposing = workflow.dispose();
  expect(nativeSignal.aborted).toBe(true);
  expect(workflow.busy()).toBe(true);
  expect(releaseWorkspace).not.toHaveBeenCalled();
  stopped.resolve();
  await disposing;
  await rejected;
  expect(releaseWorkspace).toHaveBeenCalledTimes(1);
  expect(workflow.busy()).toBe(false);
  expect(probe).not.toHaveBeenCalled();
});

test('a failing progress subscriber cannot break a shared download or publication', async () => {
  const { workflow, requests, prepare } = createWorkflow();
  const plugins = workflow.module;
  await plugins.readCatalog(catalog, 'download', signal);
  const broken = jest.fn(() => {
    throw new Error('page detached');
  });
  const current = jest.fn();
  const [first, second] = await Promise.all([
    plugins.install(selection, signal, broken),
    plugins.install(selection, signal, current),
  ]);
  expect(first).toBe(second);
  expect(broken).toHaveBeenCalledTimes(1);
  expect(current).toHaveBeenCalledWith(expect.objectContaining({ status: 'verifying' }));
  expect(requests).toHaveLength(6);
  expect(prepare).toHaveBeenCalledTimes(1);
});
const command = {
  kind: 'run' as const,
  argv: ['cat', '/workspace/orders.csv'],
  files: [{ name: 'orders.csv', text: '123' }],
};

test('existing folders reopen their pinned environment after a change of default and process restart', async () => {
  const { runtime, execute, create, getRegion } = setup();
  expect(await runtime.selected(signal)).toBeNull();
  await runtime.readCatalog(catalog, 'download', signal);
  const first = await runtime.install(selection, signal);
  await runtime.execute('folder A', command, signal);
  const second = await runtime.install({ catalog, plugins: [python] }, signal);
  await runtime.dispose();
  getRegion.mockClear();
  const reopened = create();
  await reopened.execute('folder A', command, signal);
  await reopened.execute('folder B', command, signal);
  expect(execute.mock.calls.map(([image]) => image.key)).toEqual([first, first, second]);
  const [a, b, c] = execute.mock.calls.map(([, job]) => job.project);
  expect(a).toMatch(/^[a-f0-9]{64}$/);
  expect(a).toBe(b);
  expect(c).not.toBe(a);
  expect(getRegion).not.toHaveBeenCalled();
  expect(selectRegistry).not.toHaveBeenCalled();
});

test('a missing active file after interruption recovers the previous selection', async () => {
  const { contents, runtime, create } = setup();
  await runtime.readCatalog(catalog, 'download', signal);
  await runtime.install(selection, signal);
  const old = await runtime.selected(signal);
  await runtime.install({ catalog, plugins: [python] }, signal);
  contents.delete(directory + '/active.json');
  expect(await create().selected(signal)).toEqual(old);
});

test('only the backend picks a registry and a failed package job is not replayed', async () => {
  const { runtime, execute, getRegion } = setup();
  await runtime.readCatalog(catalog, 'download', signal);
  await runtime.install(selection, signal);
  const job = {
    kind: 'install' as const,
    manager: 'npm' as const,
    packages: ['@scope/reader@^2.0', 'lodash'],
  };
  for (const bad of [
    { ...job, packages: ['--registry'] },
    { ...job, packages: ['git+https://elsewhere'] },
    { ...job, registry: 'https://elsewhere' },
  ]) {
    await expect(runtime.execute('a', bad, signal)).rejects.toMatchObject({ code: 'invalid' });
  }
  await expect(
    runtime.execute('a', { ...job, manager: 'pip', packages: ['idna==3.10'] }, signal),
  ).rejects.toMatchObject({ code: 'missing' });
  expect(selectRegistry).not.toHaveBeenCalled();
  const registry = 'https://registry.npmjs.org/';
  jest.mocked(selectRegistry).mockResolvedValueOnce(registry);
  execute.mockResolvedValueOnce({ exitCode: 1, stdout: '', stderr: 'script failed' });
  await expect(runtime.execute('a', job, signal)).resolves.toMatchObject({ exitCode: 1 });
  expect(selectRegistry).toHaveBeenCalledWith('npm', getRegion, expect.anything());
  expect(execute).toHaveBeenCalledTimes(1);
  expect(execute.mock.calls[0][1]).toMatchObject({ ...job, registry });
});

test('a stopped workflow joins project teardown and cannot start a queued job', async () => {
  const { workflow, execute } = createWorkflow();
  const { module: plugins, projects } = workflow;
  expect(await projects.available(signal)).toBe(false);
  await plugins.readCatalog(catalog, 'download', signal);
  await plugins.install(selection, signal);
  const started = Promise.withResolvers<void>();
  execute.mockImplementationOnce(async (_image, _job, linked) => {
    started.resolve();
    return new Promise((_, reject) =>
      linked.addEventListener('abort', () => reject(linked.reason)),
    );
  });
  const first = projects.execute('A', command, signal);
  await started.promise;
  const queued = projects.execute('B', command, signal);
  const settled = Promise.allSettled([first, queued]);
  await workflow.dispose();
  expect((await settled).map((x) => x.status)).toEqual(['rejected', 'rejected']);
  expect(execute).toHaveBeenCalledTimes(1);
  expect(await projects.available(signal)).toBe(false);
});
