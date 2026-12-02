import { RouteConflictError } from './error.ts';
import type { ConflictStrategy, HTTPMethod } from './types.ts';

export interface RouteMatch<T> {
  store: T;
  params: Record<string, string>;
  route: string;
}

export interface FastRouteMatch<T> {
  store: T | null;
  params: Record<string, string> | null;
  route: string;
}

interface RadixNode<T> {
  segment: string;
  staticChildren: Map<string, RadixNode<T>> | null;
  paramChild: RadixNode<T> | null;
  paramName: string | null;
  wildcardChild: RadixNode<T> | null;
  wildcardName: string | null;
  store: T | null;
  route: string | null;
}

function createNode<T>(segment = ''): RadixNode<T> {
  return {
    segment,
    staticChildren: null,
    paramChild: null,
    paramName: null,
    wildcardChild: null,
    wildcardName: null,
    store: null,
    route: null,
  };
}

function decodeSegment(value: string): string {
  if (value.indexOf('%') === -1) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function normalizeRoutePath(path: string): string {
  if (!path || path === '/') return '/';
  let normalized = path.charCodeAt(0) === 47 ? path : '/' + path;
  if (normalized.length > 1 && normalized.charCodeAt(normalized.length - 1) === 47) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

const OPTIONAL_PARAM_RE = /\/:([^/]+)\?(?=\/|$)/;

/**
 * Expands optional parameters (e.g. `/users/:id?`) into concrete route variants
 * (`/users` and `/users/:id`) so matching stays zero-backtrack for optional segments.
 */
export function expandOptionalParams(path: string): string[] {
  const match = OPTIONAL_PARAM_RE.exec(path);
  if (!match) return [normalizeRoutePath(path)];

  const before = path.slice(0, match.index);
  const paramName = match[1]!;
  const after = path.slice(match.index + match[0].length);

  const withoutParam = expandOptionalParams((before || '/') + after);
  const withParam = expandOptionalParams(`${before}/:${paramName}${after}`);

  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of [...withoutParam, ...withParam]) {
    const norm = normalizeRoutePath(p);
    if (!seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

export interface HybridRouterOptions {
  strictPath?: boolean;
  onConflict?: ConflictStrategy;
}

export class HybridRouter<T> {
  private readonly strictPath: boolean;
  private readonly onConflict: ConflictStrategy;

  // Tier 1: O(1) static route lookup: method -> path -> { store, route }
  private readonly staticRoutes = new Map<
    string,
    Map<string, { store: T; route: string }>
  >();

  // Tier 2: Per-method radix tree for dynamic and wildcard routes
  private readonly trees = new Map<string, RadixNode<T>>();

  readonly hasMethod = new Set<string>();

  constructor(options: HybridRouterOptions = {}) {
    this.strictPath = options.strictPath ?? false;
    this.onConflict = options.onConflict ?? 'error';
  }

  private handleConflict(message: string): boolean {
    if (this.onConflict === 'error') {
      throw new RouteConflictError(message);
    }
    if (this.onConflict === 'warn') {
      console.warn(`[zee] ${message}`);
    }
    return this.onConflict === 'ignore';
  }

  add(method: HTTPMethod | 'WS', rawPath: string, store: T): void {
    const variants = expandOptionalParams(rawPath);
    for (let i = 0; i < variants.length; i++) {
      this.addSingle(method, variants[i]!, rawPath, store);
    }
  }

  private addSingle(
    method: string,
    path: string,
    displayRoute: string,
    store: T
  ): void {
    this.hasMethod.add(method);

    const isDynamic = path.indexOf(':') !== -1 || path.indexOf('*') !== -1;

    if (!isDynamic) {
      let methodMap = this.staticRoutes.get(method);
      if (!methodMap) {
        methodMap = new Map();
        this.staticRoutes.set(method, methodMap);
      }

      if (methodMap.has(path)) {
        const skip = this.handleConflict(
          `Duplicate static route registered: ${method} ${path}`
        );
        if (skip) return;
      }

      methodMap.set(path, { store, route: displayRoute });
      return;
    }

    let root = this.trees.get(method);
    if (!root) {
      root = createNode<T>();
      this.trees.set(method, root);
    }

    const segments = path === '/' ? [] : path.slice(1).split('/');
    let node = root;

    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!;

      if (seg.charCodeAt(0) === 42) {
        // Wildcard `*` or `*name` — must be terminal
        if (i !== segments.length - 1) {
          throw new RouteConflictError(
            `Wildcard segment "${seg}" must be the final segment in "${path}"`
          );
        }
        const wildcardName = seg.length > 1 ? seg.slice(1) : '*';
        if (node.wildcardChild) {
          if (node.wildcardChild.wildcardName !== wildcardName) {
            this.handleConflict(
              `Conflicting wildcard names "${node.wildcardChild.wildcardName}" and "${wildcardName}" at ${method} ${path}`
            );
          }
          if (node.wildcardChild.store !== null) {
            const skip = this.handleConflict(
              `Duplicate wildcard route registered: ${method} ${path}`
            );
            if (skip) return;
          }
          node.wildcardChild.store = store;
          node.wildcardChild.route = displayRoute;
          return;
        }
        const child = createNode<T>(seg);
        child.wildcardName = wildcardName;
        child.store = store;
        child.route = displayRoute;
        node.wildcardChild = child;
        return;
      }

      if (seg.charCodeAt(0) === 58) {
        // Dynamic param `:name`
        const paramName = seg.slice(1);
        if (!paramName) {
          throw new RouteConflictError(
            `Empty parameter name in route "${path}"`
          );
        }
        if (node.paramChild) {
          if (node.paramChild.paramName !== paramName) {
            this.handleConflict(
              `Conflicting parameter names ":${node.paramChild.paramName}" and ":${paramName}" at ${method} ${path}`
            );
          }
          node = node.paramChild;
        } else {
          const child = createNode<T>(seg);
          child.paramName = paramName;
          node.paramChild = child;
          node = child;
        }
      } else {
        // Static segment inside dynamic path
        if (!node.staticChildren) {
          node.staticChildren = new Map();
        }
        let child = node.staticChildren.get(seg);
        if (!child) {
          child = createNode<T>(seg);
          node.staticChildren.set(seg, child);
        }
        node = child;
      }
    }

    if (node.store !== null) {
      const skip = this.handleConflict(
        `Duplicate dynamic route registered: ${method} ${path}`
      );
      if (skip) return;
    }

    node.store = store;
    node.route = displayRoute;
  }

  getStaticLookup(
    method: string
  ): Map<string, { store: T; route: string }> | undefined {
    return this.staticRoutes.get(method);
  }

  /**
   * Zero-allocation-wrapper route lookup for the compiled hot path.
   * Sets `out.params = null` on static matches so zero-context routes avoid `{}` allocations.
   */
  matchFast(method: string, rawPath: string, out: FastRouteMatch<T>): boolean {
    const path =
      !this.strictPath &&
      rawPath.length > 1 &&
      rawPath.charCodeAt(rawPath.length - 1) === 47
        ? rawPath.slice(0, -1)
        : rawPath;

    // Tier 1: Static O(1) Map
    const staticMap = this.staticRoutes.get(method);
    if (staticMap !== undefined) {
      const hit = staticMap.get(path);
      if (hit !== undefined) {
        out.store = hit.store;
        out.params = null;
        out.route = hit.route;
        return true;
      }
      if (path.indexOf('%') !== -1) {
        const decoded = decodeSegment(path);
        const decodedHit = staticMap.get(decoded);
        if (decodedHit !== undefined) {
          out.store = decodedHit.store;
          out.params = null;
          out.route = decodedHit.route;
          return true;
        }
      }
    }

    // Tier 2: Dynamic / Wildcard Radix Tree
    const root = this.trees.get(method);
    if (root === undefined) return false;

    if (path === '/') {
      if (root.store !== null) {
        out.store = root.store;
        out.params = null;
        out.route = root.route!;
        return true;
      }
      if (root.wildcardChild !== null && root.wildcardChild.store !== null) {
        out.store = root.wildcardChild.store;
        out.params = { [root.wildcardChild.wildcardName!]: '' };
        out.route = root.wildcardChild.route!;
        return true;
      }
      return false;
    }

    const params: Record<string, string> = {};
    const matched = this.matchNodeIterative(root, path, params);
    if (matched === null) return false;

    out.store = matched.store!;
    out.params = params;
    out.route = matched.route!;
    return true;
  }

  find(method: string, rawPath: string): RouteMatch<T> | null {
    const out: FastRouteMatch<T> = { store: null, params: null, route: '' };
    if (!this.matchFast(method, rawPath, out)) return null;
    return {
      store: out.store!,
      params: out.params ?? {},
      route: out.route,
    };
  }

  private matchNodeIterative(
    root: RadixNode<T>,
    path: string,
    params: Record<string, string>
  ): RadixNode<T> | null {
    interface BacktrackFrame<N> {
      readonly isWildcard: boolean;
      readonly node: RadixNode<N>;
      readonly start: number;
      readonly seg: string;
      readonly undoDepth: number;
    }

    let node: RadixNode<T> = root;
    let start = 1;
    let btStack: BacktrackFrame<T>[] | null = null;
    let undoKeys: string[] | null = null;
    let undoPrev: (string | undefined)[] | null = null;
    let undoHad: boolean[] | null = null;

    while (true) {
      if (start > path.length) {
        if (node.store !== null) return node;
        if (node.wildcardChild !== null && node.wildcardChild.store !== null) {
          params[node.wildcardChild.wildcardName!] = '';
          return node.wildcardChild;
        }
      } else {
        const slashIdx = path.indexOf('/', start);
        const end = slashIdx === -1 ? path.length : slashIdx;
        const rawSeg = path.slice(start, end);
        const seg = rawSeg.indexOf('%') !== -1 ? decodeSegment(rawSeg) : rawSeg;
        const nextStart = slashIdx === -1 ? path.length + 1 : slashIdx + 1;

        const staticChild =
          node.staticChildren !== null ? node.staticChildren.get(seg) : undefined;
        const canParam = node.paramChild !== null && seg.length > 0;
        const canWild =
          node.wildcardChild !== null && node.wildcardChild.store !== null;

        if (staticChild !== undefined) {
          if (canWild || canParam) {
            if (btStack === null) btStack = [];
            const depth = undoKeys !== null ? undoKeys.length : 0;
            if (canWild) {
              btStack.push({
                isWildcard: true,
                node: node.wildcardChild!,
                start,
                seg: '',
                undoDepth: depth,
              });
            }
            if (canParam) {
              btStack.push({
                isWildcard: false,
                node: node.paramChild!,
                start: nextStart,
                seg,
                undoDepth: depth,
              });
            }
          }
          node = staticChild;
          start = nextStart;
          continue;
        }

        if (canParam) {
          if (canWild) {
            if (btStack === null) btStack = [];
            btStack.push({
              isWildcard: true,
              node: node.wildcardChild!,
              start,
              seg: '',
              undoDepth: undoKeys !== null ? undoKeys.length : 0,
            });
          }
          const paramName = node.paramChild!.paramName!;
          if (btStack !== null && btStack.length > 0) {
            if (undoKeys === null) {
              undoKeys = [];
              undoPrev = [];
              undoHad = [];
            }
            const had = Object.prototype.hasOwnProperty.call(params, paramName);
            undoKeys.push(paramName);
            undoPrev!.push(had ? params[paramName] : undefined);
            undoHad!.push(had);
          }
          params[paramName] = seg;
          node = node.paramChild!;
          start = nextStart;
          continue;
        }

        if (canWild) {
          const rest = path.slice(start);
          params[node.wildcardChild!.wildcardName!] =
            rest.indexOf('%') !== -1
              ? rest.split('/').map(decodeSegment).join('/')
              : rest;
          return node.wildcardChild!;
        }
      }

      if (btStack === null || btStack.length === 0) {
        return null;
      }

      const cp = btStack.pop()!;
      if (undoKeys !== null) {
        while (undoKeys.length > cp.undoDepth) {
          const k = undoKeys.pop()!;
          const prev = undoPrev!.pop();
          const had = undoHad!.pop()!;
          if (had) params[k] = prev!;
          else delete params[k];
        }
      }

      if (cp.isWildcard) {
        const rest = path.slice(cp.start);
        params[cp.node.wildcardName!] =
          rest.indexOf('%') !== -1
            ? rest.split('/').map(decodeSegment).join('/')
            : rest;
        return cp.node;
      }

      const paramName = cp.node.paramName!;
      if (btStack.length > 0) {
        if (undoKeys === null) {
          undoKeys = [];
          undoPrev = [];
          undoHad = [];
        }
        const had = Object.prototype.hasOwnProperty.call(params, paramName);
        undoKeys.push(paramName);
        undoPrev!.push(had ? params[paramName] : undefined);
        undoHad!.push(had);
      }
      params[paramName] = cp.seg;
      node = cp.node;
      start = cp.start;
    }
  }
}
