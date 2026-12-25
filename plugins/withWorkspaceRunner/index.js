const fs = require('node:fs/promises');
const path = require('node:path');
const {
  AndroidConfig,
  IOSConfig,
  withInfoPlist,
  withXcodeProject,
  withAppBuildGradle,
  withDangerousMod,
  withGradleProperties,
  withSettingsGradle,
  withStringsXml,
} = require('expo/config-plugins');

const { bundleName, stageIosBase } = require('./ios');

function appendOnce(contents, snippet) {
  return contents.includes(snippet) ? contents : contents.trimEnd() + '\n\n' + snippet + '\n';
}

// A channel is selected while generating the signed native project. A remote catalog cannot
// opt an installed client into a new delivery mechanism.
module.exports = function withWorkspaceRunner(config) {
  const channel = process.env.CHERRY_RUNTIME_CHANNEL;
  if (!channel) return config;
  const pins = JSON.parse(channel);
  config = withInfoPlist(config, (mod) => {
    if (mod.modRequest.introspect) return mod;
    const { projectRoot, platformProjectRoot, projectName } = mod.modRequest;
    const assets = process.env.CHERRY_RUNTIME_ASSETS;
    const bundle = stageIosBase(
      pins,
      assets && path.resolve(projectRoot, assets),
      path.join(platformProjectRoot, projectName),
    );
    mod.modResults.CherryWorkspaceRunner = JSON.stringify({ ...pins, bundle });
    return mod;
  });
  config = withXcodeProject(config, (mod) => {
    const groupName = mod.modRequest.projectName;
    const filepath = path.join(groupName, bundleName);
    if (!mod.modResults.hasFile(filepath)) {
      IOSConfig.XcodeUtils.addResourceFileToGroup({
        filepath,
        groupName,
        project: mod.modResults,
        isBuildFile: true,
        targetUuid: mod.modResults.getFirstTarget().uuid,
      });
    }
    return mod;
  });
  const profile = process.env.EAS_BUILD_PROFILE ?? process.env.PROFILE;
  const play = ['production-google-play', 'production-test-google-play'].includes(profile);
  if (!play && profile !== 'development') return config;
  if (play) config = withPlayDelivery(config);
  config = withGradleProperties(config, (mod) => {
    const key = 'cherry.workspaceEngine';
    mod.modResults = mod.modResults.filter((item) => item.key !== key);
    mod.modResults.push({ type: 'property', key, value: play ? 'play' : 'embedded' });
    return mod;
  });
  return withDangerousMod(config, [
    'android',
    async (mod) => {
      const assets = path.join(mod.modRequest.platformProjectRoot, 'app/src/main/assets');
      await fs.mkdir(assets, { recursive: true });
      await fs.writeFile(path.join(assets, 'workspace-runner.json'), channel);
      return mod;
    },
  ]);
};

function withPlayDelivery(config) {
  config = withSettingsGradle(config, (mod) => {
    mod.modResults.contents = appendOnce(
      mod.modResults.contents,
      "include ':workspaceengine'\nproject(':workspaceengine').projectDir = new File(rootDir, '../modules/workspace-runner/play')",
    );
    return mod;
  });
  config = withAppBuildGradle(config, (mod) => {
    mod.modResults.contents = appendOnce(
      mod.modResults.contents,
      "android.dynamicFeatures += [':workspaceengine']",
    );
    return mod;
  });
  return withStringsXml(config, (mod) => {
    mod.modResults = AndroidConfig.Strings.setStringItem(
      [{ $: { name: 'workspace_engine_name', translatable: 'false' }, _: 'Cherry Studio · Linux' }],
      mod.modResults,
    );
    return mod;
  });
}
