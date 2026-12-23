import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ManifestError, validateManifest, verifyManifest } from '../src/manifest.js';

interface ValidVector {
  name: string;
  manifest: Record<string, unknown>;
}

interface InvalidVector {
  name: string;
  field: string;
  expectedError: string;
  stage?: 'validate' | 'verify';
  manifest: unknown;
}

interface ManifestVectors {
  valid: ValidVector[];
  invalid: InvalidVector[];
}

const VECTORS = JSON.parse(
  readFileSync(join(import.meta.dirname, 'fixtures', 'manifest.validation-vectors.json'), 'utf8'),
) as ManifestVectors;

const JSON_SCHEMA = JSON.parse(
  readFileSync(
    join(import.meta.dirname, '..', 'schemas', 'distribution-manifest.schema.json'),
    'utf8',
  ),
);
const manifestSchema = z.fromJSONSchema(JSON_SCHEMA);

describe('manifest validation fixture vectors (#104)', () => {
  it('fixture has unique named valid and invalid vectors', () => {
    expect(VECTORS.valid.length).toBeGreaterThan(0);
    expect(VECTORS.invalid.length).toBeGreaterThan(0);
    const names = [...VECTORS.valid, ...VECTORS.invalid].map((vector) => vector.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it.each(VECTORS.valid.map((vector) => [vector.name, vector] as const))(
    'accepts valid vector %s through schema, validation, and Merkle verification',
    (_name, vector) => {
      expect(manifestSchema.safeParse(vector.manifest).success).toBe(true);
      const manifest = validateManifest(vector.manifest, { source: `${vector.name}.json` });
      expect(manifest).toEqual(vector.manifest);
      const verification = verifyManifest(vector.manifest, {
        source: `${vector.name}.json`,
      });
      expect(verification.computedRoot).toBe(manifest.merkleRoot.toLowerCase());
    },
  );

  const structuralInvalid = VECTORS.invalid.filter(
    (vector) => (vector.stage ?? 'validate') === 'validate',
  );
  it.each(structuralInvalid.map((vector) => [vector.name, vector] as const))(
    'rejects invalid vector %s in the schema and validateManifest with the failing field',
    (_name, vector) => {
      expect(manifestSchema.safeParse(vector.manifest).success).toBe(false);
      try {
        validateManifest(vector.manifest, { source: `${vector.name}.json` });
        expect.unreachable(`vector ${vector.name} must be rejected`);
      } catch (err) {
        expect(err).toBeInstanceOf(ManifestError);
        const message = (err as Error).message;
        expect(message).toContain(vector.field);
        expect(message).toMatch(new RegExp(vector.expectedError.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
        expect(message).toContain(`${vector.name}.json`);
        expect(message).toMatch(/repair|restore/);
      }
    },
  );

  const verifyInvalid = VECTORS.invalid.filter((vector) => vector.stage === 'verify');
  it.each(verifyInvalid.map((vector) => [vector.name, vector] as const))(
    'accepts the shape of verify-stage vector %s but rejects it during root verification',
    (_name, vector) => {
      expect(manifestSchema.safeParse(vector.manifest).success).toBe(true);
      expect(() => validateManifest(vector.manifest, { source: `${vector.name}.json` })).not.toThrow();
      try {
        verifyManifest(vector.manifest, { source: `${vector.name}.json` });
        expect.unreachable(`vector ${vector.name} must fail verification`);
      } catch (err) {
        expect(err).toBeInstanceOf(ManifestError);
        const message = (err as Error).message;
        expect(message).toContain(vector.field);
        expect(message).toMatch(new RegExp(vector.expectedError.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
        expect(message).toContain(`${vector.name}.json`);
      }
    },
  );
});
