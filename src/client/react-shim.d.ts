declare module "react" {
  export type Key = string | number;
  export type ReactNode =
    | string
    | number
    | boolean
    | null
    | undefined
    | ReactElement
    | Iterable<ReactNode>;

  export interface ReactElement<P = any> {
    type: any;
    props: P;
    key: Key | null;
  }

  export type CSSProperties = Record<string, string | number | undefined>;

  export interface SyntheticEvent<T = any> {
    currentTarget: T;
    target: any;
    preventDefault(): void;
    stopPropagation(): void;
  }

  export interface ChangeEvent<T = any> extends SyntheticEvent<T> {
    target: T & { value: string; checked?: boolean };
  }

  export interface KeyboardEvent<T = any> extends SyntheticEvent<T> {
    key: string;
    shiftKey: boolean;
    ctrlKey: boolean;
    metaKey: boolean;
    altKey: boolean;
    nativeEvent?: { isComposing?: boolean };
  }

  export interface MouseEvent<T = any> extends SyntheticEvent<T> {
    clientX: number;
    clientY: number;
  }

  export type FC<P = Record<string, unknown>> = (props: P) => ReactElement | null;

  export function useState<S>(initialState: S | (() => S)): [S, (value: S | ((prev: S) => S)) => void];
  export function useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void;
  export function useCallback<T extends (...args: any[]) => any>(callback: T, deps: readonly unknown[]): T;
  export function useMemo<T>(factory: () => T, deps: readonly unknown[]): T;
  export function useRef<T>(initialValue: T): { current: T };

  export namespace JSX {
    type Element = ReactElement;
    type ElementType = string | ((props: any) => ReactNode);
    interface IntrinsicAttributes {
      key?: Key | null;
    }
    interface IntrinsicElements {
      [elemName: string]: Record<string, any>;
    }
  }
}

declare module "react/jsx-runtime" {
  import type { JSX as ReactJSX, Key, ReactElement } from "react";
  export { ReactJSX as JSX };
  export const Fragment: unique symbol;
  export function jsx(type: any, props: Record<string, any>, key?: Key): ReactElement;
  export function jsxs(type: any, props: Record<string, any>, key?: Key): ReactElement;
}
