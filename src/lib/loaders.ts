import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import { KTX2Loader } from 'three/examples/jsm/loaders/KTX2Loader.js';
import * as THREE from 'three';

// Public decoder asset locations (same versions as the bundled three.js examples).
const DRACO_DECODER_PATH = 'https://www.gstatic.com/draco/versioned/decoders/1.5.7/';
const KTX2_TRANSCODER_PATH = 'https://cdn.jsdelivr.net/npm/three@0.186.1/examples/jsm/libs/basis/';

let sharedDracoLoader: DRACOLoader | null = null;
let sharedKtx2Loader: KTX2Loader | null = null;

/**
 * Create a GLTFLoader wired with every decoder this app supports:
 * Meshopt (Tripo), Draco, and KTX2/Basis textures.
 * The renderer is only needed for KTX2 GPU-format detection; when omitted,
 * KTX2 textures fall back to a widely supported format.
 */
export function createConfiguredGLTFLoader(renderer?: THREE.WebGLRenderer | null): GLTFLoader {
  const loader = new GLTFLoader();
  loader.setMeshoptDecoder(MeshoptDecoder);

  if (!sharedDracoLoader) {
    sharedDracoLoader = new DRACOLoader();
    sharedDracoLoader.setDecoderPath(DRACO_DECODER_PATH);
  }
  loader.setDRACOLoader(sharedDracoLoader);

  if (!sharedKtx2Loader) {
    sharedKtx2Loader = new KTX2Loader();
    sharedKtx2Loader.setTranscoderPath(KTX2_TRANSCODER_PATH);
  }
  if (renderer) {
    sharedKtx2Loader.detectSupport(renderer);
  }
  loader.setKTX2Loader(sharedKtx2Loader);

  return loader;
}

/**
 * Turn a raw loader/network error into a user-facing message that names the
 * likely cause (Draco/KTX2 decode trouble, corruption, unsupported format),
 * instead of one generic "failed" line for everything.
 */
export function describeLoadError(err: any): string {
  const msg = String(err?.message || err || '');

  if (/draco/i.test(msg)) {
    return 'Draco圧縮の解凍に失敗しました。ネットワーク接続を確認して再試行してください（デコーダの取得に失敗した可能性があります）。';
  }
  if (/ktx2|basis|transcod/i.test(msg)) {
    return 'KTX2テクスチャの解凍に失敗しました。ネットワーク接続を確認して再試行してください（トランスコーダの取得に失敗した可能性があります）。';
  }
  if (/meshopt/i.test(msg)) {
    return 'Meshopt圧縮の解凍に失敗しました。ファイルが途中で壊れている可能性があります。元のGLBをダウンロードし直してからお試しください。';
  }
  if (/unexpected|invalid|magic|glb|gltf|json|parse|token/i.test(msg)) {
    return 'ファイルの解析に失敗しました。GLBファイルが破損しているか、対応していない形式の可能性があります（.glb / .gltf 以外のファイルは読み込めません）。';
  }
  if (/fetch|network|load/i.test(msg)) {
    return 'データの読み込みに失敗しました。通信環境を確認して再試行してください。';
  }
  return `読み込みに失敗しました: ${msg || '原因不明のエラー'}`;
}
