/** Runtime identity for the layer browser. The source stamp still identifies the authored edit target. */
export function createElementInstances() {
  const prefix = Math.random().toString(36).slice(2) + ':';
  const ids = new WeakMap<Element, string>();
  const listed = new Map<string, Element>();
  let sequence = 0;

  function identify(element: Element) {
    let id = ids.get(element);
    if (!id) {
      id = prefix + ++sequence;
      ids.set(element, id);
    }
    return id;
  }

  return {
    identify,
    reset() { listed.clear(); },
    list(element: Element) {
      const id = identify(element);
      listed.set(id, element);
      return id;
    },
    find(id: string) {
      const element = listed.get(id);
      return element?.isConnected ? element : null;
    },
  };
}
