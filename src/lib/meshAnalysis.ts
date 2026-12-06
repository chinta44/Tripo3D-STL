import * as THREE from 'three';

export interface ManifoldReport {
  /** True when every edge is shared by exactly 2 triangles and there are no boundary edges. */
  closed: boolean;
  /** Edges used by only 1 triangle (i.e. holes in the surface). */
  boundaryEdges: number;
  /** Edges used by 3 or more triangles (non-manifold). */
  nonManifoldEdges: number;
  /** Triangles whose area is (near) zero. */
  degenerateTriangles: number;
  totalTriangles: number;
}

const WELD_DECIMALS = 4;

/**
 * Inspect a scene's meshes for manifold-ness by welding vertices on a
 * quantized grid and counting how many triangles use each edge.
 * This is an inspection only — it never modifies or repairs the mesh.
 * Runs against world transforms so results match the exported geometry.
 */
export function analyzeMeshManifold(root: THREE.Object3D): ManifoldReport {
  root.updateMatrixWorld(true);
  const edgeUse = new Map<string, number>();
  let boundaryEdges = 0;
  let nonManifoldEdges = 0;
  let degenerateTriangles = 0;
  let totalTriangles = 0;

  const va = new THREE.Vector3();
  const vb = new THREE.Vector3();
  const vc = new THREE.Vector3();
  const ab = new THREE.Vector3();
  const ac = new THREE.Vector3();

  const vertexKey = (v: THREE.Vector3): string =>
    `${v.x.toFixed(WELD_DECIMALS)},${v.y.toFixed(WELD_DECIMALS)},${v.z.toFixed(WELD_DECIMALS)}`;

  const addEdge = (p: string, q: string) => {
    const key = p < q ? `${p}|${q}` : `${q}|${p}`;
    edgeUse.set(key, (edgeUse.get(key) || 0) + 1);
  };

  root.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry) return;
    const geom = mesh.geometry as THREE.BufferGeometry;
    const pos = geom.attributes.position;
    if (!pos) return;

    const index = geom.index;
    const triCount = index ? index.count / 3 : pos.count / 3;
    const m = mesh.matrixWorld;

    const readVertex = (i: number, out: THREE.Vector3) => {
      out.fromBufferAttribute(pos, i).applyMatrix4(m);
    };

    for (let t = 0; t < triCount; t++) {
      const i0 = index ? index.getX(t * 3) : t * 3;
      const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
      readVertex(i0, va);
      readVertex(i1, vb);
      readVertex(i2, vc);

      ab.subVectors(vb, va);
      ac.subVectors(vc, va);
      const crossLenSq = ab.cross(ac).lengthSq();
      totalTriangles++;
      if (crossLenSq < 1e-18) {
        degenerateTriangles++;
        continue;
      }
      const ka = vertexKey(va);
      const kb = vertexKey(vb);
      const kc = vertexKey(vc);
      if (ka === kb || kb === kc || ka === kc) {
        degenerateTriangles++;
        continue;
      }
      addEdge(ka, kb);
      addEdge(kb, kc);
      addEdge(kc, ka);
    }
  });

  edgeUse.forEach((count) => {
    if (count === 1) boundaryEdges++;
    else if (count >= 3) nonManifoldEdges++;
  });

  return {
    closed: boundaryEdges === 0 && nonManifoldEdges === 0 && totalTriangles > 0,
    boundaryEdges,
    nonManifoldEdges,
    degenerateTriangles,
    totalTriangles,
  };
}

/**
 * Signed volume of a scene's meshes in world units cubed
 * (divergence theorem over every triangle). For the mm-scaled export
 * scene this returns mm^3. Accuracy assumes reasonably closed meshes;
 * the value is used as a material-usage estimate.
 */
export function computeMeshVolume(root: THREE.Object3D): number {
  root.updateMatrixWorld(true);
  let volume = 0;
  const va = new THREE.Vector3();
  const vb = new THREE.Vector3();
  const vc = new THREE.Vector3();
  const cross = new THREE.Vector3();

  root.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry) return;
    const geom = mesh.geometry as THREE.BufferGeometry;
    const pos = geom.attributes.position;
    if (!pos) return;
    const index = geom.index;
    const triCount = index ? index.count / 3 : pos.count / 3;
    const m = mesh.matrixWorld;

    for (let t = 0; t < triCount; t++) {
      const i0 = index ? index.getX(t * 3) : t * 3;
      const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
      va.fromBufferAttribute(pos, i0).applyMatrix4(m);
      vb.fromBufferAttribute(pos, i1).applyMatrix4(m);
      vc.fromBufferAttribute(pos, i2).applyMatrix4(m);
      cross.crossVectors(vb, vc);
      volume += va.dot(cross) / 6;
    }
  });

  return Math.abs(volume);
}
