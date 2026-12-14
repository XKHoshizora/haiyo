/**
 * The little of React the page uses (the host hands over React 19 from DSH 0.2.3 on; nothing here is particular to a version), as DSH's host module table hands it over (`require("react")` at run time — never bundled).
 * Declared here because the repository installs no React types for this package.
 */
declare module "react" {
  export type Node = unknown;
  export type Component<P> = (props: P) => Node;
  export function createElement(type: string | Component<any>, props?: Record<string, unknown> | null, ...children: unknown[]): Node;
  export function useState<T>(initial: T | (() => T)): [T, (next: T | ((previous: T) => T)) => void];
  export function useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void;
  export function useCallback<T extends (...args: any[]) => unknown>(fn: T, deps: readonly unknown[]): T;
  export function useRef<T>(initial: T): { current: T };
}
