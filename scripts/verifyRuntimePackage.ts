import { execFileSync } from 'node:child_process';
import { basename, extname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { bundleName, readWorkspaceBase } from '../plugins/withWorkspaceRunner/ios';

/** Check the packaged resources, after EAS has generated a new native tree in its own workdir. */
export function verifyRuntimePackage(path: string, env: NodeJS.ProcessEnv) {
  if (!env.CHERRY_RUNTIME_CHANNEL) throw new Error('Missing expected workspace channel');
  const expected = JSON.parse(env.CHERRY_RUNTIME_CHANNEL);
  function read(entry: string, maxBuffer = 1024 * 1024) {
    return execFileSync('/usr/bin/unzip', ['-p', path, entry], { maxBuffer });
  }
  const entries = execFileSync('/usr/bin/unzip', ['-Z1', path], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  }).split(/\r?\n/);
  const extension = extname(path);
  if (extension === '.apk' || extension === '.aab') {
    const split = extension === '.aab';
    if (split && !entries.includes('workspaceengine/manifest/AndroidManifest.xml'))
      throw new Error('Missing Android workspace engine split');
    const engines = entries.filter((name) =>
      /(^|\/)lib\/arm64-v8a\/libjavet-v8-android[^/]*\.so$/.test(name),
    );
    const directory = (split ? 'workspaceengine/' : '') + 'lib/arm64-v8a/';
    if (engines.length !== 1 || !engines[0]!.startsWith(directory))
      throw new Error('Expected one Android arm64 V8 library in ' + directory);
    const pins = (split ? 'base/' : '') + 'assets/workspace-runner.json';
    const actual = JSON.parse(read(pins).toString());
    if (!isDeepStrictEqual(actual, expected)) throw new Error('Android workspace channel mismatch');
    return;
  }
  if (extension !== '.ipa') throw new Error('Expected a workspace APK, AAB or IPA');
  const roots = entries.filter((entry) => /^Payload\/[^/]+\.app\/Info\.plist$/.test(entry));
  if (roots.length !== 1) throw new Error('Expected one workspace app in the IPA');
  const plist = execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], {
    input: read(roots[0]!),
    encoding: 'utf8',
  });
  const actual = JSON.parse(JSON.parse(plist).CherryWorkspaceRunner);
  const { version, files } = readWorkspaceBase(expected, env.CHERRY_RUNTIME_ASSETS);
  const bundle = { version, digests: [...files.keys()] };
  if (!isDeepStrictEqual(actual, { ...expected, bundle }))
    throw new Error('iOS workspace channel mismatch');
  const app = roots[0]!.slice(0, -'Info.plist'.length);
  for (const [digest, bytes] of files) {
    if (!read(`${app}${bundleName}/${digest}`, bytes.length).equals(bytes))
      throw new Error('iOS workspace resource mismatch for ' + digest);
  }
}

if (basename(process.argv[1] ?? '') === 'verifyRuntimePackage.ts') {
  verifyRuntimePackage(process.argv[2] ?? '', process.env);
  console.log('Verified packaged workspace runtime');
}
