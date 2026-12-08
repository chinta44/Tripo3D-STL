import React, { useState, useRef, useEffect, useCallback } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { STLExporter } from 'three/examples/jsm/exporters/STLExporter.js';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { createConfiguredGLTFLoader, describeLoadError } from '../lib/loaders';
import { analyzeMeshManifold, computeMeshVolume, type ManifoldReport } from '../lib/meshAnalysis';
import { APP_VERSION } from '../version';
import { 
  Download, 
  Box, 
  Upload, 
  CheckCircle2, 
  AlertTriangle, 
  Printer, 
  RefreshCw, 
  ShieldCheck, 
  Layers, 
  Zap, 
  Sliders, 
  RotateCcw,
  Palette,
  ChevronDown,
  ChevronUp,
  HelpCircle,
  FileCheck2,
  Scale,
  Ruler,
  Eye,
  Sparkles,
  Smartphone
} from 'lucide-react';

interface ModelMetrics {
  name: string;
  triangles: number;
  vertices: number;
  /** Result of the real manifold inspection (null while not yet inspected). */
  manifold: ManifoldReport | null;
  stlSizeMb: number;
  glbSizeMb: number;
  widthMm: number;
  depthMm: number;
  heightMm: number;
  /** Estimated from the mesh's real volume; a rough guide, not an exact value. */
  estimatedWeightGrams: number;
}

// Size guards (items: warn before heavy work, allow cancel)
const MAX_FILE_SIZE_MB = 100;
const MAX_TRIANGLES_FOR_AUTO_EXPORT = 5_000_000;
const FETCH_TIMEOUT_MS = 120_000;

/** Extract a human-readable error message from a proxy error response. */
async function readProxyError(res: Response): Promise<string> {
  const text = await res.text().catch(() => '');
  try {
    const data = JSON.parse(text);
    if (data?.error) return data.error;
  } catch {
    // Not JSON (e.g. a platform error page); fall through to raw text.
  }
  const snippet = text.replace(/\s+/g, ' ').trim().slice(0, 200);
  return `ダウンロードに失敗しました (HTTP ${res.status})${snippet ? `: ${snippet}` : ''}`;
}

/**
 * Download a model through the proxy in Range chunks.
 * Vercel serverless responses are size-capped, so a large GLB (Meshy models
 * are often tens of MB) cannot be relayed in a single response; fetching it
 * in ~3.5MB slices keeps every response well under the platform limit.
 * The Meshy asset CDN sends no CORS headers, so direct browser download
 * from assets.meshy.ai is not an option.
 */
async function downloadViaProxyInChunks(
  modelUrl: string,
  signal: AbortSignal,
  onProgress: (pct: number) => void
): Promise<ArrayBuffer> {
  const CHUNK_BYTES = Math.floor(3.5 * 1024 * 1024);
  const chunks: Uint8Array[] = [];
  let offset = 0;
  let total = 0;
  for (;;) {
    const res = await fetch(`/api/proxy-model?url=${encodeURIComponent(modelUrl)}`, {
      signal,
      headers: { Range: `bytes=${offset}-${offset + CHUNK_BYTES - 1}` },
    });
    if (!res.ok) {
      throw new Error(await readProxyError(res));
    }
    if (res.status === 200) {
      // Upstream ignored the Range header; this body is the whole file.
      const buf = await res.arrayBuffer();
      if (offset === 0) return buf;
      throw new Error('分割ダウンロード中に上流サーバーが範囲指定を受け付けなくなりました。再試行してください。');
    }
    const contentRange = res.headers.get('Content-Range') || '';
    const totalMatch = contentRange.match(/\/(\d+)\s*$/);
    if (totalMatch) total = Number(totalMatch[1]);
    const chunk = new Uint8Array(await res.arrayBuffer());
    if (chunk.byteLength === 0) {
      throw new Error('分割ダウンロード中に空の応答を受け取りました。再試行してください。');
    }
    chunks.push(chunk);
    offset += chunk.byteLength;
    if (total > 0) onProgress(Math.min(99, Math.floor((offset / total) * 100)));
    if (total > 0 && offset >= total) break;
    if (total === 0 && chunk.byteLength < CHUNK_BYTES) break;
  }
  const merged = new Uint8Array(offset);
  let pos = 0;
  for (const chunk of chunks) {
    merged.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return merged.buffer;
}

interface TripoStandaloneAppProps {
  onSwitchToMerge?: () => void;
  onSwitchToMotion?: () => void;
}

export const TripoStandaloneApp: React.FC<TripoStandaloneAppProps> = ({ onSwitchToMerge, onSwitchToMotion }) => {
  // Input URL state
  const [inputUrl, setInputUrl] = useState<string>('');
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [progressText, setProgressText] = useState<string>('');
  const [progressPct, setProgressPct] = useState<number | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [exportErrorMsg, setExportErrorMsg] = useState<string | null>(null);
  const [isExporting, setIsExporting] = useState<boolean>(false);
  const [stlSkipped, setStlSkipped] = useState<boolean>(false);
  const [isDragOver, setIsDragOver] = useState<boolean>(false);

  // Model & Metrics state (No default model loaded)
  const [isModelLoaded, setIsModelLoaded] = useState<boolean>(false);
  const [modelMetrics, setModelMetrics] = useState<ModelMetrics | null>(null);

  // Target print height (mm)
  const [targetHeightMm, setTargetHeightMm] = useState<number>(70);

  // AR display height (cm) for Chrome Scene Viewer (default 20cm)
  const [arHeightCm, setArHeightCm] = useState<number>(20);

  // Sync AR height with 3D print height (mm / 10 = cm)
  const [isArSyncWithPrint, setIsArSyncWithPrint] = useState<boolean>(false);

  // Generated in-memory Blobs for instant 0-second downloads
  const [generatedStlBlob, setGeneratedStlBlob] = useState<Blob | null>(null);
  const [generatedGlbBlob, setGeneratedGlbBlob] = useState<Blob | null>(null);

  // Viewer options
  const [renderMode, setRenderMode] = useState<'clay' | 'wireframe' | 'texture'>('clay');
  const [filamentColor, setFilamentColor] = useState<string>('#10b981'); // Bambu green
  const [showFaq, setShowFaq] = useState<boolean>(false);

  // Three.js refs
  const mountRef = useRef<HTMLDivElement | null>(null);
  const rendererRef = useRef<THREE.WebGLRenderer | null>(null);
  const sceneRef = useRef<THREE.Scene | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);
  const activeMeshGroupRef = useRef<THREE.Group | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const rawParsedSceneRef = useRef<THREE.Group | null>(null);
  const rawModelNameRef = useRef<string>('tripo_model');
  const originalMaterialsMap = useRef<Map<THREE.Mesh, THREE.Material | THREE.Material[]>>(new Map());
  const rawGlbBlobRef = useRef<Blob | null>(null);
  // Fetch cancellation / export scheduling refs
  const fetchAbortRef = useRef<AbortController | null>(null);
  const exportTimerRef = useRef<number | null>(null);
  const pendingExportRef = useRef<{ heightMm: number; arCm: number } | null>(null);
  const skipStlExportRef = useRef<boolean>(false);
  const rawTrianglesRef = useRef<number>(0);

  // Setup Three.js scene
  useEffect(() => {
    if (!mountRef.current) return;
    const container = mountRef.current;
    const width = container.clientWidth || 600;
    const height = 440;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x0a0f1d);
    sceneRef.current = scene;

    // Build Plate Grid (Bambu A1 mini 180x180mm look)
    const grid = new THREE.GridHelper(180, 18, 0x334155, 0x1e293b);
    grid.position.y = 0;
    scene.add(grid);

    // Plate rim
    const plateGeom = new THREE.BoxGeometry(180, 1.5, 180);
    const plateMat = new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.8, metalness: 0.2 });
    const plate = new THREE.Mesh(plateGeom, plateMat);
    plate.position.y = -0.75;
    scene.add(plate);

    // Studio Lights
    const ambLight = new THREE.AmbientLight(0xffffff, 1.4);
    scene.add(ambLight);

    const keyLight = new THREE.DirectionalLight(0xffffff, 2.2);
    keyLight.position.set(60, 120, 80);
    scene.add(keyLight);

    const fillLight = new THREE.DirectionalLight(0x38bdf8, 1.2);
    fillLight.position.set(-60, 40, -60);
    scene.add(fillLight);

    const rimLight = new THREE.DirectionalLight(0xa855f7, 0.8);
    rimLight.position.set(0, -50, -80);
    scene.add(rimLight);

    // Camera
    const camera = new THREE.PerspectiveCamera(40, width / height, 0.1, 1000);
    camera.position.set(0, 55, 150);
    cameraRef.current = camera;

    // Renderer
    const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    renderer.setSize(width, height);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.shadowMap.enabled = true;
    container.innerHTML = '';
    container.appendChild(renderer.domElement);
    rendererRef.current = renderer;

    // Orbit Controls
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.06;
    controls.maxPolarAngle = Math.PI / 2 + 0.05;
    controls.minDistance = 30;
    controls.maxDistance = 350;
    controlsRef.current = controls;

    let animId: number;
    const animate = () => {
      animId = requestAnimationFrame(animate);
      controls.update();
      renderer.render(scene, camera);
    };
    animate();

    // Check if ?url= query parameter exists
    const urlParams = new URLSearchParams(window.location.search);
    const initialQueryUrl = urlParams.get('url');
    if (initialQueryUrl) {
      setInputUrl(initialQueryUrl);
      loadModelFromUrl(initialQueryUrl, 'tripo_model');
    }

    const handleResize = () => {
      if (!container || !renderer) return;
      const w = container.clientWidth;
      camera.aspect = w / height;
      camera.updateProjectionMatrix();
      renderer.setSize(w, height);
    };
    window.addEventListener('resize', handleResize);

    return () => {
      cancelAnimationFrame(animId);
      window.removeEventListener('resize', handleResize);
      renderer.dispose();
    };
  }, []);

  // Update Material styling according to renderMode & filamentColor
  useEffect(() => {
    if (!activeMeshGroupRef.current) return;
    const clayMat = new THREE.MeshStandardMaterial({
      color: new THREE.Color(filamentColor),
      roughness: 0.35,
      metalness: 0.05,
      wireframe: false,
    });

    const wireMat = new THREE.MeshBasicMaterial({
      color: 0x38bdf8,
      wireframe: true,
    });

    activeMeshGroupRef.current.traverse((child) => {
      if ((child as THREE.Mesh).isMesh) {
        const mesh = child as THREE.Mesh;
        if (renderMode === 'clay') {
          mesh.material = clayMat;
        } else if (renderMode === 'wireframe') {
          mesh.material = wireMat;
        } else {
          const orig = originalMaterialsMap.current.get(mesh);
          if (orig) mesh.material = orig;
        }
      }
    });
  }, [renderMode, filamentColor]);

  // Heavy exports (STL + AR GLB + inspection). Runs debounced after slider
  // changes so dragging a slider does not re-generate a ~100MB STL per tick.
  const runExports = useCallback((heightMm: number, targetArCm: number) => {
    const rawScene = rawParsedSceneRef.current;
    const scene = sceneRef.current;
    if (!rawScene || !scene) return;

    const bbox = new THREE.Box3().setFromObject(rawScene);
    const size = new THREE.Vector3();
    bbox.getSize(size);
    const center = new THREE.Vector3();
    bbox.getCenter(center);
    const curHeight = size.y || 1;
    const scale = heightMm / curHeight;

    let totalTris = 0;
    let totalVerts = 0;
    rawScene.traverse((child) => {
      if ((child as THREE.Mesh).isMesh) {
        const mesh = child as THREE.Mesh;
        if (mesh.geometry) {
          const geom = mesh.geometry;
          totalVerts += geom.attributes.position ? geom.attributes.position.count : 0;
          totalTris += geom.index ? geom.index.count / 3 : (geom.attributes.position ? geom.attributes.position.count / 3 : 0);
        }
      }
    });

    const finalWidth = parseFloat((size.x * scale).toFixed(1));
    const finalDepth = parseFloat((size.z * scale).toFixed(1));

    setIsExporting(true);
    setExportErrorMsg(null);
    setProgressText(skipStlExportRef.current ? 'AR用GLBを生成中...' : 'STLを生成中...');

    // Let the progress label paint before the synchronous heavy work starts.
    window.setTimeout(() => {
      const errors: string[] = [];

      // --- Binary STL (millimeters) + manifold inspection + real volume ---
      let stlSize = 0;
      let manifold: ManifoldReport | null = null;
      let estWeight = 0;
      if (!skipStlExportRef.current) {
        try {
          const exportScene = rawScene.clone(true);
          exportScene.scale.set(scale, scale, scale);
          exportScene.position.set(-center.x * scale, -bbox.min.y * scale, -center.z * scale);
          exportScene.updateMatrixWorld(true);

          const exporter = new STLExporter();
          const stlData = exporter.parse(exportScene, { binary: true });
          const blob = new Blob([stlData as BlobPart], { type: 'application/octet-stream' });
          setGeneratedStlBlob(blob);
          stlSize = parseFloat((blob.size / (1024 * 1024)).toFixed(2));

          // Real inspection (never faked): edge usage over the welded mesh.
          manifold = analyzeMeshManifold(exportScene);
          // Weight estimate from the mesh's real volume (mm^3 -> cm^3),
          // PLA density 1.24 g/cm^3 with a walls+infill fill factor.
          // This is a rough guide, not an exact prediction.
          const volumeCm3 = computeMeshVolume(exportScene) / 1000;
          estWeight = parseFloat((volumeCm3 * 1.24 * 0.4).toFixed(1));
        } catch (e: any) {
          console.warn('STL export failed', e);
          setGeneratedStlBlob(null);
          errors.push(`STLの生成に失敗しました（${e?.message || 'メモリ不足の可能性があります'}）。高さを小さくするか、面数の少ないモデルでお試しください。`);
        }
      } else {
        setGeneratedStlBlob(null);
      }

      setModelMetrics({
        name: rawModelNameRef.current,
        triangles: Math.round(totalTris),
        vertices: totalVerts,
        manifold,
        stlSizeMb: stlSize,
        glbSizeMb: 0,
        widthMm: finalWidth,
        depthMm: finalDepth,
        heightMm: heightMm,
        estimatedWeightGrams: estWeight,
      });
      setIsModelLoaded(true);

      // --- AR GLB (meters; 1 unit = 1 meter per glTF spec) ---
      try {
        const targetArM = (targetArCm || 20) / 100;
        const arScale = targetArM / curHeight;
        const arClone = rawScene.clone(true);
        arClone.scale.set(arScale, arScale, arScale);
        arClone.position.set(-center.x * arScale, -bbox.min.y * arScale, -center.z * arScale);
        arClone.updateMatrixWorld(true);

        const gltfExporter = new GLTFExporter();
        gltfExporter.parse(
          arClone,
          (result) => {
            if (result instanceof ArrayBuffer) {
              const blob = new Blob([result], { type: 'model/gltf-binary' });
              setGeneratedGlbBlob(blob);
              const glbSize = parseFloat((blob.size / (1024 * 1024)).toFixed(2));
              setModelMetrics((prev) => (prev ? { ...prev, glbSizeMb: glbSize } : null));
            } else {
              setExportErrorMsg('AR用GLBの生成に失敗しました（バイナリ形式で結果が返りませんでした）。');
            }
            setIsExporting(false);
            setProgressText('');
          },
          (err) => {
            console.warn('GLTF export error:', err);
            setGeneratedGlbBlob(null);
            setExportErrorMsg((prev) => [prev, 'AR用GLBの生成に失敗しました。'].filter(Boolean).join(' '));
            setIsExporting(false);
            setProgressText('');
          },
          { binary: true }
        );
      } catch (e: any) {
        console.warn('GLTF export failed', e);
        setGeneratedGlbBlob(null);
        errors.push('AR用GLBの生成に失敗しました。');
        setIsExporting(false);
        setProgressText('');
      }

      if (errors.length > 0) {
        setExportErrorMsg(errors.join(' '));
      }
    }, 30);
  }, []);

  // Update the preview immediately; schedule the heavy exports (debounced).
  const applyScalingAndExport = useCallback((heightMm: number, targetArCm: number = arHeightCm, immediate = false) => {
    const rawScene = rawParsedSceneRef.current;
    const scene = sceneRef.current;
    if (!rawScene || !scene) return;

    if (activeMeshGroupRef.current) {
      scene.remove(activeMeshGroupRef.current);
    }

    // Clone raw scene to avoid cumulative scaling distortion
    const cloned = rawScene.clone(true);

    const bbox = new THREE.Box3().setFromObject(cloned);
    const size = new THREE.Vector3();
    bbox.getSize(size);
    const center = new THREE.Vector3();
    bbox.getCenter(center);

    const curHeight = size.y || 1;
    const scale = heightMm / curHeight;

    cloned.scale.set(scale, scale, scale);
    const scaledMinY = bbox.min.y * scale;
    cloned.position.set(-center.x * scale, -scaledMinY, -center.z * scale);
    cloned.updateMatrixWorld(true);

    scene.add(cloned);
    activeMeshGroupRef.current = cloned;

    if (controlsRef.current) {
      controlsRef.current.target.set(0, heightMm * 0.45, 0);
    }

    // Reflect the new dimensions in the metrics right away (export-derived
    // fields are filled in by runExports when it finishes).
    setModelMetrics((prev) => prev ? {
      ...prev,
      widthMm: parseFloat((size.x * scale).toFixed(1)),
      depthMm: parseFloat((size.z * scale).toFixed(1)),
      heightMm: heightMm,
    } : prev);

    // Debounce: only regenerate STL/GLB once the slider settles (or now,
    // for the initial load).
    pendingExportRef.current = { heightMm, arCm: targetArCm };
    if (exportTimerRef.current) {
      window.clearTimeout(exportTimerRef.current);
    }
    exportTimerRef.current = window.setTimeout(() => {
      const pending = pendingExportRef.current;
      if (pending) runExports(pending.heightMm, pending.arCm);
    }, immediate ? 0 : 600);
  }, [arHeightCm, runExports]);

  // Clear every trace of the previously loaded model so a failed load can
  // never leave a stale STL/GLB downloadable under a new model's name.
  const resetModelState = useCallback(() => {
    if (exportTimerRef.current) {
      window.clearTimeout(exportTimerRef.current);
      exportTimerRef.current = null;
    }
    pendingExportRef.current = null;
    setGeneratedStlBlob(null);
    setGeneratedGlbBlob(null);
    setModelMetrics(null);
    setIsModelLoaded(false);
    setExportErrorMsg(null);
    setStlSkipped(false);
    skipStlExportRef.current = false;
    rawGlbBlobRef.current = null;
    rawParsedSceneRef.current = null;
    rawTrianglesRef.current = 0;
    if (sceneRef.current && activeMeshGroupRef.current) {
      sceneRef.current.remove(activeMeshGroupRef.current);
      activeMeshGroupRef.current = null;
    }
  }, []);

  // Handle Height change from UI (3D printer mm)
  const handleHeightChange = (newHeight: number) => {
    if (newHeight <= 0) return;
    setTargetHeightMm(newHeight);
    const effectiveArCm = isArSyncWithPrint ? parseFloat((newHeight / 10).toFixed(1)) : arHeightCm;
    if (isArSyncWithPrint) {
      setArHeightCm(effectiveArCm);
    }
    if (rawParsedSceneRef.current) {
      applyScalingAndExport(newHeight, effectiveArCm);
    }
  };

  // Handle AR Height change from UI (AR display cm)
  const handleArHeightChange = (newCm: number) => {
    if (newCm <= 0) return;
    setArHeightCm(newCm);
    if (rawParsedSceneRef.current) {
      applyScalingAndExport(targetHeightMm, newCm);
    }
  };

  // Toggle AR sync with 3D print height
  const handleToggleArSync = (sync: boolean) => {
    setIsArSyncWithPrint(sync);
    if (sync) {
      const syncCm = parseFloat((targetHeightMm / 10).toFixed(1));
      setArHeightCm(syncCm);
      if (rawParsedSceneRef.current) {
        applyScalingAndExport(targetHeightMm, syncCm);
      }
    }
  };

  // Parse GLB buffer (Meshopt / Draco / KTX2 aware loader)
  const processGlbFileBuffer = async (buffer: ArrayBuffer, modelName: string) => {
    resetModelState();
    setIsLoading(true);
    setProgressText('Meshopt WebAssembly 解凍中...');
    setProgressPct(null);
    setErrorMsg(null);

    try {
      // Store raw buffer as backup GLB blob
      const rawBlob = new Blob([buffer], { type: 'model/gltf-binary' });
      rawGlbBlobRef.current = rawBlob;
      setGeneratedGlbBlob(rawBlob);

      await MeshoptDecoder.ready;
      setProgressText('3Dジオメトリ & トポロジー解析中...');

      const loader = createConfiguredGLTFLoader(rendererRef.current);

      loader.parse(
        buffer,
        '',
        (gltf) => {
          rawParsedSceneRef.current = gltf.scene;
          rawModelNameRef.current = modelName;

          // Save original materials
          originalMaterialsMap.current.clear();
          let triCount = 0;
          gltf.scene.traverse((child) => {
            if ((child as THREE.Mesh).isMesh) {
              const mesh = child as THREE.Mesh;
              originalMaterialsMap.current.set(mesh, mesh.material);
              if (mesh.geometry) {
                const geom = mesh.geometry;
                triCount += geom.index ? geom.index.count / 3 : (geom.attributes.position ? geom.attributes.position.count / 3 : 0);
              }
            }
          });
          rawTrianglesRef.current = Math.round(triCount);

          // Very large meshes make STL generation heavy; confirm first and
          // let the user skip STL generation (preview/GLB still available).
          if (triCount > MAX_TRIANGLES_FOR_AUTO_EXPORT) {
            const proceed = window.confirm(
              `このモデルは約${Math.round(triCount).toLocaleString()}面あります。STL生成に数十秒〜数分かかり、メモリ不足で失敗する場合があります。STLを生成しますか？（キャンセルするとプレビューとAR用GLBのみ生成します）`
            );
            if (!proceed) {
              skipStlExportRef.current = true;
              setStlSkipped(true);
            }
          }

          setProgressText('STLを生成中...');
          applyScalingAndExport(targetHeightMm, arHeightCm, true);

          setIsLoading(false);
          setProgressText('');
        },
        (error) => {
          console.error('GLTF parse error:', error);
          setIsLoading(false);
          setProgressText('');
          setErrorMsg(describeLoadError(error));
        }
      );
    } catch (err: any) {
      console.error(err);
      setIsLoading(false);
      setProgressText('');
      setErrorMsg(describeLoadError(err));
    }
  };

  // Cancel an in-flight URL fetch
  const handleCancelFetch = () => {
    if (fetchAbortRef.current) {
      fetchAbortRef.current.abort();
    }
  };

  // Load from URL (progress %, timeout and cancellation supported)
  const loadModelFromUrl = async (url: string, name: string) => {
    resetModelState();
    setIsLoading(true);
    setProgressText('3Dモデルデータを取得中...');
    setProgressPct(0);
    setErrorMsg(null);

    const controller = new AbortController();
    fetchAbortRef.current = controller;
    const timeoutId = window.setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

    try {
      // Meshy model pages: resolve the GLB URL via the proxy first, then
      // download it in Range chunks through the proxy (single-response
      // relay of a tens-of-MB GLB exceeds Vercel's response size limit,
      // and assets.meshy.ai has no CORS headers for direct download).
      const isMeshyPage =
        /^https?:\/\/([^/]+\.)?meshy\.ai\/.*\/3d-models\/[^/]*[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/?$/i.test(
          url
        ) && !url.includes('assets.meshy.ai');
      if (isMeshyPage) {
        const resolveRes = await fetch(`/api/proxy-model?resolve=1&url=${encodeURIComponent(url)}`, {
          signal: controller.signal,
        });
        if (!resolveRes.ok) {
          throw new Error(await readProxyError(resolveRes));
        }
        const { modelUrl } = await resolveRes.json();
        if (!modelUrl) {
          throw new Error('MeshyモデルのGLB URLを取得できませんでした。');
        }
        const buf = await downloadViaProxyInChunks(modelUrl, controller.signal, setProgressPct);
        setProgressPct(100);
        window.clearTimeout(timeoutId);
        fetchAbortRef.current = null;
        await processGlbFileBuffer(buf, name);
        return;
      }

      let fetchUrl = url;
      if (!url.startsWith(window.location.origin)) {
        fetchUrl = `/api/proxy-model?url=${encodeURIComponent(url)}`;
      }

      const res = await fetch(fetchUrl, { signal: controller.signal });

      if (!res.ok) {
        // Fallback: If proxy returned 404 (e.g. running on Vercel without serverless route) and target is direct model URL, try client-side direct fetch
        if (res.status === 404 && url.match(/\.(glb|gltf)(\?|$)/i)) {
          try {
            const directResp = await fetch(url, { signal: controller.signal });
            if (directResp.ok) {
              const buf = await directResp.arrayBuffer();
              window.clearTimeout(timeoutId);
              fetchAbortRef.current = null;
              await processGlbFileBuffer(buf, name);
              return;
            }
          } catch (_) {
            // direct fetch failed
          }
        }

        let errMsg = await readProxyError(res);
        if (res.status === 404 && !errMsg.includes('プロキシ')) {
          errMsg = 'ダウンロードに失敗しました (HTTP 404)。Vercel等の外部ホスティング環境では /api/proxy-model のサーバー機能が必要です。GitHubから最新コードを再デプロイしていただくか、上の点線枠にGLBファイルを直接ドロップしてください。';
        }
        throw new Error(errMsg);
      }

      // Stream the body so we can show download progress.
      const totalBytes = Number(res.headers.get('Content-Length')) || 0;
      let buf: ArrayBuffer;
      if (res.body && totalBytes > 0) {
        const reader = res.body.getReader();
        const chunks: Uint8Array[] = [];
        let received = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            chunks.push(value);
            received += value.byteLength;
            setProgressPct(Math.min(99, Math.floor((received / totalBytes) * 100)));
          }
        }
        const merged = new Uint8Array(received);
        let offset = 0;
        for (const chunk of chunks) {
          merged.set(chunk, offset);
          offset += chunk.byteLength;
        }
        buf = merged.buffer;
      } else {
        buf = await res.arrayBuffer();
      }
      setProgressPct(100);
      window.clearTimeout(timeoutId);
      fetchAbortRef.current = null;
      await processGlbFileBuffer(buf, name);
    } catch (err: any) {
      window.clearTimeout(timeoutId);
      fetchAbortRef.current = null;
      console.error(err);
      setIsLoading(false);
      setProgressText('');
      setProgressPct(null);
      if (err?.name === 'AbortError') {
        setErrorMsg('取得をキャンセルしました（タイムアウトの場合は、時間をおいて再試行するか、GLBファイルを直接ドロップしてください）。');
      } else {
        setErrorMsg(
          err.message ||
          '通信がブロックされたか、URLの有効期限が切れています。PCでChromeのアドレスバーに貼って保存したGLBを、上の点線枠にドラッグ＆ドロップすると確実に変換できます！'
        );
      }
    }
  };

  // Shared file intake: extension check + size warning before reading.
  const loadFileWithChecks = (file: File) => {
    if (!file.name.match(/\.(glb|gltf)$/i)) {
      setErrorMsg(`「${file.name}」は対応形式ではありません。読み込めるのは .glb / .gltf ファイルのみです（STLやOBJは読み込めません）。`);
      return;
    }
    const sizeMb = file.size / (1024 * 1024);
    if (sizeMb > MAX_FILE_SIZE_MB) {
      const proceed = window.confirm(
        `ファイルサイズが ${sizeMb.toFixed(0)}MB あります。読み込み・変換に時間がかかり、端末によってはメモリ不足になる場合があります。続行しますか？`
      );
      if (!proceed) return;
    }
    const baseName = file.name.replace(/\.[^/.]+$/, '');
    const reader = new FileReader();
    reader.onload = async (event) => {
      const buffer = event.target?.result as ArrayBuffer;
      if (buffer) {
        await processGlbFileBuffer(buffer, baseName);
      }
    };
    reader.onerror = () => {
      setErrorMsg('ファイルの読み込みに失敗しました。');
    };
    reader.readAsArrayBuffer(file);
  };

  // File Upload Handlers
  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    loadFileWithChecks(file);
    e.target.value = '';
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(false);
    const file = e.dataTransfer.files?.[0];
    if (!file) return;
    loadFileWithChecks(file);
  };

  // Download STL
  const handleDownloadStl = () => {
    if (!generatedStlBlob) return;
    const url = URL.createObjectURL(generatedStlBlob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${modelMetrics?.name || 'model'}_${targetHeightMm}mm.stl`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  };

  // Download GLB
  const handleDownloadGlb = () => {
    const blob = generatedGlbBlob || rawGlbBlobRef.current;
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${modelMetrics?.name || 'model'}_AR_${arHeightCm}cm.glb`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  };

  // Preset Colors
  const colorOptions = [
    { label: 'Bambu Green', color: '#10b981' },
    { label: 'PLA Orange', color: '#f97316' },
    { label: 'Matte Grey', color: '#94a3b8' },
    { label: 'Signal White', color: '#f8fafc' },
    { label: 'Cyan Blue', color: '#06b6d4' },
    { label: 'Deep Purple', color: '#8b5cf6' },
  ];

  return (
    <div className="space-y-8 pb-16">
      {/* App Header & Real-time Action Bar */}
      <header className="bg-gradient-to-r from-cyan-950 via-slate-900 to-indigo-950 rounded-3xl p-6 sm:p-8 border border-cyan-500/40 shadow-2xl relative overflow-hidden">
        <div className="absolute -top-32 -right-32 w-96 h-96 bg-cyan-500/10 rounded-full blur-3xl pointer-events-none" />
        
        <div className="relative z-10 flex flex-col md:flex-row md:items-center justify-between gap-6">
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="px-3 py-1 rounded-full text-xs font-black bg-cyan-500/20 text-cyan-300 border border-cyan-500/30 flex items-center gap-1.5">
                <Zap className="w-3.5 h-3.5 text-cyan-400" />
                Tripo3D • Meshy • Hi3D 対応
              </span>
              <span className="px-3 py-1 rounded-full text-xs font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 flex items-center gap-1.5">
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                マニホールド検査付き変換
              </span>
              <span className="px-3 py-1 rounded-full text-xs font-bold bg-indigo-500/20 text-indigo-300 border border-indigo-500/30">
                Bambu Lab / Cura / OrcaSlicer 直行
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <h1 className="text-2xl sm:text-3xl md:text-4xl font-black text-white tracking-tight">
                AI 3Dモデル → 高精度STL / GLB変換スタジオ
              </h1>
              <span className="inline-flex items-center px-2.5 py-0.5 rounded-lg text-xs font-mono font-black bg-cyan-500/20 text-cyan-300 border border-cyan-500/40 shadow-sm">
                v{APP_VERSION}
              </span>
            </div>

            <p className="text-sm sm:text-base text-slate-300 max-w-3xl leading-relaxed">
              Tripo3D、Meshy、Hi3D (hi3d.ai) のURLを貼るだけで3Dデータを自動抽出＆解凍。メッシュを実寸スケールに変換した<strong className="text-emerald-300 font-semibold">「3Dプリント用バイナリSTL」</strong>と<strong className="text-cyan-300 font-semibold">「テクスチャ付き標準GLB」</strong>を自動生成します。変換後にマニホールド検査（穴・非多様体の有無）の結果も表示します（本アプリはメッシュの修復は行いません）。
            </p>
          </div>

          {/* Dynamic Download Action Buttons */}
          <div className="flex flex-col sm:flex-row md:flex-col gap-3 shrink-0">
            <button
              onClick={handleDownloadStl}
              disabled={!isModelLoaded || !generatedStlBlob}
              className={`py-3.5 px-6 rounded-2xl font-black text-sm shadow-xl transition transform active:scale-95 flex items-center justify-center gap-2.5 ${
                isModelLoaded && generatedStlBlob
                  ? 'bg-gradient-to-r from-emerald-500 to-teal-500 hover:from-emerald-400 hover:to-teal-400 text-slate-950 shadow-emerald-500/25 cursor-pointer'
                  : 'bg-slate-800 text-slate-500 border border-slate-700/60 cursor-not-allowed opacity-60'
              }`}
            >
              <Download className="w-5 h-5 shrink-0" />
              <div className="text-left">
                <div className="leading-tight">
                  {isModelLoaded && modelMetrics
                    ? `STLを保存 (${modelMetrics.stlSizeMb} MB)`
                    : 'STLを保存'}
                </div>
                {isModelLoaded && modelMetrics && (
                  <div className="text-[10px] opacity-75 font-normal">
                    高さ {targetHeightMm}mm • {modelMetrics.triangles.toLocaleString()}面
                  </div>
                )}
              </div>
            </button>

            <button
              onClick={handleDownloadGlb}
              disabled={!isModelLoaded || (!generatedGlbBlob && !rawGlbBlobRef.current)}
              className={`py-3.5 px-6 rounded-2xl font-black text-sm shadow-xl transition transform active:scale-95 flex items-center justify-center gap-2.5 ${
                isModelLoaded && (generatedGlbBlob || rawGlbBlobRef.current)
                  ? 'bg-gradient-to-r from-cyan-600 via-sky-600 to-blue-600 hover:from-cyan-500 hover:to-blue-500 text-white shadow-cyan-500/25 cursor-pointer'
                  : 'bg-slate-800 text-slate-500 border border-slate-700/60 cursor-not-allowed opacity-60'
              }`}
            >
              <Box className="w-5 h-5 shrink-0" />
              <div className="text-left">
                <div className="leading-tight">
                  {isModelLoaded && modelMetrics
                    ? `AR実寸GLBを保存 (${modelMetrics.glbSizeMb} MB)`
                    : 'AR実寸GLBを保存'}
                </div>
                {isModelLoaded && modelMetrics && (
                  <div className="text-[10px] opacity-80 font-normal">
                    実寸 {arHeightCm}cm • Chrome AR等身大・卓上対応
                  </div>
                )}
              </div>
            </button>
          </div>
        </div>
      </header>

      {/* Multi-GLB Merge Promotion Banner */}
      {onSwitchToMerge && (
        <div className="bg-gradient-to-r from-purple-950/40 via-slate-900 to-indigo-950/40 p-4 rounded-2xl border border-purple-500/30 flex flex-col sm:flex-row items-center justify-between gap-3 shadow-lg">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-purple-500/10 border border-purple-500/20 flex items-center justify-center text-purple-300 shrink-0">
              <Layers className="w-5 h-5 text-purple-400" />
            </div>
            <div>
              <p className="text-xs font-bold text-white flex items-center gap-2">
                <span>複数のGLBファイルを1つに合体・結合したいですか？</span>
                <span className="px-1.5 py-0.2 rounded-full text-[9px] bg-purple-500/30 text-purple-200 border border-purple-400/40 font-mono">
                  新機能
                </span>
              </p>
              <p className="text-[11px] text-slate-400">
                キャラクター＋武器、複数フィギュアの並び、台座＋モデルなどを1つのGLBにまとめ、Chrome ARで同時に出現させることができます。
              </p>
            </div>
          </div>

          <button
            onClick={onSwitchToMerge}
            className="py-2.5 px-4 rounded-xl bg-gradient-to-r from-purple-600 to-indigo-600 hover:from-purple-500 hover:to-indigo-500 text-white text-xs font-bold transition flex items-center gap-1.5 cursor-pointer shrink-0 shadow-md"
          >
            <span>複数GLB結合スタジオを開く</span>
            <span>→</span>
          </button>
        </div>
      )}

      {/* Cat / Animal Motion AR Studio Promotion Banner */}
      {onSwitchToMotion && (
        <div className="bg-gradient-to-r from-pink-950/40 via-slate-900 to-indigo-950/40 p-4 rounded-2xl border border-pink-500/30 flex flex-col sm:flex-row items-center justify-between gap-3 shadow-lg">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-pink-500/10 border border-pink-500/20 flex items-center justify-center text-pink-300 shrink-0 text-xl">
              🐱
            </div>
            <div>
              <p className="text-xs font-bold text-white flex items-center gap-2">
                <span>猫や動物のGLBに「呼吸」「見回し」「歩行」の動きをつけてAR表示したいですか？</span>
                <span className="px-1.5 py-0.2 rounded-full text-[9px] bg-pink-500/30 text-pink-200 border border-pink-400/40 font-mono">
                  NEW
                </span>
              </p>
              <p className="text-[11px] text-slate-400">
                静止した猫の3Dモデルをアップロードするだけで、生命感あふれるループアニメーションを自動付与！Chrome ARで開いた瞬間に部屋の中でずっと動き続けるGLBを出力できます。
              </p>
            </div>
          </div>

          <button
            onClick={onSwitchToMotion}
            className="py-2.5 px-4 rounded-xl bg-gradient-to-r from-pink-600 via-rose-600 to-indigo-600 hover:from-pink-500 hover:to-indigo-500 text-white text-xs font-bold transition flex items-center gap-1.5 cursor-pointer shrink-0 shadow-md shadow-pink-500/20"
          >
            <span>🐱 猫モーションスタジオを開く</span>
            <span>→</span>
          </button>
        </div>
      )}

      {/* Main Studio Area */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
        {/* Left: 3D Viewport with Bambu PEI Plate */}
        <div className="lg:col-span-7 bg-slate-900 rounded-3xl border border-slate-800 p-5 shadow-2xl space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Box className="w-5 h-5 text-cyan-400" />
              <h2 className="font-bold text-white text-base">3Dビルドプレート・プレビュー</h2>
              <span className="text-xs px-2.5 py-0.5 rounded-full bg-slate-800 text-slate-300 border border-slate-700">
                Bambu 180×180mm 基準
              </span>
            </div>

            {/* Display Modes */}
            <div className="flex items-center gap-1 bg-slate-950 p-1 rounded-xl border border-slate-800">
              <button
                onClick={() => setRenderMode('clay')}
                className={`px-3 py-1 rounded-lg text-xs font-bold transition cursor-pointer ${
                  renderMode === 'clay' ? 'bg-emerald-500 text-slate-950' : 'text-slate-400 hover:text-white'
                }`}
              >
                プリント色
              </button>
              <button
                onClick={() => setRenderMode('wireframe')}
                className={`px-3 py-1 rounded-lg text-xs font-bold transition cursor-pointer ${
                  renderMode === 'wireframe' ? 'bg-cyan-500 text-slate-950' : 'text-slate-400 hover:text-white'
                }`}
              >
                メッシュ
              </button>
              <button
                onClick={() => setRenderMode('texture')}
                className={`px-3 py-1 rounded-lg text-xs font-bold transition cursor-pointer ${
                  renderMode === 'texture' ? 'bg-indigo-500 text-white' : 'text-slate-400 hover:text-white'
                }`}
              >
                元テクスチャ
              </button>
            </div>
          </div>

          {/* 3D Canvas Container */}
          <div className="relative w-full h-[440px] rounded-2xl overflow-hidden bg-slate-950 border border-slate-800/80">
            <div ref={mountRef} className="w-full h-full cursor-grab active:cursor-grabbing" />

            {/* Empty State Overlay */}
            {!isModelLoaded && !isLoading && (
              <div className="absolute inset-0 bg-slate-950/75 backdrop-blur-xs flex flex-col items-center justify-center p-6 text-center pointer-events-none">
                <div className="w-16 h-16 rounded-2xl bg-cyan-500/10 border border-cyan-500/20 flex items-center justify-center text-cyan-400 mb-4 shadow-lg shadow-cyan-500/10 animate-pulse">
                  <Upload className="w-8 h-8" />
                </div>
                <h3 className="text-base font-bold text-white mb-1">
                  3Dモデルが読み込まれていません
                </h3>
                <p className="text-xs text-slate-400 max-w-sm mb-4">
                  右側の「ファイルを選択」にGLBをドロップするか、Tripo3DのURLを貼り付けて変換を開始してください。
                </p>
                <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-slate-900 border border-slate-800 text-[11px] text-slate-400">
                  <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
                  <span>Meshopt WebAssembly 解凍エンジン待機中</span>
                </div>
              </div>
            )}

            {/* Loading Indicator */}
            {isLoading && (
              <div className="absolute inset-0 bg-slate-950/85 backdrop-blur-sm flex flex-col items-center justify-center p-6 text-center z-20">
                <RefreshCw className="w-10 h-10 text-cyan-400 animate-spin mb-4" />
                <p className="text-sm font-bold text-white mb-1">
                  {progressText || '処理中...'}
                  {progressPct !== null && <span className="ml-2 font-mono text-cyan-300">{progressPct}%</span>}
                </p>
                <p className="text-xs text-cyan-300/80">WebAssemblyで高密度メッシュを解凍しています</p>
                {progressPct !== null && (
                  <button
                    type="button"
                    onClick={handleCancelFetch}
                    className="mt-4 px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-bold border border-slate-600 transition cursor-pointer"
                  >
                    取得をキャンセル
                  </button>
                )}
              </div>
            )}

            {/* Exporting Indicator (debounced STL/GLB regeneration) */}
            {!isLoading && isExporting && (
              <div className="absolute top-4 right-4 z-10 flex items-center gap-2 px-3 py-1.5 rounded-full bg-slate-900/90 border border-cyan-500/40 text-[11px] text-cyan-300 backdrop-blur-md">
                <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                <span>{progressText || '生成中...'}</span>
              </div>
            )}

            {/* In-viewport View Controls */}
            {isModelLoaded && (
              <div className="absolute bottom-4 left-4 z-10 flex items-center gap-2">
                <button
                  onClick={() => {
                    if (controlsRef.current && cameraRef.current) {
                      cameraRef.current.position.set(0, 55, 150);
                      controlsRef.current.target.set(0, targetHeightMm * 0.45, 0);
                    }
                  }}
                  className="px-3 py-1.5 rounded-xl bg-slate-900/90 hover:bg-slate-800 text-slate-300 text-xs font-medium border border-slate-700/70 shadow-lg backdrop-blur-md flex items-center gap-1.5 transition cursor-pointer"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>視点リセット</span>
                </button>
              </div>
            )}

            {/* Color Palette Overlay */}
            {renderMode === 'clay' && isModelLoaded && (
              <div className="absolute top-4 left-4 z-10 flex items-center gap-1.5 bg-slate-900/90 p-1.5 rounded-xl border border-slate-800 backdrop-blur-md">
                <Palette className="w-3.5 h-3.5 text-slate-400 ml-1 mr-0.5" />
                {colorOptions.map((c) => (
                  <button
                    key={c.color}
                    onClick={() => setFilamentColor(c.color)}
                    style={{ backgroundColor: c.color }}
                    title={c.label}
                    className={`w-5 h-5 rounded-full transition transform cursor-pointer ${
                      filamentColor === c.color ? 'scale-125 ring-2 ring-white' : 'opacity-80 hover:opacity-100'
                    }`}
                  />
                ))}
              </div>
            )}
          </div>

          {/* Model Metrics & Print Readiness Cards */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-2">
            <div className="bg-slate-950/80 p-3.5 rounded-2xl border border-slate-800/80">
              <span className="text-[11px] font-medium text-slate-400 block">ポリゴン数（面）</span>
              <span className="text-base font-black text-white mt-0.5 block">
                {modelMetrics ? `${modelMetrics.triangles.toLocaleString()} 面` : '---'}
              </span>
              <span className="text-[10px] text-cyan-400 font-medium">元メッシュのまま変換</span>
            </div>

            <div className="bg-slate-950/80 p-3.5 rounded-2xl border border-slate-800/80">
              <span className="text-[11px] font-medium text-slate-400 block">造形サイズ (W×D×H)</span>
              <span className="text-base font-black text-white mt-0.5 block">
                {modelMetrics ? `${modelMetrics.widthMm} × ${modelMetrics.heightMm} mm` : '---'}
              </span>
              <span className="text-[10px] text-emerald-400 font-medium">Bambuプレート適合</span>
            </div>

            <div className="bg-slate-950/80 p-3.5 rounded-2xl border border-slate-800/80">
              <span className="text-[11px] font-medium text-slate-400 block">推定フィラメント重量</span>
              <span className="text-base font-black text-white mt-0.5 block">
                {modelMetrics ? `約 ${modelMetrics.estimatedWeightGrams} g` : '---'}
              </span>
              <span className="text-[10px] text-slate-400">実体積ベースの目安（PLA・壁+15%インフィル想定）</span>
            </div>

            <div className="bg-slate-950/80 p-3.5 rounded-2xl border border-slate-800/80">
              <span className="text-[11px] font-medium text-slate-400 block">マニホールド検査</span>
              {!modelMetrics || !modelMetrics.manifold ? (
                <>
                  <div className="flex items-center gap-1.5 mt-0.5">
                    <span className="text-sm font-black text-slate-300">
                      {modelMetrics ? '未検査' : '待機中'}
                    </span>
                  </div>
                  <span className="text-[10px] text-slate-500">STL生成時に検査します</span>
                </>
              ) : modelMetrics.manifold.closed ? (
                <>
                  <div className="flex items-center gap-1.5 mt-0.5">
                    <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                    <span className="text-sm font-black text-emerald-300">閉じたメッシュ</span>
                  </div>
                  <span className="text-[10px] text-emerald-400/80">穴・非多様体なし（実測）</span>
                </>
              ) : (
                <>
                  <div className="flex items-center gap-1.5 mt-0.5">
                    <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
                    <span className="text-sm font-black text-amber-300">要確認</span>
                  </div>
                  <span className="text-[10px] text-amber-400/80">
                    穴 {modelMetrics.manifold.boundaryEdges.toLocaleString()} 辺 / 非多様体 {modelMetrics.manifold.nonManifoldEdges.toLocaleString()} 辺
                  </span>
                </>
              )}
            </div>
          </div>

          {/* Export Error / STL Skipped Notices */}
          {exportErrorMsg && (
            <div className="p-3.5 rounded-xl bg-red-500/10 border border-red-500/30 text-red-300 text-xs flex items-start gap-2.5">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-red-400" />
              <span className="leading-relaxed">{exportErrorMsg}</span>
            </div>
          )}
          {stlSkipped && isModelLoaded && (
            <div className="p-3.5 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-300 text-xs flex flex-col sm:flex-row sm:items-center gap-2.5">
              <div className="flex items-start gap-2.5 flex-1">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-400" />
                <span className="leading-relaxed">
                  面数が多いためSTL生成をスキップしました（約{rawTrianglesRef.current.toLocaleString()}面）。プレビューとAR用GLBは利用できます。
                </span>
              </div>
              <button
                type="button"
                onClick={() => {
                  skipStlExportRef.current = false;
                  setStlSkipped(false);
                  runExports(targetHeightMm, arHeightCm);
                }}
                className="px-3 py-2 rounded-xl bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 text-xs font-bold border border-amber-500/40 transition cursor-pointer shrink-0"
              >
                それでもSTLを生成
              </button>
            </div>
          )}

          {/* Quick Download Action Banner (Both STL & GLB) */}
          {isModelLoaded && (
            <div className="bg-gradient-to-r from-slate-950 via-slate-900 to-slate-950 p-4 rounded-2xl border border-slate-800 flex flex-col sm:flex-row items-center justify-between gap-3 shadow-xl">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center text-emerald-400 shrink-0">
                  <Download className="w-5 h-5" />
                </div>
                <div>
                  <p className="text-xs font-bold text-white">変換完了！ファイルを保存できます</p>
                  <p className="text-[11px] text-slate-400">STL（3Dプリント用）と GLB（テクスチャ付き標準3D）</p>
                </div>
              </div>

              <div className="flex items-center gap-2 w-full sm:w-auto shrink-0">
                <button
                  onClick={handleDownloadStl}
                  className="flex-1 sm:flex-none py-2.5 px-4 rounded-xl bg-gradient-to-r from-emerald-500 to-teal-500 hover:from-emerald-400 hover:to-teal-400 text-slate-950 font-black text-xs shadow-md transition flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  <Download className="w-4 h-4" />
                  <span>STL保存 ({modelMetrics?.stlSizeMb}MB)</span>
                </button>

                <button
                  onClick={handleDownloadGlb}
                  className="flex-1 sm:flex-none py-2.5 px-4 rounded-xl bg-gradient-to-r from-cyan-600 to-blue-600 hover:from-cyan-500 hover:to-blue-500 text-white font-black text-xs shadow-md transition flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  <Box className="w-4 h-4" />
                  <span>AR実寸GLB保存 ({arHeightCm}cm • {modelMetrics?.glbSizeMb}MB)</span>
                </button>
              </div>
            </div>
          )}

          {/* AR Scale Explanation Note */}
          {isModelLoaded && (
            <div className="bg-gradient-to-r from-indigo-950/40 via-slate-900 to-cyan-950/30 p-4 rounded-2xl border border-indigo-500/30 text-xs text-slate-300 space-y-2">
              <div className="flex items-center gap-2 text-indigo-300 font-bold">
                <span>📱 なぜChromeのARでモデルが「巨大すぎる」「小さすぎる」のか？（解決済み！）</span>
              </div>
              <p className="text-[11px] text-slate-400 leading-relaxed">
                glTF/GLBの国際規格では<strong className="text-white">「1単位＝1メートル」</strong>と定められています。AIモデルが70mmを「70単位」で出力すると、Chrome ARは<strong className="text-amber-300">「70メートルの超高層ビル」</strong>として認識し、ピンチで最小に縮小しても7メートルで部屋を突き破ってしまいます。逆に極小単位のモデルはゴミ粒のように見えなくなります。<br />
                当アプリの「AR実寸GLB」は指定したサイズ（現在: <strong className="text-emerald-300 font-bold">{arHeightCm}cm</strong>）に正確にメートル換算（{(arHeightCm / 100).toFixed(2)}m）してGLB化するため、スマホのChrome ARで開くだけで<strong className="text-emerald-300 font-bold">机や床の上に指定した実寸通りでぴったり出現</strong>します！
              </p>
            </div>
          )}
        </div>

        {/* Right: Controls & Input Methods */}
        <div className="lg:col-span-5 space-y-6">
          {/* Target Height / Dimensions Adjuster */}
          <div className="bg-slate-900 rounded-3xl border border-slate-800 p-6 shadow-xl space-y-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Ruler className="w-5 h-5 text-cyan-400" />
                <h3 className="font-bold text-white text-base">3Dプリント造形サイズ（高さ設定）</h3>
              </div>
              <span className="text-xs px-2.5 py-0.5 rounded-full bg-cyan-500/10 text-cyan-300 font-bold border border-cyan-500/20">
                {targetHeightMm} mm
              </span>
            </div>

            <p className="text-xs text-slate-400 leading-relaxed">
              3Dプリンターで印刷したい高さを選んでください。アスペクト比を維持したまま正規ミリメートル単位でSTL出力されます。
            </p>

            {/* Preset Buttons */}
            <div className="grid grid-cols-4 gap-2">
              {[
                { label: '50mm', height: 50, note: 'ミニ' },
                { label: '70mm', height: 70, note: '標準' },
                { label: '100mm', height: 100, note: '中型' },
                { label: '150mm', height: 150, note: '大型' },
              ].map((p) => (
                <button
                  key={p.height}
                  type="button"
                  onClick={() => handleHeightChange(p.height)}
                  className={`py-2 px-2 rounded-xl text-xs font-bold transition flex flex-col items-center cursor-pointer border ${
                    targetHeightMm === p.height
                      ? 'bg-cyan-500 text-slate-950 border-cyan-400 shadow-md shadow-cyan-500/20'
                      : 'bg-slate-950 text-slate-300 border-slate-800 hover:border-slate-700 hover:bg-slate-800'
                  }`}
                >
                  <span>{p.label}</span>
                  <span className={`text-[10px] font-normal ${targetHeightMm === p.height ? 'text-slate-900' : 'text-slate-500'}`}>
                    {p.note}
                  </span>
                </button>
              ))}
            </div>

            {/* Custom Height Slider & Input */}
            <div className="flex items-center gap-3 pt-1">
              <input
                type="range"
                min="20"
                max="220"
                step="5"
                value={targetHeightMm}
                onChange={(e) => handleHeightChange(parseInt(e.target.value, 10))}
                className="flex-1 accent-cyan-400 cursor-pointer"
              />
              <div className="flex items-center gap-1 bg-slate-950 border border-slate-800 px-3 py-1.5 rounded-xl">
                <input
                  type="number"
                  min="10"
                  max="300"
                  value={targetHeightMm}
                  onChange={(e) => handleHeightChange(parseInt(e.target.value, 10) || 70)}
                  className="w-12 bg-transparent text-right font-mono font-bold text-sm text-cyan-300 focus:outline-none"
                />
                <span className="text-xs text-slate-400">mm</span>
              </div>
            </div>
          </div>

          {/* AR Real-World Height Adjuster (Chrome AR / Mobile AR) */}
          <div className="bg-gradient-to-br from-indigo-950/40 via-slate-900 to-cyan-950/30 rounded-3xl border border-indigo-500/40 p-6 shadow-xl space-y-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Smartphone className="w-5 h-5 text-indigo-400" />
                <h3 className="font-bold text-white text-base">Chrome AR 実寸サイズ設定</h3>
              </div>
              <div className="flex items-center gap-1.5">
                <span className="text-xs px-2.5 py-0.5 rounded-full bg-indigo-500/20 text-indigo-300 font-bold border border-indigo-500/30">
                  実寸 {arHeightCm} cm ({(arHeightCm / 100).toFixed(2)}m)
                </span>
              </div>
            </div>

            <p className="text-xs text-slate-300 leading-relaxed">
              Chrome AR（Scene Viewer）で表示した時の<strong className="text-white">現実世界での実寸の高さ</strong>を設定します。glTF国際規格（1単位=1メートル）に自動換算してGLB出力するため、<strong className="text-emerald-300">「縮小しても巨大すぎる」「小さすぎて見えない」問題を100%解消</strong>します！
            </p>

            {/* Sync Toggle */}
            <div className="flex items-center justify-between bg-slate-950/90 p-2 rounded-2xl border border-slate-800 text-xs">
              <span className="text-slate-400 pl-2 text-[11px]">サイズ設定:</span>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => handleToggleArSync(true)}
                  className={`px-2.5 py-1 rounded-xl text-xs font-bold transition cursor-pointer ${
                    isArSyncWithPrint
                      ? 'bg-cyan-500 text-slate-950 shadow-sm font-black'
                      : 'text-slate-400 hover:text-white'
                  }`}
                >
                  3Dプリントと連動 ({(targetHeightMm / 10).toFixed(1)}cm)
                </button>
                <button
                  type="button"
                  onClick={() => handleToggleArSync(false)}
                  className={`px-2.5 py-1 rounded-xl text-xs font-bold transition cursor-pointer ${
                    !isArSyncWithPrint
                      ? 'bg-indigo-600 text-white shadow-sm font-black'
                      : 'text-slate-400 hover:text-white'
                  }`}
                >
                  AR専用サイズ指定
                </button>
              </div>
            </div>

            {/* Presets */}
            <div className="grid grid-cols-5 gap-1.5">
              {[
                { label: '10cm', cm: 10, note: '卓上ミニ' },
                { label: '20cm', cm: 20, note: 'フィギュア' },
                { label: '50cm', cm: 50, note: '中型・棚' },
                { label: '160cm', cm: 160, note: '等身大人物' },
                { label: '200cm', cm: 200, note: '大型原寸' },
              ].map((p) => (
                <button
                  key={p.cm}
                  type="button"
                  onClick={() => {
                    if (isArSyncWithPrint) setIsArSyncWithPrint(false);
                    handleArHeightChange(p.cm);
                  }}
                  className={`py-2 px-1 rounded-xl text-xs font-bold transition flex flex-col items-center cursor-pointer border ${
                    arHeightCm === p.cm
                      ? 'bg-indigo-600 text-white border-indigo-400 shadow-md shadow-indigo-500/20'
                      : 'bg-slate-950 text-slate-300 border-slate-800 hover:border-slate-700 hover:bg-slate-800'
                  }`}
                >
                  <span className="text-[11px] font-mono">{p.label}</span>
                  <span className={`text-[9px] font-normal ${arHeightCm === p.cm ? 'text-indigo-200' : 'text-slate-500'}`}>
                    {p.note}
                  </span>
                </button>
              ))}
            </div>

            {/* AR Height Slider & Direct cm Input */}
            <div className="flex items-center gap-3 pt-1">
              <input
                type="range"
                min="5"
                max="250"
                step="1"
                value={arHeightCm}
                onChange={(e) => {
                  if (isArSyncWithPrint) setIsArSyncWithPrint(false);
                  handleArHeightChange(parseFloat(e.target.value));
                }}
                className="flex-1 accent-indigo-400 cursor-pointer"
              />
              <div className="flex items-center gap-1 bg-slate-950 border border-slate-800 px-3 py-1.5 rounded-xl">
                <input
                  type="number"
                  min="1"
                  max="500"
                  value={arHeightCm}
                  onChange={(e) => {
                    if (isArSyncWithPrint) setIsArSyncWithPrint(false);
                    handleArHeightChange(parseFloat(e.target.value) || 20);
                  }}
                  className="w-14 bg-transparent text-right font-mono font-bold text-sm text-indigo-300 focus:outline-none"
                />
                <span className="text-xs text-slate-400">cm</span>
              </div>
            </div>

            {/* Real-time AR Footprint Info */}
            <div className="bg-slate-950/70 p-3 rounded-2xl border border-slate-800 text-[11px] space-y-1">
              <div className="flex items-center justify-between text-slate-300">
                <span className="text-slate-400">現実空間での出現サイズ:</span>
                <span className="font-mono font-bold text-indigo-300">
                  {modelMetrics 
                    ? `幅 ${(arHeightCm * (modelMetrics.widthMm / (modelMetrics.heightMm || 1))).toFixed(1)}cm × 奥行 ${(arHeightCm * (modelMetrics.depthMm / (modelMetrics.heightMm || 1))).toFixed(1)}cm × 高さ ${arHeightCm}cm`
                    : `高さ ${arHeightCm}cm`}
                </span>
              </div>
              <div className="flex items-center gap-1.5 text-emerald-400 font-medium">
                <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                <span>glTF国際規格 1単位=1メートル準拠 • 接地面Y=0自動配置</span>
              </div>
            </div>
          </div>

          {/* Input Method 1: Dropzone */}
          <div className="bg-slate-900 rounded-3xl border border-slate-800 p-6 shadow-xl space-y-4">
            <div className="flex items-center gap-2">
              <span className="w-6 h-6 rounded-full bg-emerald-500/20 text-emerald-400 flex items-center justify-center text-xs font-bold">1</span>
              <h3 className="font-bold text-white text-base">ファイルを選択 / ドラッグ＆ドロップ</h3>
            </div>

            <p className="text-xs text-slate-400 leading-relaxed">
              Tripo3Dからダウンロードした <code className="text-cyan-300">..._meshopt.glb</code> ファイルをそのままドロップしてください。
            </p>

            <div
              onDragOver={(e) => { e.preventDefault(); setIsDragOver(true); }}
              onDragLeave={() => setIsDragOver(false)}
              onDrop={handleDrop}
              onClick={() => document.getElementById('tripo-file-input')?.click()}
              className={`relative border-2 border-dashed rounded-2xl p-6 text-center transition cursor-pointer flex flex-col items-center justify-center gap-3 ${
                isDragOver 
                  ? 'border-emerald-400 bg-emerald-500/10 scale-[1.01]' 
                  : 'border-slate-700 hover:border-emerald-500/50 bg-slate-950/60 hover:bg-slate-950'
              }`}
            >
              <input
                id="tripo-file-input"
                type="file"
                accept=".glb,.gltf"
                onChange={handleFileUpload}
                className="hidden"
              />

              <div className="w-12 h-12 rounded-2xl bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center text-emerald-400">
                <Upload className="w-6 h-6" />
              </div>

              <div>
                <p className="text-sm font-bold text-white">
                  クリックしてファイルを選択（PCはドラッグ＆ドロップ）
                </p>
                <p className="text-xs text-slate-400 mt-1">
                  対応形式: <span className="text-slate-300 font-mono">.glb / .gltf</span>（Meshopt暗号圧縮も自動解凍）
                </p>
              </div>

              {isModelLoaded && modelMetrics && (
                <div className="mt-1 px-3 py-1 rounded-full bg-emerald-500/10 border border-emerald-500/30 text-emerald-300 text-xs font-bold flex items-center gap-1.5">
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                  <span>読込完了: {modelMetrics.name}</span>
                </div>
              )}
            </div>
          </div>

          {/* Input Method 2: URL Input */}
          <div className="bg-slate-900 rounded-3xl border border-slate-800 p-6 shadow-xl space-y-4">
            <div className="flex items-center gap-2">
              <span className="w-6 h-6 rounded-full bg-cyan-500/20 text-cyan-400 flex items-center justify-center text-xs font-bold">2</span>
              <h3 className="font-bold text-white text-base">モデルURLを貼り付けて直接変換</h3>
            </div>

            <p className="text-xs text-slate-400 leading-relaxed">
              Tripo3D、Meshy、Hi3D (hi3d.ai) のWebページURLや共有リンクをそのまま貼り付けて直接変換できます。サーバー側で3Dモデルデータを自動検出し、実寸スケールのSTLに変換します。
            </p>

            <div className="space-y-3">
              <textarea
                value={inputUrl}
                onChange={(e) => setInputUrl(e.target.value)}
                placeholder="https://www.hi3d.ai/ja/3d-model/... や Tripo3D、MeshyなどのモデルURL"
                rows={3}
                className="w-full bg-slate-950 border border-slate-800 rounded-xl p-3 text-xs text-slate-300 font-mono focus:outline-none focus:border-cyan-500 focus:ring-1 focus:ring-cyan-500 transition resize-none placeholder:text-slate-600"
              />

              <button
                type="button"
                onClick={() => {
                  if (inputUrl.trim()) {
                    loadModelFromUrl(inputUrl.trim(), 'model_auto');
                  }
                }}
                disabled={isLoading || !inputUrl.trim()}
                className="w-full py-3 px-4 rounded-xl bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-bold text-xs shadow-md transition disabled:opacity-50 flex items-center justify-center gap-2 cursor-pointer"
              >
                <RefreshCw className={`w-4 h-4 ${isLoading ? 'animate-spin' : ''}`} />
                <span>URLから自動抽出・STL変換</span>
              </button>
            </div>

            {errorMsg && (
              <div className="p-3.5 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-300 text-xs flex items-start gap-2.5">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-400" />
                <span className="leading-relaxed">{errorMsg}</span>
              </div>
            )}
          </div>

          {/* Input Method 3: 1-Click Browser Bookmarklet */}
          <div className="bg-gradient-to-br from-indigo-950/40 to-slate-900 rounded-3xl border border-indigo-500/30 p-6 shadow-xl space-y-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <span className="w-6 h-6 rounded-full bg-indigo-500/20 text-indigo-400 flex items-center justify-center text-xs font-bold">3</span>
                <h3 className="font-bold text-white text-base">⭐ 1クリック抽出ブックマーク（PC・スマホ両対応）</h3>
              </div>
              <span className="text-[10px] px-2.5 py-0.5 rounded-full bg-indigo-500/20 text-indigo-300 font-bold border border-indigo-500/30">
                スマホOK 📱
              </span>
            </div>

            <p className="text-xs text-slate-300 leading-relaxed">
              Hi3DやMeshy、Tripo3Dの画面を開いたまま、<strong>ブラウザのお気に入り（ブックマーク）を1回押すだけ</strong>で、表示中の3Dモデルを自動検出してこのアプリに転送・変換します（F12開発者ツール不要！）。
            </p>

            {/* PC Quick Drag */}
            <div className="p-3.5 bg-slate-950/80 rounded-2xl border border-slate-800 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-indigo-300">💻 PC（Chrome / Edge / Firefox）の方:</span>
                <span className="text-[10px] text-slate-400">バーにドラッグするだけ</span>
              </div>
              <a
                href={`javascript:(function(){try{if(location.hostname.indexOf('hi3d.ai')!==-1){location.href='${window.location.origin}/?url='+encodeURIComponent(location.href);return;}var entries=performance.getEntriesByType('resource');var foundUrl='';for(var i=entries.length-1;i>=0;i--){var n=entries[i].name;if(n.match(/\\.(css|js|svg|png|jpg|jpeg|webp|woff|woff2)(\\?|$)/i))continue;if(n.indexOf('_meshopt.glb')!==-1||n.indexOf('tripo-data')!==-1||n.indexOf('.glb')!==-1||n.indexOf('.gltf')!==-1||n.indexOf('assets.meshy.ai')!==-1||n.indexOf('.meshy')!==-1){foundUrl=n;break;}}if(!foundUrl){var sorted=entries.filter(function(e){return!e.name.match(/\\.(css|js|svg|png|jpg|jpeg|webp|woff|woff2)(\\?|$)/i);}).sort(function(a,b){return((b.transferSize||b.decodedBodySize)||0)-((a.transferSize||a.decodedBodySize)||0);});if(sorted[0]&&((sorted[0].transferSize||sorted[0].decodedBodySize)||0)>300000){foundUrl=sorted[0].name;}}if(foundUrl){location.href='${window.location.origin}/?url='+encodeURIComponent(foundUrl);}else{alert('3Dモデルデータが見つかりませんでした。画面上のモデルを少し回転させてから再度お試しください。');}}catch(e){alert('エラー:'+e.message);}})();`}
                onClick={(e) => {
                  e.preventDefault();
                  alert('このボタンをブラウザの「お気に入りバー（ブックマークバー）」にマウスでドラッグ＆ドロップしてください！');
                }}
                title="ブラウザのお気に入りバーにドラッグ＆ドロップしてください"
                className="w-full py-2.5 px-4 rounded-xl bg-gradient-to-r from-indigo-600 to-purple-600 hover:from-indigo-500 hover:to-purple-500 text-white font-black text-xs text-center shadow-md transition cursor-grab active:cursor-grabbing border border-indigo-400/30 flex items-center justify-center gap-2"
              >
                <span>⭐ このボタンをお気に入りバーにドラッグ</span>
              </a>
            </div>

            {/* Smartphone Setup Guide */}
            <div className="p-3.5 bg-slate-950/80 rounded-2xl border border-slate-800 space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-emerald-400">📱 スマホ（iPhone / Android）の方:</span>
                <span className="text-[10px] text-slate-400">設定は最初の1回だけ（30秒）</span>
              </div>

              <ol className="list-decimal list-inside space-y-2 text-slate-300 text-[11px] leading-relaxed">
                <li>
                  下のボタンを押して「<strong>抽出コード</strong>」をコピーします。
                </li>
                <li>
                  このページをブラウザでブックマーク保存し、名前を <strong className="text-white">「3D」</strong> にします。
                </li>
                <li>
                  保存したブックマークの「編集」を開き、URL欄を全消去して、コピーしたコードを貼り付けて保存！
                </li>
              </ol>

              <div className="p-2.5 rounded-xl bg-emerald-500/10 border border-emerald-500/20 text-[11px] text-emerald-300">
                👉 <strong>使い方</strong>:  
                Hi3DやMeshy、Tripoで3Dモデルを表示中に、スマホのアドレスバーに <strong className="text-white">「3D」</strong> と入力して候補に出る⭐ブックマークをタップするだけ！
              </div>

              <button
                type="button"
                onClick={() => {
                  const targetOrigin = window.location.origin;
                  const code = `javascript:(function(){try{if(location.hostname.indexOf('hi3d.ai')!==-1){location.href='${targetOrigin}/?url='+encodeURIComponent(location.href);return;}var entries=performance.getEntriesByType('resource');var foundUrl='';for(var i=entries.length-1;i>=0;i--){var n=entries[i].name;if(n.match(/\\.(css|js|svg|png|jpg|jpeg|webp|woff|woff2)(\\?|$)/i))continue;if(n.indexOf('_meshopt.glb')!==-1||n.indexOf('tripo-data')!==-1||n.indexOf('.glb')!==-1||n.indexOf('.gltf')!==-1||n.indexOf('assets.meshy.ai')!==-1||n.indexOf('.meshy')!==-1){foundUrl=n;break;}}if(!foundUrl){var sorted=entries.filter(function(e){return!e.name.match(/\\.(css|js|svg|png|jpg|jpeg|webp|woff|woff2)(\\?|$)/i);}).sort(function(a,b){return((b.transferSize||b.decodedBodySize)||0)-((a.transferSize||a.decodedBodySize)||0);});if(sorted[0]&&((sorted[0].transferSize||sorted[0].decodedBodySize)||0)>300000){foundUrl=sorted[0].name;}}if(foundUrl){location.href='${targetOrigin}/?url='+encodeURIComponent(foundUrl);}else{alert('3Dモデルデータが見つかりませんでした。画面上のモデルを少し回転させてから再度お試しください。');}}catch(e){alert('エラー:'+e.message);}})();`;
                  navigator.clipboard.writeText(code);
                  alert('スマホ用抽出コードをコピーしました！ブックマークのURL欄に貼り付けて保存してください。');
                }}
                className="w-full py-2.5 px-4 rounded-xl bg-slate-800 hover:bg-slate-700 text-emerald-300 font-bold text-xs border border-emerald-500/30 transition flex items-center justify-center gap-2 cursor-pointer shadow-sm active:scale-98"
              >
                <span>📋 スマホ用抽出コードをコピー</span>
              </button>
            </div>
          </div>

          {/* Bambu Studio Slicing Cheat Sheet */}
          <div className="bg-gradient-to-br from-slate-900 to-slate-950 rounded-3xl border border-slate-800 p-6 shadow-xl space-y-4">
            <div className="flex items-center gap-2 text-emerald-400">
              <Printer className="w-5 h-5" />
              <h3 className="font-bold text-white text-base">Bambu Studio / OrcaSlicer 推奨設定</h3>
            </div>

            <div className="space-y-2 text-xs text-slate-300">
              <div className="flex items-center justify-between p-2.5 rounded-xl bg-slate-950 border border-slate-800/80">
                <span className="text-slate-400">レイヤー高さ (積層ピッチ)</span>
                <span className="font-bold text-white">0.16mm Optimal</span>
              </div>
              <div className="flex items-center justify-between p-2.5 rounded-xl bg-slate-950 border border-slate-800/80">
                <span className="text-slate-400">サポート材 (Support)</span>
                <span className="font-bold text-emerald-400">ツリーサポート (Tree Auto)</span>
              </div>
              <div className="flex items-center justify-between p-2.5 rounded-xl bg-slate-950 border border-slate-800/80">
                <span className="text-slate-400">インフィル密度</span>
                <span className="font-bold text-white">15% (ジャイロイド推奨)</span>
              </div>
              <div className="flex items-center justify-between p-2.5 rounded-xl bg-slate-950 border border-slate-800/80">
                <span className="text-slate-400">壁ループ (Wall loops)</span>
                <span className="font-bold text-white">3〜4重</span>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Technical FAQ Accordion */}
      <div className="bg-slate-900 rounded-3xl border border-slate-800 p-6 sm:p-8 shadow-xl space-y-4">
        <button
          onClick={() => setShowFaq(!showFaq)}
          className="w-full flex items-center justify-between text-left cursor-pointer"
        >
          <div className="flex items-center gap-3">
            <HelpCircle className="w-5 h-5 text-cyan-400" />
            <h3 className="text-lg font-bold text-white">技術解説: なぜTripo3Dのファイルはスライサーで壊れるのか？</h3>
          </div>
          {showFaq ? <ChevronUp className="w-5 h-5 text-slate-400" /> : <ChevronDown className="w-5 h-5 text-slate-400" />}
        </button>

        {showFaq && (
          <div className="pt-4 border-t border-slate-800 space-y-4 text-xs sm:text-sm text-slate-300 leading-relaxed">
            <div className="space-y-1.5">
              <h4 className="font-bold text-white flex items-center gap-1.5">
                <span className="text-cyan-400">Q1.</span> なぜTripo3Dから落としたGLBはWindowsビューアやFusion 360で開かないのか？
              </h4>
              <p className="text-slate-400 pl-6">
                Tripo3Dは通信量を1/5に圧縮するために <code className="text-cyan-300">EXT_meshopt_compression</code> という特殊なバイナリ暗号化・圧縮技術を使用しています。多くの一般的なCADやWindows 3D Viewerはこの圧縮に対応していないため「形式非対応」「破損ファイル」としてエラーになります。本アプリではWebAssemblyでこの暗号を解凍しています。
              </p>
            </div>

            <div className="space-y-1.5">
              <h4 className="font-bold text-white flex items-center gap-1.5">
                <span className="text-emerald-400">Q2.</span> Bambu Studioで「空のレイヤーがある」「浮動領域」と警告が出る原因は？
              </h4>
              <p className="text-slate-400 pl-6">
                ファイル容量を下げるために単純な「三角形のスキップ間引き」を行うと、表面に無数の微小な穴（スイスチーズ現象）が空いてしまいます。3Dプリンターのスライサーは「中身が詰まった密閉立体（Manifold）」を前提に計算するため、穴から内部が露出して警告が出ます。なお本アプリはメッシュの修復・穴埋めは行わず、形式変換とスケールのみを行います。読み込み後に「マニホールド検査」の結果（穴・非多様体の有無）を表示するので、問題がある場合はスライサーの自動修復機能などで修復してください。
              </p>
            </div>

            <div className="space-y-1.5">
              <h4 className="font-bold text-white flex items-center gap-1.5">
                <span className="text-purple-400">Q3.</span> なぜTripoのモデルをそのままSTL化すると1mmサイズになってしまうのか？
              </h4>
              <p className="text-slate-400 pl-6">
                GLTF/GLB規格の単位は「メートル（m）」ですが、スライサー（STL）は単位を「ミリメートル（mm）」として読み込みます。本アプリでは自動的に「高さ70mm」などの実用卓上フィギュア寸法へ正規ミリメートル変換を施して出力するため、縮小バグが起きません。
              </p>
            </div>

            <div className="space-y-1.5">
              <h4 className="font-bold text-white flex items-center gap-1.5">
                <span className="text-indigo-400">Q4.</span> なぜChromeのARでモデルを開くと「最小に縮小しても大きすぎる」または「小さすぎる」のか？
              </h4>
              <p className="text-slate-400 pl-6">
                <strong>原因1（単位規格の不一致）:</strong> glTF/GLB規格の公式定義は「1単位＝1メートル」です。しかし多くのAIツールやCADは数値をミリメートル（例: 70）や独自の単位で書き出すため、Google Scene Viewer（Chrome AR）は「高さ70メートル（ビル20階分）」と誤認してしまいます。<br />
                <strong>原因2（ピンチ操作の限界）:</strong> Chrome ARのピンチズーム倍率には制限（最小0.1倍〜最大10倍）があるため、70メートルのモデルは最小に縮小しても7メートルあり部屋に収まりません。逆に0.01単位のモデルは最大にしても虫メガネで見ないと見えないほど小さくなります。<br />
                <strong>解決策:</strong> 当ツールの「Chrome AR 実寸サイズ設定」で「20cm（卓上）」や「160cm（等身大）」などを指定して「AR実寸GLB保存」してください。座標系と接地面（Y=0）が正確なメートル単位に再計算され、Chrome ARで開いた瞬間にピンチ操作不要で100%指定した実寸通りの大きさで出現します。
              </p>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
