/** Operator-installed, immutable local inference assets. No runtime model downloads. */
import { join, resolve } from 'path';

export type ImageAuthenticityDomain = 'general' | 'anime';
export interface ImageAuthenticityModelSpec {
  id: string; revision: string; filename: string; size: number; sha256: string; license: string;
  intercept: number; threshold: number; profile?: ImageAuthenticityDomain; sourceFilename?: string;
}

export const IMAGE_AUTHENTICITY_MODEL = {
  id: 'Thermostatic/community-forensics-frontier-detector-2026-08',
  revision: '16db135220b318d811b207db576d90368980b595',
  filename: 'community_forensics_frontier_fp16.onnx',
  size: 43_778_110,
  sha256: 'd75791ba2fa59146025d342cfaafa9ddeab24af117642a94f752ee4c1619375d',
  license: 'MIT',
  // Publisher calibration, NOT a probability calibrated on QQ or illustrations.
  intercept: -0.7403357915937764,
  threshold: 0.65,
} as const;

/** Threshold chosen on calibration pairs only; held-out results are documented separately. */
export const IMAGE_AUTHENTICITY_ANIME_MODEL = {
  id: 'onnx-community/AI-Anime-Image-Detector-ViT-ONNX',
  revision: '8bf474b0c20e159b36225661c54153af047396e6',
  sourceFilename: 'onnx/model_int8.onnx', filename: 'anime-vit-int8.onnx',
  size: 88_943_600,
  sha256: 'c0b61e3cb4b070c14cc19bcf0a3228b4f88cad89d3f93b90721abd4df7dc4899',
  license: 'Apache-2.0', profile: 'anime', intercept: 0, threshold: 0.65,
} as const satisfies ImageAuthenticityModelSpec;

export const IMAGE_AUTHENTICITY_TRUST = {
  source: 'https://raw.githubusercontent.com/c2pa-org/conformance-public/64b3f9c8ebb95d2b73557aea25172d694db67c1e/trust-list/C2PA-TRUST-LIST.pem',
  filename: 'trust.pem', size: 41_050,
  sha256: '148c1c167e98dc909a0d5793d2feee1022aa60fef5c83a0d6b08f67f4446bc37',
} as const;

export const IMAGE_AUTHENTICITY_REQUIREMENTS = [
  'onnxruntime==1.31.1', 'pillow==13.0.0', 'c2pa-python==0.38.0', 'numpy==2.5.4',
  'certifi==2026.10.23', 'cffi==2.1.1', 'charset-normalizer==3.5.2', 'cryptography==50.0.2',
  'flatbuffers==25.12.19', 'idna==3.20', 'packaging==26.3', 'protobuf==7.36.2',
  'pycparser==3.12', 'requests==2.34.2', 'toml==0.10.2', 'urllib3==2.8.0',
] as const;

export function imageAuthenticityPaths(dataDir: string) {
  const root = resolve(dataDir, 'image-authenticity');
  return { root, python: join(root, 'venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'),
    model: join(root, IMAGE_AUTHENTICITY_MODEL.filename), trust: join(root, IMAGE_AUTHENTICITY_TRUST.filename),
    animeModel: join(root, IMAGE_AUTHENTICITY_ANIME_MODEL.filename),
    manifest: join(root, 'runtime.json') };
}
