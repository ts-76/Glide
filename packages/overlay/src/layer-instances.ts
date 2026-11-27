interface LayerNode {
  id: string;
  instanceId?: string;
  source?: string;
  children?: LayerNode[];
}

/** Expand repeated source nodes with the rendered subtrees, including their live text and order. */
export function expandLayerInstances(
  authored: LayerNode[] | null,
  rendered: LayerNode[],
  authoredSource: (id: string) => string,
  sourceKey: (source: string) => string,
  repeated: Set<string>
): LayerNode[] {
  const instances = new Map<string, LayerNode[]>();
  function index(nodes: LayerNode[]) {
    for (const node of nodes) {
      const key = sourceKey(node.id);
      const group = instances.get(key);
      if (group) group.push(node);
      else instances.set(key, [node]);
      if (node.children) index(node.children);
    }
  }
  function fromDOM(node: LayerNode): LayerNode {
    return { ...node, id: node.instanceId || node.id, source: node.id, children: (node.children || []).map(fromDOM) };
  }
  if (!authored?.length) return rendered.map(fromDOM);
  index(rendered);

  function expand(nodes: LayerNode[]): LayerNode[] {
    return nodes.flatMap(node => {
      const key = sourceKey(authoredSource(node.id));
      const group = instances.get(key) || [];
      if (group.length > 1) repeated.add(key);
      if (rendered.length && repeated.has(key)) return group.map(fromDOM);
      return [{ ...node, children: expand(node.children || []) }];
    });
  }
  return expand(authored);
}
