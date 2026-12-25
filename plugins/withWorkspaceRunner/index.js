const fs = require('node:fs/promises');
const path = require('node:path');
const {
  AndroidConfig,
  withAppBuildGradle,
  withDangerousMod,
  withGradleProperties,
  withSettingsGradle,
  withStringsXml,
} = require('expo/config-plugins');

function appendOnce(contents, snippet) {
  return contents.includes(snippet) ? contents : contents.trimEnd() + '\n\n' + snippet + '\n';
}

// A channel is selected while generating the signed native project. A remote catalog cannot
// opt an installed client into a new delivery mechanism.
module.exports = function withWorkspaceRunner(config) {
  const channel = process.env.CHERRY_RUNTIME_CHANNEL;
  if (
    !channel ||
    !['development-workspace', 'production-google-play'].includes(process.env.EAS_BUILD_PROFILE)
  )
    return config;
  JSON.parse(channel);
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
  config = withGradleProperties(config, (mod) => {
    mod.modResults = mod.modResults.filter((item) => item.key !== 'cherry.workspacePlay');
    mod.modResults.push({ type: 'property', key: 'cherry.workspacePlay', value: 'true' });
    return mod;
  });
  config = withStringsXml(config, (mod) => {
    mod.modResults = AndroidConfig.Strings.setStringItem(
      [{ $: { name: 'workspace_engine_name', translatable: 'false' }, _: 'Cherry Studio · Linux' }],
      mod.modResults,
    );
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
