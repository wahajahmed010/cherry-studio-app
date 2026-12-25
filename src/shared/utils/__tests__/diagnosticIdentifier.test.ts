import providerModels from '@cherrystudio/provider-registry/data/provider-models.json';

import { diagnosticIdentifier, diagnosticModelIdentifier } from '../diagnosticIdentifier';

describe('diagnosticIdentifier & diagnosticModelIdentifier', () => {
  it('keeps diagnosticIdentifier strict while admitting all built-in provider apiModelIds via diagnosticModelIdentifier', () => {
    const overrides = providerModels.overrides.filter((override) => override.apiModelId);
    expect(overrides.length).toBeGreaterThan(1000);
    for (const override of overrides) {
      expect(diagnosticModelIdentifier(override.apiModelId)).toBe(override.apiModelId);
    }

    // Standard diagnosticIdentifier remains strict for non-model fields.
    expect(diagnosticIdentifier('claude-haiku-4-5@20251001')).toBeUndefined();
    expect(diagnosticIdentifier('deepseek/deepseek-v3.2(free)')).toBeUndefined();
    expect(diagnosticIdentifier('/maas/deepseek-ai/DeepSeek-V3.2')).toBeUndefined();
    expect(diagnosticIdentifier('~anthropic/claude-haiku-latest')).toBeUndefined();
    expect(diagnosticIdentifier('claude-opus-4-6[1m]')).toBeUndefined();
  });

  it.each([
    'alice@example.com',
    'user@corp',
    '/Users/alice/notes.md',
    '/var/mobile/secret',
    '~/Documents/secret.pdf',
    '~alice/Documents/secret.pdf',
    '~root/.ssh/id_rsa',
    '/maas/x/../../etc/passwd',
    'a/../b',
    'C:/Users/alice/secret.txt',
    'https://private.internal/model',
    'sk-live-secret(free)',
    'Bearer token',
    'model with spaces',
    'x'.repeat(161),
  ])('rejects private or unsafe model identifier %s', (value) => {
    expect(diagnosticModelIdentifier(value)).toBeUndefined();
  });
});
