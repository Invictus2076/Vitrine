import { GLASS_SELECTOR } from "./css.ts";
import { displacementPixels } from "./displacement.ts";
import { channelScales } from "./glass.ts";

const SVG_NS = "http://www.w3.org/2000/svg";

/** Built maps are reused across panels of the same size and edge width; 24 covers normal use. */
const MAP_CACHE_LIMIT = 24;

/** Wait this long after the last edge-width change before redrawing maps, so dragging a slider stays smooth. */
const REBUILD_DELAY_MS = 150;

export interface RefractionOptions {
  /** feDisplacementMap scale for the red channel. */
  strength: number;
  /** Width of the bending band along each edge, in px. */
  bezel: number;
  /** How far green and blue are scaled down from red, in percent per step. */
  fringe: number;
}

interface Tracked {
  filter: SVGFilterElement;
  image: SVGFEImageElement;
  maps: SVGFEDisplacementMapElement[];
  width: number;
  height: number;
}

/**
 * Gives every floating panel in one document its own SVG displacement filter and points the
 * panel's `--lg-refract` custom property at it. The theme puts that property into the panel's
 * `backdrop-filter`. Each panel needs its own filter because the map has to match its size.
 *
 * The filter also carries the blur: in a translucent Windows window, `blur()` alone draws nothing
 * behind a panel, but the same blur works when the chain includes this filter, even at strength 0.
 */
export class Refractor {
  private readonly tracked = new Map<HTMLElement, Tracked>();
  private readonly mapCache = new Map<string, string>();
  private readonly pending = new Set<HTMLElement>();
  private readonly svg: SVGSVGElement;
  private readonly resizeObserver: ResizeObserver;
  private readonly mutationObserver: MutationObserver;
  private frame = 0;
  /** The window the pending frame was requested from, so it can be cancelled there. */
  private frameWindow: Window = window;
  private rebuildTimer = 0;
  private nextId = 0;

  constructor(private readonly doc: Document, private options: RefractionOptions) {
    // styles.css keeps the holder out of the layout
    this.svg = this.svgElement("svg", { class: "lg-refraction-defs", "aria-hidden": "true", width: 0, height: 0 }) as SVGSVGElement;
    this.svg.appendChild(this.svgElement("defs", {}));
    this.resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) this.schedule(entry.target as HTMLElement);
    });
    // subtree: menus, modals, popovers and notices are added at different depths under <body>
    this.mutationObserver = new MutationObserver((mutations) => this.onMutations(mutations));
  }

  get panelCount(): number {
    return this.tracked.size;
  }

  get cachedMaps(): number {
    return this.mapCache.size;
  }

  start(): void {
    this.doc.body.appendChild(this.svg);
    this.mutationObserver.observe(this.doc.body, { childList: true, subtree: true });
    this.scan(this.doc.body);
  }

  stop(): void {
    this.frameWindow.cancelAnimationFrame(this.frame);
    this.frame = 0;
    window.clearTimeout(this.rebuildTimer);
    this.mutationObserver.disconnect();
    this.resizeObserver.disconnect();
    for (const element of [...this.tracked.keys()]) this.untrack(element);
    this.svg.remove();
    this.mapCache.clear();
  }

  setOptions(options: RefractionOptions): void {
    const bezelChanged = options.bezel !== this.options.bezel;
    this.options = options;
    for (const { maps } of this.tracked.values()) this.setScales(maps);
    if (!bezelChanged) return;
    window.clearTimeout(this.rebuildTimer);
    this.rebuildTimer = window.setTimeout(() => {
      this.mapCache.clear();
      for (const [element, entry] of this.tracked) {
        entry.width = 0;
        entry.height = 0;
        this.schedule(element);
      }
    }, REBUILD_DELAY_MS);
  }

  private onMutations(mutations: MutationRecord[]): void {
    let removed = false;
    for (const mutation of mutations) {
      mutation.addedNodes.forEach((node) => this.scan(node));
      removed ||= mutation.removedNodes.length > 0;
    }
    if (!removed) return;
    for (const element of [...this.tracked.keys()]) {
      if (!element.isConnected) this.untrack(element);
    }
  }

  private scan(node: Node): void {
    if (!node.instanceOf(HTMLElement) || this.svg.contains(node)) return;
    if (node.matches(GLASS_SELECTOR)) this.track(node);
    node.querySelectorAll<HTMLElement>(GLASS_SELECTOR).forEach((element) => this.track(element));
  }

  private track(element: HTMLElement): void {
    if (this.tracked.has(element)) return;
    const id = `lg-refract-${++this.nextId}`;

    const filter = this.svgElement("filter", {
      id,
      x: 0,
      y: 0,
      width: "100%",
      height: "100%",
      "color-interpolation-filters": "sRGB",
    }) as SVGFilterElement;
    const image = this.svgElement("feImage", { x: 0, y: 0, preserveAspectRatio: "none", result: "map" }) as SVGFEImageElement;
    const channels = ["r", "g", "b"] as const;
    const maps = channels.map((channel) =>
      this.svgElement("feDisplacementMap", {
        in: "SourceGraphic",
        in2: "map",
        xChannelSelector: "R",
        yChannelSelector: "G",
        result: `d${channel}`,
      }) as SVGFEDisplacementMapElement,
    );
    this.setScales(maps);

    // Keep one colour channel from each displaced copy, then add the three back together
    const keep = {
      r: "1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0",
      g: "0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0",
      b: "0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0",
    };
    filter.append(
      image,
      ...maps,
      ...channels.map((channel) =>
        this.svgElement("feColorMatrix", { in: `d${channel}`, type: "matrix", values: keep[channel], result: channel }),
      ),
      this.svgElement("feComposite", { in: "r", in2: "g", operator: "arithmetic", k2: 1, k3: 1, result: "rg" }),
      this.svgElement("feComposite", { in: "rg", in2: "b", operator: "arithmetic", k2: 1, k3: 1 }),
    );
    this.svg.firstElementChild!.appendChild(filter);

    this.tracked.set(element, { filter, image, maps, width: 0, height: 0 });
    this.resizeObserver.observe(element);
    element.style.setProperty("--lg-refract", `url("#${id}")`);
    this.schedule(element);
  }

  private untrack(element: HTMLElement): void {
    const entry = this.tracked.get(element);
    if (!entry) return;
    this.resizeObserver.unobserve(element);
    entry.filter.remove();
    element.style.removeProperty("--lg-refract");
    this.tracked.delete(element);
    this.pending.delete(element);
  }

  /** Coalesces resize notifications into one update per element per frame. */
  private schedule(element: HTMLElement): void {
    this.pending.add(element);
    if (this.frame) return;
    // The element's own window, so panels in a popout window keep updating
    this.frameWindow = element.win;
    this.frame = this.frameWindow.requestAnimationFrame(() => {
      this.frame = 0;
      for (const target of this.pending) this.resize(target);
      this.pending.clear();
    });
  }

  private resize(element: HTMLElement): void {
    const entry = this.tracked.get(element);
    const width = element.offsetWidth;
    const height = element.offsetHeight;
    if (!entry || !width || !height || (width === entry.width && height === entry.height)) return;
    entry.image.setAttribute("href", this.mapUrl(width, height));
    entry.image.setAttribute("width", String(width));
    entry.image.setAttribute("height", String(height));
    entry.width = width;
    entry.height = height;
  }

  private mapUrl(width: number, height: number): string {
    const { bezel } = this.options;
    const key = `${width}x${height}@${bezel}`;
    const cached = this.mapCache.get(key);
    if (cached) return cached;

    const canvas = createEl("canvas");
    canvas.width = width;
    canvas.height = height;
    canvas.getContext("2d")!.putImageData(new ImageData(displacementPixels(width, height, bezel), width, height), 0, 0);
    const url = canvas.toDataURL("image/png");

    if (this.mapCache.size >= MAP_CACHE_LIMIT) this.mapCache.delete(this.mapCache.keys().next().value!);
    this.mapCache.set(key, url);
    return url;
  }

  private setScales(maps: SVGFEDisplacementMapElement[]): void {
    const scales = channelScales(this.options.strength, this.options.fringe);
    maps.forEach((map, i) => map.setAttribute("scale", String(scales[i])));
  }

  private svgElement(tag: string, attributes: Record<string, string | number>): SVGElement {
    const element = this.doc.createElementNS(SVG_NS, tag);
    for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, String(value));
    return element;
  }
}
