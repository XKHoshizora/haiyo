// The owner's two components (src/vendor/hoshizora-design) as every test file sees them (tests/setup.js): jsdom has no canvas, no
// IntersectionObserver, no ResizeObserver and no matchMedia, and the indicator's own copy of its words would stand beside the page's.
// These stand-ins draw nothing and say nothing; they keep what the page tells them, for the tests to read. The real components run
// through the page's wrappers in tests/hoshizora-components.test.jsx.

/** Every loader made since the test began, in order. */
export const loaders = [];
/** Every indicator made since the test began, in order. */
export const indicators = [];

export class AiImageLoader {
  constructor(container, options) {
    this.options = options;
    /** What it was told, in order: `["start"]`, `["resolve", src]`, `["fail"]`. */
    this.calls = [];
    this.destroyed = false;
    this.root = document.createElement("div");
    this.root.className = "ail";
    container.appendChild(this.root);
    loaders.push(this);
  }

  start() {
    this.calls.push(["start"]);
    return {
      resolve: (src) => this.calls.push(["resolve", src]),
      // (As the component: its failure is said to `onError` at once.)
      fail: () => {
        this.calls.push(["fail"]);
        this.options.onError?.(new Error("failed"));
      },
      setStage: (text) => this.calls.push(["setStage", text]),
      setProgress: (p) => this.calls.push(["setProgress", p]),
    };
  }

  /** The test's hand: the picture it was given has developed (the component's `onComplete`). */
  finish() {
    this.options.onComplete?.();
  }

  /** The test's hand: its 重新生成 pressed (the component calls `onRetry`, given only for the owner); false when it has none. */
  press() {
    if (typeof this.options.onRetry !== "function") return false;
    this.options.onRetry();
    return true;
  }

  destroy() {
    this.destroyed = true;
    this.root.remove();
  }
}

export class AiTypingIndicator {
  constructor(container, options) {
    this.options = { ...options };
    this.destroyed = false;
    this.el = document.createElement("div");
    this.el.className = "ati-root";
    this.show();
    container.appendChild(this.el);
    indicators.push(this);
  }

  /** What it shows, on its element: `data-label`, `data-icon` (none for its `wave`), `data-variant` (no text: the page gives the words). */
  show() {
    this.el.dataset.label = this.options.label;
    if (this.options.icon === undefined) delete this.el.dataset.icon;
    else this.el.dataset.icon = this.options.icon;
    this.el.dataset.variant = this.options.variant;
  }

  update(next) {
    Object.assign(this.options, next);
    this.show();
  }

  destroy() {
    this.destroyed = true;
    this.el.remove();
  }
}
