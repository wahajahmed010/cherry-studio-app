import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import withWorkspaceRunner from '../../plugins/withWorkspaceRunner';
import { stageIosBase, bundleName } from '../../plugins/withWorkspaceRunner/ios';
import { prepareRuntimeBuild } from '../runtimePlugins/prepare';
import { stageRuntime } from '../runtimePlugins/stage';
import { verifyRuntimePackage } from '../verifyRuntimePackage';

jest.mock('node:child_process', () => ({ execFileSync: jest.fn() }));

const base = { id: 'linux', version: '1' };
const metadata = {
  publisher: 'Example',
  license: 'MIT',
  extraDiskBytes: null,
  checks: [['uname', '-m']],
};
const linux = {
  ...base,
  ...metadata,
  kind: 'linux',
  libc: 'musl',
  protocol: 1,
  kernelAbi: 7,
  architecture: 'aarch64',
  host: 'host.js',
  kernel: 'kernel.wasm',
  rootfs: 'root.erofs',
};
const node = {
  ...metadata,
  kind: 'tool',
  id: 'node',
  version: '2',
  requires: [base],
  packages: ['lib.apk', 'node.apk'],
};
const python = { ...node, id: 'python', packages: ['lib.apk', 'python.apk'] };

describe('runtime plugin channel', () => {
  let input: string;
  let output: string;
  function stage(...releases: unknown[]) {
    writeFileSync(join(input, 'recipe.json'), JSON.stringify({ tag: 'plugins-1', releases }));
    return stageRuntime(input, output);
  }
  beforeEach(() => {
    input = mkdtempSync(join(tmpdir(), 'cherry-runtime-'));
    output = join(input, 'channel');
    for (const file of [
      linux.host,
      linux.kernel,
      linux.rootfs,
      ...node.packages,
      ...python.packages,
    ])
      writeFileSync(join(input, file), file);
  });
  afterEach(() => rmSync(input, { recursive: true, force: true }));

  it('pins the bytes actually staged, shares packages, and keeps build metadata out of the release', () => {
    const channel = stage(linux, node, python);
    const dir = join(output, 'plugins-1');
    expect(readdirSync(dir).sort()).toEqual([
      'catalog.json',
      'host.js',
      'kernel.wasm',
      'lib.apk',
      'node.apk',
      'python.apk',
      'root.erofs',
    ]);
    const manifest = readFileSync(join(dir, 'catalog.json'));
    expect(channel.catalogs).toEqual([
      {
        name: 'catalog.json',
        tag: 'plugins-1',
        bytes: manifest.length,
        sha256: createHash('sha256').update(manifest).digest('hex'),
      },
    ]);
    expect(channel.hosts).toEqual([createHash('sha256').update('host.js').digest('hex')]);
    expect(JSON.parse(readFileSync(join(output, 'workspace-runner.json'), 'utf8'))).toEqual(
      channel,
    );
    expect(() => stage(linux)).toThrow();
    expect(readFileSync(join(dir, 'catalog.json'))).toEqual(manifest);
  });
  it('embeds authenticated iOS bases and both catalogs, sharing identical binaries and excluding tool packages', () => {
    const previous = stage(linux, node);
    const next = join(input, 'new-channel');
    writeFileSync(
      join(input, 'recipe.json'),
      JSON.stringify({ tag: 'plugins-2', releases: [{ ...linux, version: '2' }] }),
    );
    const current = stageRuntime(input, next);
    const combined = { ...current, catalogs: [...current.catalogs, ...previous.catalogs] };
    const project = join(input, 'ios');
    const folder = join(project, bundleName);
    // Keep both approved releases under the same build input directory.
    renameSync(join(next, 'plugins-2'), join(output, 'plugins-2'));
    const bundle = stageIosBase(combined, output, project);
    expect(bundle.version).toBe('2');
    expect(bundle.digests).toHaveLength(5);
    expect(readdirSync(folder).sort()).toEqual([...bundle.digests].sort());
    const script = previous.hosts[0]!;
    expect(readFileSync(join(folder, script), 'utf8')).toBe('host.js');
    expect(bundle.digests).toContain(previous.catalogs[0]!.sha256);
    stageIosBase(current, output, project);
    expect(readdirSync(folder)).toHaveLength(4);
    writeFileSync(join(output, 'plugins-2', 'host.js'), 'host.JS');
    expect(() => stageIosBase(current, output, project)).toThrow('integrity');
    expect(() => stageIosBase({ ...current, hosts: [] }, output, project)).toThrow('Incompatible');
    expect(() => stageIosBase(current, '', project)).toThrow('Missing');
  });

  describe('native project configuration', () => {
    const original = process.env;
    afterEach(() => {
      process.env = original;
    });

    it.each([
      ['development', 'embedded'],
      ['production-google-play', 'play'],
      ['production-test-google-play', 'play'],
    ])('binds the %s engine to the approved Android channel', async (profile, engine) => {
      const json = JSON.stringify(stage(linux));
      process.env = { ...original, EAS_BUILD_PROFILE: profile, CHERRY_RUNTIME_CHANNEL: json };
      // Exercise the registered Expo mods on a synthetic project without invoking prebuild.
      const { android } = withWorkspaceRunner({}).mods;
      const modRequest = { platformProjectRoot: input };
      const properties = await android.gradleProperties({ modRequest, modResults: [] });
      expect(properties.modResults).toContainEqual({
        type: 'property',
        key: 'cherry.workspaceEngine',
        value: engine,
      });
      if (engine === 'play') {
        const gradle = await android.appBuildGradle({ modRequest, modResults: { contents: '' } });
        expect(gradle.modResults.contents).toContain(
          "android.dynamicFeatures += [':workspaceengine']",
        );
      } else {
        expect(android.settingsGradle).toBeUndefined();
        expect(android.appBuildGradle).toBeUndefined();
        expect(android.strings).toBeUndefined();
      }
      await android.dangerous({ modRequest });
      expect(readFileSync(join(input, 'app/src/main/assets/workspace-runner.json'), 'utf8')).toBe(
        json,
      );
    });

    it('stages the approved iOS base under the standard development profile', async () => {
      const channel = stage(linux);
      process.env = {
        ...original,
        EAS_BUILD_PROFILE: 'development',
        CHERRY_RUNTIME_CHANNEL: JSON.stringify(channel),
        CHERRY_RUNTIME_ASSETS: output,
      };
      const { ios } = withWorkspaceRunner({}).mods;
      const modRequest = { projectRoot: input, platformProjectRoot: input, projectName: 'Cherry' };
      const plist = await ios.infoPlist({ modRequest, modResults: {} });
      const { bundle, ...iosChannel } = JSON.parse(plist.modResults.CherryWorkspaceRunner);
      expect(iosChannel).toEqual(channel);
      expect(bundle.version).toBe(linux.version);
    });

    it('leaves unconfigured clients and standalone production APKs without a delivery provider', () => {
      process.env = { ...original, EAS_BUILD_PROFILE: 'development', CHERRY_RUNTIME_CHANNEL: '' };
      expect(withWorkspaceRunner({}).mods).toBeUndefined();
      process.env.CHERRY_RUNTIME_CHANNEL = JSON.stringify(stage(linux));
      for (const profile of ['production', 'production-test', 'production-domestic-stores']) {
        process.env.EAS_BUILD_PROFILE = profile;
        expect(withWorkspaceRunner({}).mods.android).toBeUndefined();
      }
    });
  });

  describe('native package verification', () => {
    function mockArchive(entries: Map<string, Buffer>) {
      jest
        .mocked(execFileSync)
        .mockReset()
        .mockImplementation((command, args, options) => {
          if (!Array.isArray(args)) throw new Error('Missing archive path');
          if (command === '/usr/bin/plutil') return String(options?.input);
          if (args[0] === '-Z1') return [...entries.keys()].join('\n');
          const bytes = entries.get(args[2]);
          if (!bytes) throw new Error('Missing entry ' + args[2]);
          return Buffer.from(bytes);
        });
    }

    it.each(['apk', 'aab'])('requires the correct arm64 engine and channel in the %s', (format) => {
      const channel = stage(linux);
      const env: NodeJS.ProcessEnv = {
        NODE_ENV: 'test',
        CHERRY_RUNTIME_CHANNEL: JSON.stringify(channel),
      };
      const split = format === 'aab';
      const pins = split ? 'base/assets/workspace-runner.json' : 'assets/workspace-runner.json';
      const manifest = 'workspaceengine/manifest/AndroidManifest.xml';
      const lib = 'lib/arm64-v8a/libjavet-v8-android.v.6.0.5.so';
      const engine = split ? 'workspaceengine/' + lib : lib;
      const misplaced = split ? 'base/' + lib : 'workspaceengine/' + lib;
      const entries = new Map<string, Buffer>();
      mockArchive(entries);
      const verify = () => verifyRuntimePackage('test.' + format, env);
      if (split) {
        expect(verify).toThrow('split');
        entries.set(manifest, Buffer.from('manifest'));
      }
      expect(verify).toThrow('arm64');
      entries.set(misplaced, Buffer.from('wrong location'));
      expect(verify).toThrow('arm64');
      entries.set(engine, Buffer.from('engine'));
      expect(verify).toThrow('arm64');
      entries.delete(misplaced);
      expect(verify).toThrow('Missing entry');
      entries.set(pins, readFileSync(join(output, 'workspace-runner.json')));
      verify();
      entries.set(pins, Buffer.from(JSON.stringify({ ...channel, hosts: [] })));
      expect(verify).toThrow('channel mismatch');
    });

    it('compares the IPA plist and every embedded object against the approved input bytes', () => {
      const channel = stage(linux, node);
      const env: NodeJS.ProcessEnv = {
        NODE_ENV: 'test',
        CHERRY_RUNTIME_CHANNEL: JSON.stringify(channel),
        CHERRY_RUNTIME_ASSETS: output,
      };
      const ios = join(input, 'ios');
      const bundle = stageIosBase(channel, output, ios);
      const info = 'Payload/Cherry.app/Info.plist';
      const entries = new Map([
        [
          info,
          Buffer.from(
            JSON.stringify({ CherryWorkspaceRunner: JSON.stringify({ ...channel, bundle }) }),
          ),
        ],
      ]);
      for (const digest of bundle.digests)
        entries.set(
          'Payload/Cherry.app/' + bundleName + '/' + digest,
          readFileSync(join(ios, bundleName, digest)),
        );
      mockArchive(entries);
      const verify = () => verifyRuntimePackage('test.ipa', env);
      verify();
      const host = 'Payload/Cherry.app/' + bundleName + '/' + channel.hosts[0];
      entries.set(host, Buffer.from('host.JS'));
      expect(verify).toThrow('resource mismatch');
      entries.delete(host);
      expect(verify).toThrow('Missing entry');
      entries.set(
        info,
        Buffer.from(JSON.stringify({ CherryWorkspaceRunner: JSON.stringify(channel) })),
      );
      expect(verify).toThrow('channel mismatch');
    });
  });

  describe('native runner preparation', () => {
    const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
    const pin = sha('approved inputs');
    let host: string;
    let recipe: typeof linux;
    let temporary: string;
    const prepare = () => prepareRuntimeBuild(input, pin, temporary);

    beforeEach(() => {
      host = 'synthetic runtime A';
      recipe = linux;
      temporary = join(input, 'jobs');
      mkdirSync(temporary);
      writeFileSync(join(input, pin + '.tar'), 'approved inputs');
      // No bundler, native compiler or network. Exercise the exact file boundary of both subprocesses.
      jest
        .mocked(execFileSync)
        .mockReset()
        .mockImplementation((command, args) => {
          if (!Array.isArray(args)) throw new Error('Missing arguments');
          if (command === '/usr/bin/tar') {
            const payload = args.at(-1);
            const directory = join(payload, 'input');
            mkdirSync(directory);
            writeFileSync(
              join(directory, 'recipe.json'),
              JSON.stringify({ tag: 'cherry-runtime', releases: [recipe, node] }),
            );
            for (const name of [linux.rootfs, ...node.packages])
              writeFileSync(join(directory, name), name);
            if (existsSync(output)) cpSync(output, join(payload, 'retained'), { recursive: true });
          } else {
            expect(command).toBe(process.execPath);
            expect(args[1]).toMatch(/scripts\/bundleRuntimeHost\.mjs$/);
            const directory = args.at(-1);
            writeFileSync(join(directory, linux.host), host, { flag: 'wx' });
            writeFileSync(join(directory, linux.kernel), 'synthetic kernel', { flag: 'wx' });
          }
          return Buffer.alloc(0);
        });
    });

    it('binds both platforms to the generated bytes, with stable retries and a fresh tag after guest edits', async () => {
      const first = await prepare();
      const retry = await prepare();
      expect(retry.channel).toEqual(first.channel);
      expect(retry.assets).not.toBe(first.assets);
      host = 'synthetic runtime B';
      const { channel, assets, catalog } = await prepare();
      expect(catalog.tag).not.toBe(first.catalog.tag);
      const attachments = join(assets, catalog.tag);
      const bytes = readFileSync(join(attachments, 'catalog.json'));
      expect(catalog).toMatchObject({ sha256: sha(bytes), bytes: bytes.length });
      const release = JSON.parse(bytes.toString()).releases[0];
      expect(release.host).toEqual({
        name: 'host.js',
        bytes: host.length,
        sha256: sha(host),
        tag: catalog.tag,
      });
      expect(release.kernel.sha256).toBe(sha('synthetic kernel'));
      expect(channel.hosts).toEqual([sha(host)]);
      expect(JSON.parse(readFileSync(join(assets, 'workspace-runner.json'), 'utf8'))).toEqual(
        channel,
      );
      expect(readdirSync(attachments).sort()).toEqual(
        ['catalog.json', linux.host, linux.kernel, ...node.packages, linux.rootfs].sort(),
      );
      const bundle = stageIosBase(channel, assets, join(input, 'ios'));
      expect(bundle.digests).toContain(sha(host));
      expect(bundle.digests).not.toContain(sha('node.apk'));
      expect(readdirSync(join(assets, '..'))).toEqual(['assets']);
    });

    it('keeps approved older projects readable and rejects damaged or incompatible history', async () => {
      const previous = stage(linux, node);
      const { channel, assets, catalog } = await prepare();
      expect(channel.catalogs).toEqual([catalog, ...previous.catalogs]);
      expect(channel.hosts).toEqual([sha(host), ...previous.hosts]);
      expect(stageIosBase(channel, assets, join(input, 'ios')).digests).toContain(
        previous.hosts[0],
      );
      recipe = { ...linux, kernelAbi: 8 };
      await expect(prepare()).rejects.toThrow('incompatible');
      writeFileSync(join(output, 'plugins-1', 'host.js'), 'damaged');
      await expect(prepare()).rejects.toThrow('integrity');
      expect(readdirSync(temporary)).toHaveLength(1);
    });

    it('rejects missing, unapproved and altered inputs before extraction or execution', async () => {
      await expect(prepareRuntimeBuild(input, '', temporary)).rejects.toThrow('SHA256');
      await expect(prepareRuntimeBuild(input, sha('absent'), temporary)).rejects.toThrow();
      writeFileSync(join(input, pin + '.tar'), 'tampered');
      await expect(prepare()).rejects.toThrow('integrity');
      expect(execFileSync).not.toHaveBeenCalled();
      expect(readdirSync(temporary)).toEqual([]);
    });

    it('never signs a recipe that bypasses the generated host or a partially failed producer', async () => {
      recipe = { ...linux, host: linux.rootfs };
      await expect(prepare()).rejects.toThrow('generated Linux');
      jest.mocked(execFileSync).mockImplementationOnce(() => {
        throw new Error('archive failure');
      });
      await expect(prepare()).rejects.toThrow('archive failure');
      expect(readdirSync(temporary)).toEqual([]);
    });
  });

  it('rejects an unusable dependency and leaves no partial release', () => {
    expect(() => stage(linux, { ...node, requires: [{ ...base, version: 'missing' }] })).toThrow(
      'missing',
    );
    expect(readdirSync(output)).toEqual([]);
  });
  it('rejects paths, reserved names, links and external package sources', () => {
    symlinkSync(join(input, 'host.js'), join(input, 'link.js'));
    for (const host of ['../host.js', 'catalog.json', 'link.js'])
      expect(() => stage({ ...linux, host })).toThrow();
    expect(() => stage(linux, { ...node, packages: ['https://example.com/lib.apk'] })).toThrow();
    expect(existsSync(join(output, 'workspace-runner.json'))).toBe(false);
  });
});
