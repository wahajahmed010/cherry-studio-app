# Workspace runner

Cherry's optional Expo binding for [downloadable workspace plugins](../../src/backend/services/runtimePlugins/README.md).
Both base modules are inert without build-owned metadata. No JS engine, kernel, root image, plugin
catalog, language runtime or dependency archive is vendored here.

## Channel integration

Set `CHERRY_RUNTIME_CHANNEL` to the contents of the producer's `workspace-runner.json` at
native project generation. A development client with a channel gets the separate `.dev.workspace`
suffix. Omitting the variable leaves regular clients unchanged and the entry hidden.

- On iOS 27.2 and later, JavaScriptCore reads the host, kernel and root filesystem from
  `CherryWorkspace.bundle` in the app. The plugin also includes each approved catalog. Set
  `CHERRY_RUNTIME_ASSETS` to the staged output root available to the native build worker.
  Each catalog pin and all its Linux objects must be present under their release tags. Prebuild
  validates their digests, checks host approval, and copies each unique object once. It writes
  the default Linux version and included digests to the signed `CherryWorkspaceRunner` property.
  A missing or damaged bundled object fails closed. Updating it requires an app build.
- The `development-workspace`, `production-test-google-play` and `production-google-play` Android
  profiles place the pins in the base app and build the on-demand `workspaceengine` feature.
  The feature owns Javet and V8. A confirmed install requests the feature when missing. Opening the list, probing an
  existing install or executing a project cannot request a split. The host requires API 37
  or newer and arm64. Standalone APK builds have no engine provider.
- The JSON object supplies numeric `protocol` (1), guest `architecture`, numeric `kernelAbi`,
  `hosts` (approved host script SHA-256 digests) and `catalogs` (current catalog first, then
  accepted older pins). Each catalog pin follows the
  [runtime manifest](../../src/backend/services/runtimePlugins/catalog/manifest.ts) asset schema.
  The app supplies the channel identity, private root and fingerprint. Catalog or project files
  cannot add trusted host scripts. Never publish local validation pins.

## Offline session lifetime

iOS (JavaScriptCore) and Android (V8) start their workers on demand. Each can retain one
successfully committed offline kernel on its owning thread, sleeping between calls. File
handles are reopened and verified for each command. Leaving a chat does not end the session.
Switching storage generations releases it. After process death the next approved command
boots from disk.

On iOS a memory warning releases the idle context or schedules its release after the current
command. Android also checks system memory after each eligible command and on background
memory callbacks. Backgrounding alone does not force a reboot. Neither worker runs a guest
timer loop between commands.

Use an updated host from the producer below and sign its new digest into the channel to enable
reuse. Older pinned host scripts still run one command per instance. They cannot opt in through
a project or an over-the-air change.

## Runner inputs

[Branch and test builds](../../docs/guides/local-builds.md#workspace-development-builds)
and [native releases](../../docs/guides/cloud-releases.md#workspace-runtime) use the
[same preparatory action](../../.github/actions/prepare-workspace/action.yml). They run
`scripts/prepareRuntimeBuild.ts` from the selected source tree before EAS starts.
It calls the host producer and uses the same staging code as the manual commands below.
The action passes `CHERRY_RUNTIME_CHANNEL` and `CHERRY_RUNTIME_ASSETS` into the build step.
Only the iOS build needs the asset directory.

Configure the Mac Studio once with an approved input archive. Its SHA-256 identifies the reviewed
toolchain and Linux inputs independently of the branch being built. Start from the extracted
tools and recipe below. The tar root contains these directories.

- `tools/` contains `unkernel/`, `fast-text-encoding/`, `web-streams-polyfill/` and `esbuild/`.
  Include a working, executable `esbuild/bin/esbuild` for the runner architecture.
- `input/` contains `recipe.json`, the root image and the declared Alpine packages. Give the
  recipe a plugin tag prefix such as `cherry-runtime`. Reserve `host.js` and `kernel.wasm`
  for generated outputs. Do not include either output in the recipe directory.
- Optional `retained/` contains the previous `workspace-runner.json` and the catalog and Linux
  objects under every tag it still accepts. Supply this history for channels with pinned projects.
  Retiring a previous version requires a migration plan. Keep downloadable packages on the mirrors.

After reviewing the source files, run the following from the input archive root on the Mac.
Use `COPYFILE_DISABLE=1` to exclude macOS extended attributes. Keep credentials outside this tree.

```sh
cache="${XDG_CACHE_HOME:-$HOME/.cache}/cherry-studio-app/runtime-inputs"
mkdir -p "$cache"
tmp="$(mktemp "$cache/inputs.XXXXXX")"
set -- tools input
if test -d retained; then set -- "$@" retained; fi
COPYFILE_DISABLE=1 tar -cf "$tmp" "$@"
digest="$(shasum -a 256 "$tmp" | awk '{print $1}')"
mv "$tmp" "$cache/$digest.tar"
echo "$digest"
```

The runner copies the selected archive into a private job directory, checks the digest before
extraction, then runs the checked-out host producer. Each generated tag combines the recipe prefix
with a digest of the approved input pin and generated host bytes. Retries with identical inputs
and host bytes yield the same paths. A changed host gets a new path. The channel places the new
catalog first and keeps compatible older pins. Invalid inputs or incomplete history stop the job.
Only the current tag directory is distributable. The runner removes its extracted tools and input
copy before passing the channel to the native build.

## Authenticated host artifact

The producer works outside Metro and the app dependency graph. Use reviewed, extracted
packages under `$TOOLS`, named `unkernel` (tested input `0.3.0-261211-8c60aa6`),
`fast-text-encoding` (1.0.6), `web-streams-polyfill` (4.2.0) and `esbuild` (0.27.0,
with a working platform binary). The SDK's web entry and its own uncompressed sparse
disk seed are bundled with the guest bridge. The matching Wasm kernel stays separate.

Prepare `$INPUT/recipe.json` with a `tag` and `releases` following the
[manifest schema](../../src/backend/services/runtimePlugins/catalog/manifest.ts).
In the recipe, replace each asset object with its single local filename. Use `host.js` and
`kernel.wasm` for the generated inputs. Supply an approved Alpine root image and the full
set of signed Alpine `.apk` packages for each tool, including transitive dependencies for
the guest ABI. Reference shared inputs by the same filename. Keep exact Linux requirements
and executable checks such as `[["node","-v"],["npm","-v"]]`. User project dependencies
are resolved separately at install time.

```sh
node --experimental-wasm-jspi scripts/bundleRuntimeHost.mjs "$TOOLS" "$INPUT"
pnpm exec tsx scripts/stageRuntimePlugins.ts "$INPUT" "$OUTPUT"
export CHERRY_RUNTIME_CHANNEL="$(cat "$OUTPUT/workspace-runner.json")"
export CHERRY_RUNTIME_ASSETS="$OUTPUT" # iOS build worker
```

Only the contents of `$OUTPUT/<tag>/` are candidate release attachments for the built-in
mirrors. The producer writes local files only. Review the host, licenses, version pins and
catalog digest before signing a client. Keep prior host and catalog pins for projects the
channel still supports. For iOS, stage their catalog and Linux objects in the same output root.
Use an absolute path for local EAS or a project-relative directory inside the build archive.
The native app includes no Node, Python or project packages. The first approved Linux operation
creates a private writable image and runs offline checks. An app upgrade reuses existing images
and project journals. Retiring a pin requires explicit migration of its projects first.

For isolated development validation, serve the staged files locally at
`http://127.0.0.1:18867/CherryHQ/cherry-studio-app/releases/download/<tag>/<name>` and
start the development client bundler with `EXPO_PUBLIC_RUNTIME_FIXTURE=1`. On an Android
emulator, reverse this port and install the debug app bundle via bundletool with
[local testing](https://developer.android.com/guide/playcore/feature-delivery/on-demand).
This exercises the split installation API locally. Verify real Play delivery separately.

The host receives file handles by name. Only package installation uses the socket bridge and
the selected service in `registries.json`. The guest terminates TLS. A package that needs another
download host or an incompatible native binary can fail. No project setting can change the
built-in routing list. Keep the release host's copy aligned with the selecting client.

## Before enabling a channel

Verify distribution rights, signing, asset delivery, cancellation, storage pressure, crash
recovery and physical-device memory. The project journal currently grows with changes.
A project can only reopen against its original system digest. Project migration, journal compaction and live store delivery remain separate release work.
