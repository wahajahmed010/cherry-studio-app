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
  if (extname(path) === '.aab') {
    if (
      !entries.includes('workspaceengine/manifest/AndroidManifest.xml') ||
      !entries.some((name) =>
        /^workspaceengine\/lib\/arm64-v8a\/libjavet-v8-android[^/]*\.so$/.test(name),
      )
    )
      throw new Error('Missing Android workspace engine split or arm64 V8 library');
    const actual = JSON.parse(read('base/assets/workspace-runner.json').toString());
    if (!isDeepStrictEqual(actual, expected)) throw new Error('Android workspace channel mismatch');
    return;
  }
  if (extname(path) !== '.ipa') throw new Error('Expected a workspace AAB or IPA');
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
