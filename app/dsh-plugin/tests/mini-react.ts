// A small stand-in for the host's React, for driving the BUILT page bundle with its own state: function components keep their state,
// refs, callbacks and effects per place in the tree (and per key, so a keyed child starts afresh); effects run after each render and are
// cleaned up when their inputs change or their component leaves the tree; a state that changes renders again. Host elements come out as
// plain nodes to read and press. Only what the page uses — not React.

export interface HostNode {
  type: string;
  props: Record<string, any>;
  children: Array<HostNode | string>;
}
type Out = Array<HostNode | string>;
interface Slot {
  value?: unknown;
  deps?: readonly unknown[] | undefined;
  ran?: boolean;
  effect?: boolean;
  cleanup?: unknown;
}

export function miniReact() {
  const instances = new Map<string, Slot[]>();
  let current: Slot[] | null = null;
  let index = 0;
  let queued: Array<() => void> = [];
  let dirty = false;
  let seen = new Set<string>();

  const same = (a: readonly unknown[] | undefined, b: readonly unknown[] | undefined): boolean =>
    a !== undefined && b !== undefined && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));
  const slot = (): Slot => {
    if (current === null) throw new Error("a hook outside a component");
    const i = index++;
    return (current[i] ??= {});
  };

  const react = {
    createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({ type, props: props ?? {}, children }),
    useState(initial: unknown) {
      const s = slot();
      if (!("value" in s)) s.value = typeof initial === "function" ? (initial as () => unknown)() : initial;
      const set = (next: unknown): void => {
        const v = typeof next === "function" ? (next as (p: unknown) => unknown)(s.value) : next;
        if (!Object.is(v, s.value)) {
          s.value = v;
          dirty = true;
        }
      };
      return [s.value, set];
    },
    useRef(initial: unknown) {
      const s = slot();
      if (!("value" in s)) s.value = { current: initial };
      return s.value;
    },
    useCallback(fn: unknown, deps: readonly unknown[]) {
      const s = slot();
      if (!("value" in s) || !same(s.deps, deps)) {
        s.value = fn;
        s.deps = deps;
      }
      return s.value;
    },
    useEffect(fn: () => unknown, deps?: readonly unknown[]) {
      const s = slot();
      s.effect = true;
      if (s.ran === true && same(s.deps, deps)) return;
      s.ran = true;
      s.deps = deps;
      queued.push(() => {
        if (typeof s.cleanup === "function") s.cleanup();
        s.cleanup = fn();
      });
    },
  };

  function render(node: any, path: string): Out {
    if (node === null || node === undefined || node === false || node === true) return [];
    if (typeof node === "string" || typeof node === "number") return [String(node)];
    if (Array.isArray(node)) return node.flatMap((n, i) => render(n, `${path}[${n?.props?.key ?? i}]`));
    const key = node.props.key === undefined ? "" : `#${String(node.props.key)}`;
    if (typeof node.type === "function") {
      const here = `${path}/${node.type.name}${key}`;
      seen.add(here);
      let hooks = instances.get(here);
      if (hooks === undefined) instances.set(here, (hooks = []));
      const [outer, outerIndex] = [current, index];
      current = hooks;
      index = 0;
      let out: unknown;
      try {
        out = node.type({ ...node.props, children: node.children });
      } finally {
        current = outer;
        index = outerIndex;
      }
      return render(out, here);
    }
    return [{ type: node.type, props: node.props, children: render(node.children, `${path}/${node.type}${key}`) }];
  }

  const cleanUp = (hooks: Slot[]): void => {
    for (const s of hooks) if (s.effect === true && typeof s.cleanup === "function") s.cleanup();
  };

  /** One render of `root`, the components no longer in it cleaned up, then the effects due. */
  function pass(root: unknown): Out {
    seen = new Set();
    dirty = false;
    const tree = render(root, "");
    for (const [path, hooks] of instances) {
      if (seen.has(path)) continue;
      cleanUp(hooks);
      instances.delete(path);
    }
    const due = queued;
    queued = [];
    for (const f of due) f();
    return tree;
  }

  return {
    react,
    /** Renders `root` until nothing changes any more (what the calls it made answered included). */
    async settle(root: unknown): Promise<Out> {
      let tree = pass(root);
      for (let i = 0; i < 50; i++) {
        await new Promise((r) => setImmediate(r));
        if (!dirty && queued.length === 0) return tree;
        tree = pass(root);
      }
      throw new Error("the page never settled");
    },
    /** Every component leaves: their effects cleaned up. */
    unmount(): void {
      for (const hooks of instances.values()) cleanUp(hooks);
      instances.clear();
    },
  };
}

/** Every string in a rendered tree, in order. */
export function texts(nodes: Out): string[] {
  return nodes.flatMap((n) => (typeof n === "string" ? [n] : texts(n.children)));
}

/** Every host element of a rendered tree that `pred` takes. */
export function findAll(nodes: Out, pred: (n: HostNode) => boolean): HostNode[] {
  return nodes.flatMap((n) => (typeof n === "string" ? [] : [...(pred(n) ? [n] : []), ...findAll(n.children, pred)]));
}

/** The button that says `label` (exactly). */
export function button(nodes: Out, label: string): HostNode {
  const b = findAll(nodes, (n) => n.type === "button" && texts(n.children).join("") === label)[0];
  if (b === undefined) throw new Error(`no button 「${label}」`);
  return b;
}
