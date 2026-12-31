import { useEffect, type ComponentType, type ReactNode } from "react";
import { NextIntlClientProvider } from "next-intl";
import { vi } from "vitest";
import messages from "@/messages/en";
import { memoryStorage } from "./storage";

/**
 * Mounts a page for real (state, effects, unmounting) without a browser. React gets the few DOM calls it needs to hold
 * a tree; nothing is laid out or clicked. A test therefore replaces the page's components with `stub`s, and
 * reads the props the page gives them, and calls them, through `shown`.
 */
class TreeNode {
  parentNode: TreeNode | null = null;
  childNodes: TreeNode[] = [];
  style = { setProperty() {} };
  namespaceURI = "http://www.w3.org/1999/xhtml";
  textContent = "";
  constructor(
    readonly nodeType: number,
    readonly nodeName: string,
    readonly ownerDocument: TreeDocument | null
  ) {}
  get tagName(): string {
    return this.nodeName;
  }
  get firstChild(): TreeNode | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): TreeNode | null {
    return this.childNodes.at(-1) ?? null;
  }
  get nextSibling(): TreeNode | null {
    const siblings = this.parentNode?.childNodes ?? [];
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }
  insertBefore(child: TreeNode, before: TreeNode | null): TreeNode {
    child.parentNode?.removeChild(child);
    this.childNodes.splice(before ? this.childNodes.indexOf(before) : this.childNodes.length, 0, child);
    child.parentNode = this;
    return child;
  }
  appendChild(child: TreeNode): TreeNode {
    return this.insertBefore(child, null);
  }
  removeChild(child: TreeNode): TreeNode {
    this.childNodes = this.childNodes.filter((node) => node !== child);
    child.parentNode = null;
    return child;
  }
  focus() {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }
  setAttribute() {}
  removeAttribute() {}
  addEventListener() {}
  removeEventListener() {}
}

class TreeDocument extends TreeNode {
  activeElement: TreeNode | null = null;
  visibilityState = "visible";
  defaultView: unknown;
  constructor() {
    super(9, "#document", null);
  }
  createElement(name: string) {
    return new TreeNode(1, name.toUpperCase(), this);
  }
  createElementNS(_namespace: string, name: string) {
    return new TreeNode(1, name, this);
  }
  createTextNode(nodeValue: string) {
    return Object.assign(new TreeNode(3, "#text", this), { nodeValue });
  }
}

/** The browser as the page sees it; a test may change `navigator.onLine` or the window's size. */
export const browser = {
  document: new TreeDocument(),
  navigator: { onLine: true, userAgent: "test" },
  location: { pathname: "/", search: "", origin: "http://localhost" },
  innerWidth: 390,
  innerHeight: 844,
  HTMLIFrameElement: class {},
  addEventListener() {},
  removeEventListener() {},
  localStorage: memoryStorage(),
};
browser.document.defaultView = browser;

/** The props of the stubs on screen, by name. */
export const shown = new Map<string, Record<string, any>>();

/** A component that shows nothing and keeps its latest props in `shown` while it is mounted. */
export function stub(name: string | ((props: Record<string, any>) => string)): ComponentType<Record<string, any>> {
  return function Stub(props) {
    const key = typeof name === "string" ? name : name(props);
    useEffect(() => {
      shown.set(key, props);
      return () => void shown.delete(key);
    });
    return null;
  };
}

/** A component that only shows what it is given. */
export const passThrough = ({ children }: { children?: ReactNode }) => children;

export async function mount(node: ReactNode): Promise<{ unmount: () => void }> {
  vi.stubGlobal("window", browser);
  vi.stubGlobal("document", browser.document);
  vi.stubGlobal("navigator", browser.navigator);
  vi.stubGlobal("localStorage", browser.localStorage);
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(browser.document.createElement("div") as unknown as Element);
  root.render(
    <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
      {node}
    </NextIntlClientProvider>
  );
  return { unmount: () => root.unmount() };
}
