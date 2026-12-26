const ROTATE_DIRECTIONS = {
  left: { axis: "row", delta: -1 },
  right: { axis: "row", delta: 1 },
  up: { axis: "column", delta: -1 },
  down: { axis: "column", delta: 1 },
};

function nodeWeight(node) {
  const w = node?.size?.weight;
  return typeof w === "number" && Number.isFinite(w) && w > 0 ? w : 1;
}

function withWeight(node, weight) {
  return { ...node, size: { ...(node.size ?? {}), weight } };
}

function defaultSplitId() {
  const hex = () =>
    Math.floor(Math.random() * 0x100000000)
      .toString(16)
      .padStart(8, "0");
  return `s${hex()}${hex()}${hex()}${hex()}`;
}

function cloneNode(node) {
  if (!node || typeof node !== "object") return node;
  if (node.type === "row" || node.type === "column") {
    return {
      ...node,
      ...(node.size ? { size: { ...node.size } } : {}),
      children: (node.children ?? []).map(cloneNode),
    };
  }
  return {
    ...node,
    ...(node.size ? { size: { ...node.size } } : {}),
  };
}

function findPanePath(node, paneId, path = []) {
  if (!node || typeof node !== "object") return null;
  if (node.type === "block") {
    return node.id === paneId ? path : null;
  }
  if (node.type !== "row" && node.type !== "column") return null;
  const children = node.children ?? [];
  for (let i = 0; i < children.length; i++) {
    const found = findPanePath(children[i], paneId, [
      ...path,
      { container: node, index: i },
    ]);
    if (found) return found;
  }
  return null;
}

function normalizeNode(node, isRoot = false) {
  if (!node || (node.type !== "row" && node.type !== "column")) return node;

  const nextChildren = [];
  for (const rawChild of node.children ?? []) {
    const child = normalizeNode(rawChild, false);
    if (!child) continue;
    if (child.type === node.type) {
      const grandChildren = child.children ?? [];
      const childWeight = nodeWeight(child);
      const total =
        grandChildren.reduce((sum, g) => sum + nodeWeight(g), 0) || 1;
      for (const g of grandChildren) {
        nextChildren.push(withWeight(g, (nodeWeight(g) / total) * childWeight));
      }
    } else {
      nextChildren.push(child);
    }
  }

  if (nextChildren.length === 1) {
    const only = nextChildren[0];
    if (isRoot) {
      if (only.type === "row" || only.type === "column") {
        const { size: _drop, ...rest } = node;
        return { ...rest, type: only.type, children: only.children };
      }
      return { ...node, children: [only] };
    }
    return node.size ? { ...only, size: { ...node.size } } : only;
  }

  return { ...node, children: nextChildren };
}

export function rotateTabTree(root, paneId, direction, makeId = defaultSplitId) {
  const spec = ROTATE_DIRECTIONS[direction];
  if (!spec || !root || !paneId) return null;

  const tree = cloneNode(root);
  const path = findPanePath(tree, paneId);
  if (!path || path.length === 0) return null;

  let target = null;
  for (let i = path.length - 1; i >= 0; i--) {
    const entry = path[i];
    const children = entry.container.children ?? [];
    const neighborIndex = entry.index + spec.delta;
    if (
      entry.container.type === spec.axis &&
      neighborIndex >= 0 &&
      neighborIndex < children.length
    ) {
      target = { container: entry.container, index: entry.index, neighborIndex };
      break;
    }
  }

  if (!target) return null;

  const { container, index, neighborIndex } = target;
  const otherAxis = spec.axis === "row" ? "column" : "row";

  if (container.children.length === 2) {
    container.type = otherAxis;
  } else {
    const firstIdx = Math.min(index, neighborIndex);
    const first = container.children[firstIdx];
    const second = container.children[firstIdx + 1];
    const w1 = nodeWeight(first);
    const w2 = nodeWeight(second);
    const pairWeight = w1 + w2;
    const wrapped = {
      id: makeId(),
      type: otherAxis,
      size: { weight: pairWeight },
      children: [
        withWeight(first, w1 / pairWeight),
        withWeight(second, w2 / pairWeight),
      ],
    };
    container.children.splice(firstIdx, 2, wrapped);
  }

  return normalizeNode(tree, true);
}
