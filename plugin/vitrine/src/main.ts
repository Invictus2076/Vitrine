import { Notice, Platform, Plugin, apiVersion, debounce } from "obsidian";
import { CONTRACT_VERSION, GLASS_VARIABLE_NAMES, HEADING_CLASS_NAMES, glassVariables, headingClasses } from "./css.ts";
import { needsPanelFilter } from "./glass.ts";
import { formatDiagnostics, type ThemeState } from "./diagnostics.ts";
import { Refractor, type RefractionOptions } from "./refraction.ts";
import { VitrineSettingTab } from "./settings-tab.ts";
import { effectiveValues, loadSettings, type VitrineSettings } from "./state.ts";
import { currentWindow, nodeRequire, type MaterialStatus } from "./window-material.ts";

/** Electron's process object, present in Obsidian's desktop renderer. Only the version list is read. */
declare const process: { readonly versions: Readonly<Partial<Record<string, string>>> };

export default class VitrinePlugin extends Plugin {
  declare settings: VitrineSettings;
  materialStatus: MaterialStatus = "off";
  /** The main window's document and every open pop-out window's. Each gets the look. */
  private readonly docs = new Set<Document>();
  /** One refractor per document, since each window has its own panels and filters. */
  private readonly refractors = new Map<Document, Refractor>();
  private addedTranslucentClass = false;
  /** The look updates live; the file is written once changes stop. */
  private readonly saveSoon = debounce(() => void this.saveData(this.settings), 600, true);

  /** The main window's document. The window material only reaches that window. */
  private get mainDoc(): Document {
    return this.app.workspace.containerEl.doc;
  }

  override async onload(): Promise<void> {
    this.settings = loadSettings(await this.loadData());
    this.docs.add(this.mainDoc);
    this.applyLook();
    this.applyMaterial();
    this.app.workspace.onLayoutReady(() => {
      // Pop-out windows restored with the layout were opened before this plugin listened
      this.app.workspace.iterateAllLeaves((leaf) => {
        this.docs.add(leaf.view.containerEl.doc);
      });
      this.applyLook();
    });
    this.registerEvent(
      this.app.workspace.on("window-open", (win) => {
        this.docs.add(win.doc);
        this.applyLook();
      }),
    );
    this.registerEvent(
      this.app.workspace.on("window-close", (win) => {
        this.clearLook(win.doc);
        this.docs.delete(win.doc);
      }),
    );
    this.addSettingTab(new VitrineSettingTab(this.app, this));
    this.addCommand({ id: "copy-diagnostics", name: "Copy diagnostics", callback: () => void this.copyDiagnostics() });

    this.register(() => {
      this.saveSoon.run();
      for (const doc of this.docs) this.clearLook(doc);
      this.docs.clear();
      this.removeMaterial();
    });
  }

  /** Settings changed on disk, for example by Obsidian Sync. */
  override async onExternalSettingsChange(): Promise<void> {
    this.settings = loadSettings(await this.loadData());
    this.applyLook();
    this.applyMaterial();
  }

  /** Applies new settings right away and saves them shortly after. */
  update(next: VitrineSettings): void {
    this.settings = next;
    this.applyLook();
    this.saveSoon();
  }

  /** Passes the look to the theme in every window and starts, retunes or stops refraction there. */
  applyLook(): void {
    const values = effectiveValues(this.settings);
    const classes = Object.entries(headingClasses(this.settings.headings));
    const variables = Object.entries(glassVariables(values));
    const options: RefractionOptions = { strength: values.refraction, bezel: values.bezel, fringe: values.fringe };
    const refract = needsPanelFilter(values);

    for (const doc of this.docs) {
      for (const [name, on] of classes) doc.body.classList.toggle(name, on);
      for (const [name, value] of variables) doc.body.style.setProperty(name, value);

      // Refraction waits for the layout, so its first scan finds the status bar
      if (!this.app.workspace.layoutReady) continue;
      const refractor = this.refractors.get(doc);
      if (refract && refractor) {
        refractor.setOptions(options);
      } else if (refract) {
        const started = new Refractor(doc, options);
        started.start();
        this.refractors.set(doc, started);
      } else if (refractor) {
        refractor.stop();
        this.refractors.delete(doc);
      }
    }
  }

  /** Removes the look and refraction from one window. */
  private clearLook(doc: Document): void {
    this.refractors.get(doc)?.stop();
    this.refractors.delete(doc);
    HEADING_CLASS_NAMES.forEach((name) => doc.body.classList.remove(name));
    GLASS_VARIABLE_NAMES.forEach((name) => doc.body.style.removeProperty(name));
  }

  /** Windows only. Asks the OS for the chosen material and marks the main window's body translucent for the theme. */
  applyMaterial(): void {
    if (!Platform.isWin) {
      this.materialStatus = "unsupported-os";
      return;
    }
    if (this.settings.material === "none") {
      this.removeMaterial();
      this.materialStatus = "off";
      return;
    }
    const win = currentWindow();
    if (!win) {
      this.materialStatus = "no-api";
      return;
    }
    try {
      win.setBackgroundMaterial(this.settings.material);
    } catch (error) {
      console.error("Vitrine: could not set the window material", error);
      this.materialStatus = "failed";
      return;
    }
    this.materialStatus = "on";
    const body = this.mainDoc.body;
    if (!body.classList.contains("is-translucent")) {
      body.classList.add("is-translucent");
      this.addedTranslucentClass = true;
    }
  }

  /** Whether the Vitrine theme is active and speaks the same contract version. */
  themeState(): { state: ThemeState; contract: string } {
    const contract = activeWindow.getComputedStyle(activeDocument.body).getPropertyValue("--vt-contract").trim();
    if (!contract) return { state: "missing", contract };
    return { state: contract === String(CONTRACT_VERSION) ? "active" : "mismatch", contract };
  }

  async copyDiagnostics(): Promise<void> {
    const doc = activeDocument;
    const sample = (selector: string) => {
      const el = doc.querySelector(selector);
      if (!el) return "not on screen" as const;
      const s = el.win.getComputedStyle(el);
      return { "backdrop-filter": s.backdropFilter, "background-color": s.backgroundColor, "border-radius": s.borderRadius };
    };
    let os = Platform.isWin ? "Windows" : Platform.isMacOS ? "macOS" : Platform.isLinux ? "Linux" : "unknown";
    try {
      const nodeOs = nodeRequire("os") as { type(): string; release(): string };
      os = `${nodeOs.type()} ${nodeOs.release()}`;
    } catch {
      /* not available */
    }
    const refractors = [...this.refractors.values()];
    const report = formatDiagnostics({
      pluginVersion: this.manifest.version,
      obsidianVersion: apiVersion,
      electron: process.versions.electron ?? "unknown",
      chrome: process.versions.chrome ?? "unknown",
      os,
      colourScheme: doc.body.classList.contains("theme-light") ? "light" : "dark",
      theme: this.themeState(),
      material: {
        requested: this.settings.material,
        status: this.materialStatus,
        translucentClass: this.mainDoc.body.classList.contains("is-translucent"),
        addedByVitrine: this.addedTranslucentClass,
      },
      settings: this.settings,
      effective: effectiveValues(this.settings),
      refraction: {
        running: refractors.length > 0,
        panels: refractors.reduce((sum, r) => sum + r.panelCount, 0),
        cachedMaps: refractors.reduce((sum, r) => sum + r.cachedMaps, 0),
      },
      samples: { "Status bar": sample(".status-bar"), "Active tab": sample(".workspace-tab-header.is-active .workspace-tab-header-inner") },
    });
    await navigator.clipboard.writeText(report);
    new Notice("Vitrine diagnostics copied to the clipboard.");
  }

  private removeMaterial(): void {
    if (this.materialStatus === "on") {
      try {
        currentWindow()?.setBackgroundMaterial("none");
      } catch (error) {
        console.error("Vitrine: could not clear the window material", error);
      }
    }
    if (this.addedTranslucentClass) {
      this.mainDoc.body.classList.remove("is-translucent");
      this.addedTranslucentClass = false;
    }
  }
}
