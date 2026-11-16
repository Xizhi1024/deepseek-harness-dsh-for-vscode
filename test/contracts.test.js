'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const manifest = require('../package.json');
const { CONTAINER_ID, VIEW_ID } = require('../src/types');
const { FEATURE_CATALOG } = require('../src/extension');
const { METHODS_V3 } = require('../src/protocol/ch1');

test('published sidebar and Webview IDs remain stable across manifest and runtime', () => {
  assert.strictEqual(CONTAINER_ID, 'dsh-sidebar');
  assert.strictEqual(VIEW_ID, 'dsh.webview');

  const containers = manifest.contributes.viewsContainers.secondarySidebar;
  assert.deepStrictEqual(containers.map((entry) => entry.id), [CONTAINER_ID]);
  assert.ok(Object.hasOwn(manifest.contributes.views, CONTAINER_ID));
  assert.deepStrictEqual(
    manifest.contributes.views[CONTAINER_ID].map((entry) => entry.id),
    [VIEW_ID]
  );
  assert.ok(manifest.activationEvents.includes(`onView:${VIEW_ID}`));
  assert.ok(!manifest.activationEvents.includes('onView:dsh.changes'), 'the changes view was cut in 2.0.0');
  assert.ok(manifest.activationEvents.includes('onCommand:dsh.addFileToThread'));
  assert.ok(manifest.activationEvents.includes('onCommand:dsh.ctrlIEdit'));
});

test('editor title exposes one persistent icon and DSH view title exposes only the gated instance entry', () => {
  const menus = manifest.contributes.menus;
  assert.deepStrictEqual(menus['editor/title'], [
    {
      command: 'dsh.focusSidebar',
      group: 'navigation@40'
    }
  ]);
  assert.deepStrictEqual(menus['view/title'], [{
    command: 'dsh.newInstance',
    when: 'config.dsh.multiInstance.entry && view == dsh.webview',
    group: 'navigation@10'
  }]);
  assert.deepStrictEqual(menus['editor/context'], [{
    command: 'dsh.addFileToThread',
    group: 'dsh@1',
    when: 'resourceScheme == file'
  }, {
    command: 'dsh.addSelectionToThread',
    group: 'dsh@10',
    when: 'editorHasSelection && resourceScheme == file'
  }]);
  assert.deepStrictEqual(menus['explorer/context'], [{
    command: 'dsh.addFileToThread',
    group: 'dsh@1',
    when: '!explorerResourceIsFolder && resourceScheme == file'
  }, {
    command: 'dsh.addFolderToThread',
    group: 'dsh@2',
    when: 'explorerResourceIsFolder && resourceScheme == file'
  }]);
});

test('cut commands stay out of the palette (subtraction contract)', () => {
  const commandIds = new Set(manifest.contributes.commands.map((entry) => entry.command));
  for (const command of [
    'dsh.capabilities',
    'dsh.diagnose',
    'dsh.onboarding',
    'dsh.mcp.refresh',
    'dsh.mcp.forgetConsent',
    'dsh.fim.setApiKey',
    'dsh.changes.openDiff',
    'dsh.changes.accept',
    'dsh.changes.undo',
    'dsh.changes.refresh',
    'dsh.changes.focus',
    'dsh.changes.toggleScope'
  ]) {
    assert.ok(!commandIds.has(command), command + ' was cut and must not be contributed');
  }
});

test('extension-host smoke expectations cover every contributed command id', () => {
  const contributed = manifest.contributes.commands.map((entry) => entry.command).sort();
  const smokeExpected = [
    'dsh.addActiveFile',
    'dsh.addActiveSelection',
    'dsh.addFileToThread',
    'dsh.addFolderToThread',
    'dsh.addProblems',
    'dsh.addSelectionToThread',
    'dsh.cleanupOrphans',
    'dsh.ctrlIEdit',
    'dsh.ctrlKEdit',
    'dsh.focusSidebar',
    'dsh.newInstance',
    'dsh.newSession',
    'dsh.openInBrowser',
    'dsh.openSessionHistory',
    'dsh.restartClean',
    'dsh.restartServer',
    'dsh.stopServer',
    'dsh.switchSession',
  ].sort();
  assert.deepStrictEqual(smokeExpected, contributed);
  const commandOrder = manifest.contributes.commands.map((entry) => entry.command);
  assert.ok(
    commandOrder.indexOf('dsh.ctrlIEdit') >= 0 && commandOrder.indexOf('dsh.ctrlKEdit') >= 0
      && commandOrder.indexOf('dsh.ctrlIEdit') < commandOrder.indexOf('dsh.ctrlKEdit'),
    'dsh.ctrlIEdit must be contributed before dsh.ctrlKEdit'
  );
  assert.ok(
    commandOrder.indexOf('dsh.openSessionHistory') === commandOrder.indexOf('dsh.switchSession') + 1,
    'dsh.openSessionHistory must be contributed immediately after dsh.switchSession'
  );
});

test('dsh.features.* configuration keys mirror the featureRegistry catalog (L1/L2 present, L0 has none)', () => {
  const properties = manifest.contributes.configuration.properties;
  const featureConfigIds = Object.keys(properties)
    .filter((key) => key.startsWith('dsh.features.'))
    .map((key) => key.slice('dsh.features.'.length))
    .sort();
  const registeredL1L2 = FEATURE_CATALOG
    .filter((feature) => feature.layer !== 'L0')
    .map((feature) => feature.id)
    .sort();
  assert.deepStrictEqual(
    featureConfigIds,
    registeredL1L2,
    'every L1/L2 registry feature must have exactly one dsh.features.* contributes key'
  );

  for (const feature of FEATURE_CATALOG) {
    if (feature.layer === 'L0') {
      assert.ok(
        !Object.hasOwn(properties, 'dsh.features.' + feature.id),
        'L0 feature ' + feature.id + ' must not expose a dsh.features.* switch'
      );
      continue;
    }
    const entry = properties['dsh.features.' + feature.id];
    assert.ok(entry, 'L1/L2 feature ' + feature.id + ' must have a contributes key');
    assert.strictEqual(entry.type, 'boolean', feature.id + ' must be a boolean switch');
    assert.strictEqual(entry.default, feature.defaultEnabled, feature.id + ' default must match defaultEnabled');
  }
  assert.strictEqual(properties['dsh.features.ctrl-i'].scope, 'machine', 'ctrl-i must be machine-scoped');
});

test('CH1 v3 method table freezes the single editor-open method', () => {
  assert.deepStrictEqual(METHODS_V3, ['vscode/editor/open']);
});

test('subtraction: language-model chat provider contribution and routing config are gone', () => {
  assert.strictEqual(manifest.contributes.languageModelChatProviders, undefined);
  assert.ok(!manifest.activationEvents.includes('onLanguageModelChatProvider:dsh'));
  const properties = manifest.contributes.configuration.properties;
  assert.ok(!Object.hasOwn(properties, 'dsh.lm.route'), 'dsh.lm.route was cut');
  assert.ok(!Object.hasOwn(properties, 'dsh.features.lm-route'), 'dsh.features.lm-route was cut');
});

test('subtraction: chat participant contribution and FIM config are gone', () => {
  assert.strictEqual(manifest.contributes.chatParticipants, undefined);
  assert.ok(!manifest.activationEvents.includes('onChatParticipant:dsh'));
  assert.ok(manifest.activationEvents.includes('onCommand:dsh.openSessionHistory'));

  const properties = manifest.contributes.configuration.properties;
  assert.ok(!Object.hasOwn(properties, 'dsh.features.chat-participant'), 'chat-participant switch was cut');
  assert.ok(!Object.hasOwn(properties, 'dsh.features.tab-completion'), 'tab-completion switch was cut');
  assert.ok(!Object.hasOwn(properties, 'dsh.fim.model'), 'dsh.fim.model was cut');
  assert.ok(!Object.hasOwn(properties, 'dsh.fim.baseUrl'), 'dsh.fim.baseUrl was cut');
});
