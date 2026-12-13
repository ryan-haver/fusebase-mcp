export function element<T extends HTMLElement>(selector: string) {
  const value = document.querySelector<T>(selector);
  if (!value) throw new Error("Invalid app layout");
  return value;
}

export function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function label<K extends keyof HTMLElementTagNameMap>(tag: K, text: string, className?: string) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
}

export function theme(value?: string) {
  document.documentElement.dataset.theme = value ?? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
}
