import { App, DropdownComponent, Notice, Platform, PluginSettingTab, Setting, type SettingDefinition, type SettingDefinitionItem } from "obsidian";
import {
  MODE_FIELDS, PRESETS, PRESET_IDS, READABILITY_FLOORS, SHARED_FIELDS,
  type FieldSpec, type Mode, type ModeKey, type PresetId, type SharedKey,
} from "./glass.ts";
import type VitrinePlugin from "./main.ts";
import { chosenValues, editValue, resetToBase, selectCustom, selectPreset, type HeadingSettings, type ValueTarget } from "./state.ts";

const MATERIAL_PROBLEMS: Partial<Record<string, string>> = {
  "no-api": "Couldn't reach Obsidian's window controls, so the window stays solid.",
  failed: "Windows refused the material, so the window stays solid. Copy diagnostics below for details.",
};

const SHARED_GROUPS: { heading: string; keys: SharedKey[] }[] = [
  { heading: "Panels", keys: ["blur", "saturation", "radius"] },
  { heading: "Refraction", keys: ["refraction", "bezel", "fringe"] },
];

type HeadingFlag = Exclude<keyof HeadingSettings, "levels">;
type FlagKey = "material" | "panelBlur" | "refractionEnabled" | "showAdvanced";

/**
 * Control keys, read and written by getControlValue and setControlValue:
 * a top-level flag, `heading.<level or flag>`, `shared.<key>` or `<mode>.<key>` for the glass values.
 */
const sharedKey = (key: SharedKey) => `shared.${key}`;
const modeKey = (mode: Mode, key: ModeKey) => `${mode}.${key}`;
const headingKey = (key: number | HeadingFlag) => `heading.${key}`;

/** A row that only shows a warning, for the theme check and the window material. */
function warning(name: string, text: () => string | undefined): SettingDefinition {
  return {
    name,
    searchable: false,
    visible: () => !!text(),
    render: (setting) => {
      setting.setName(name).setDesc(text() ?? "");
      setting.descEl.addClass("mod-warning");
    },
  };
}

export class VitrineSettingTab extends PluginSettingTab {
  private lookDropdown: DropdownComponent | null = null;
  private lookSetting: Setting | null = null;

  constructor(app: App, private readonly plugin: VitrinePlugin) {
    super(app, plugin);
  }

  override getSettingDefinitions(): SettingDefinitionItem[] {
    const { plugin } = this;
    const isCustom = () => plugin.settings.look === "custom";
    const advanced = () => plugin.settings.showAdvanced;
    const mode: Mode = activeDocument.body.classList.contains("theme-light") ? "light" : "dark";

    return [
      warning("Theme", () => this.themeWarning()),
      {
        type: "group",
        heading: "Look",
        items: [
          {
            name: "Preset",
            render: (setting) => {
              this.lookSetting = setting;
              setting.addDropdown((dropdown) => {
                this.lookDropdown = dropdown;
                dropdown.onChange((value) => {
                  const next = value === "custom" ? selectCustom(plugin.settings) : selectPreset(plugin.settings, value as PresetId);
                  plugin.update(next);
                  this.update();
                });
              });
              this.refreshLook();
            },
          },
          {
            name: "Reset to preset",
            desc: "Go back to the preset your Custom look started from. Custom stays saved and can be picked again.",
            visible: isCustom,
            render: (setting) => {
              setting.addButton((button) =>
                button.setButtonText("Reset to preset").onClick(() => {
                  plugin.update(resetToBase(plugin.settings));
                  this.update();
                }),
              );
            },
          },
          {
            name: "Show advanced settings",
            desc: "Fine-tune the glass. Moving any slider saves your changes as the Custom look.",
            control: { type: "toggle", key: "showAdvanced" },
          },
        ],
      },
      ...SHARED_GROUPS.map((group): SettingDefinitionItem => ({
        type: "group",
        heading: group.heading,
        visible: advanced,
        items: group.keys.map((key) => this.slider(SHARED_FIELDS[key], sharedKey(key))),
      })),
      {
        type: "group",
        heading: `Colours in ${mode} mode`,
        visible: advanced,
        items: [
          {
            name: `These apply to ${mode} mode only`,
            desc: `Switch Obsidian to ${mode === "dark" ? "light" : "dark"} mode to edit that mode's values.`,
            searchable: false,
          },
          ...this.modeSliders(mode),
        ],
      },
      {
        type: "group",
        heading: "Window",
        visible: Platform.isWin,
        items: [
          {
            name: "Window material",
            desc: "Acrylic shows the desktop wallpaper blurred behind Obsidian. Mica only picks up its colour. Needs Windows 11 22H2 or later, with transparency effects turned on.",
            control: { type: "dropdown", key: "material", options: { acrylic: "Acrylic", mica: "Mica", tabbed: "Mica Alt", none: "Off" } },
          },
          warning("Window material problem", () => MATERIAL_PROBLEMS[plugin.materialStatus]),
        ],
      },
      {
        type: "group",
        heading: "Performance",
        items: [
          {
            name: "Panel blur",
            desc: "Blur what is behind panels. Turn off on slower computers; the rest of the look stays.",
            control: { type: "toggle", key: "panelBlur" },
          },
          {
            name: "Refraction",
            desc: "Bend what is behind panels at their edges. Turn off on slower computers; the rest of the look stays.",
            control: { type: "toggle", key: "refractionEnabled" },
          },
        ],
      },
      {
        type: "group",
        heading: "Glass headings",
        items: [
          ...([1, 2, 3, 4, 5, 6] as const).map((level): SettingDefinition => ({
            name: `Heading ${level}`,
            control: { type: "toggle", key: headingKey(level) },
          })),
          { name: "Note title", desc: "The title shown above each note.", control: { type: "toggle", key: headingKey("noteTitle") } },
          { name: "In editing view", desc: "Live Preview and source mode.", control: { type: "toggle", key: headingKey("inEditingView") } },
          { name: "In reading view", control: { type: "toggle", key: headingKey("inReadingView") } },
          {
            name: "Colour in the glass",
            desc: "Tint glass headings with a cyan, blue, purple, pink and orange spectrum.",
            control: { type: "toggle", key: headingKey("spectrum") },
          },
        ],
      },
      {
        type: "group",
        heading: "Help",
        items: [
          {
            name: "Copy diagnostics",
            desc: "Copies a short report about your setup to the clipboard, to paste into a bug report. Nothing is sent anywhere.",
            render: (setting) => {
              setting.addButton((button) => button.setButtonText("Copy").onClick(() => void plugin.copyDiagnostics()));
            },
          },
        ],
      },
    ];
  }

  override getControlValue(key: string): unknown {
    const { settings } = this.plugin;
    const [scope, name] = key.split(".") as [string, string | undefined];
    if (name === undefined) return settings[scope as FlagKey];
    if (scope === "heading") {
      const level = Number(name);
      return Number.isInteger(level) ? settings.headings.levels[level as 1] : settings.headings[name as HeadingFlag];
    }
    const values = chosenValues(settings);
    if (scope === "shared") return values[name as SharedKey];
    return values[scope as Mode][name as ModeKey];
  }

  override setControlValue(key: string, value: unknown): void {
    const { plugin } = this;
    const { settings } = plugin;
    const [scope, name] = key.split(".") as [string, string | undefined];

    if (name === undefined) {
      plugin.update({ ...settings, [scope]: value });
      if (scope === "material") {
        plugin.applyMaterial();
        this.update();
      } else if (scope === "showAdvanced") {
        this.update();
      }
      return;
    }

    if (scope === "heading") {
      const level = Number(name);
      const headings = Number.isInteger(level)
        ? { ...settings.headings, levels: { ...settings.headings.levels, [level]: value } }
        : { ...settings.headings, [name]: value };
      plugin.update({ ...settings, headings });
      return;
    }

    const target: ValueTarget = scope === "shared" ? { key: name as SharedKey } : { key: name as ModeKey, mode: scope as Mode };
    const result = editValue(settings, target, value as number);
    plugin.update(result.settings);
    if (result.replacedCustom) new Notice("Vitrine: your earlier Custom look was replaced by this one.");
    // The slider stays as it is while it is dragged; only the preset row and the reset button follow
    this.refreshLook();
    this.refreshDomState();
  }

  private themeWarning(): string | undefined {
    const { state, contract } = this.plugin.themeState();
    if (state === "active") return undefined;
    return state === "missing"
      ? "The Vitrine theme isn't active, so these settings have no visible effect. Choose it in Settings → Appearance → Themes."
      : `The Vitrine theme is a different version from this plugin (theme contract ${contract}). Update both to the same version.`;
  }

  private modeSliders(mode: Mode): SettingDefinition[] {
    const showWindowTint = Platform.isWin || activeDocument.body.classList.contains("is-translucent");
    return (Object.keys(MODE_FIELDS) as ModeKey[])
      .filter((key) => key !== "windowTint" || showWindowTint)
      .map((key) => {
        const floor = READABILITY_FLOORS[mode][key];
        const spec = floor === undefined ? MODE_FIELDS[key] : { ...MODE_FIELDS[key], desc: `${MODE_FIELDS[key].desc} The look never goes below ${floor}%, so text stays readable.` };
        return this.slider(spec, modeKey(mode, key));
      });
  }

  private slider(spec: FieldSpec, key: string): SettingDefinition {
    return {
      name: spec.unit ? `${spec.name} (${spec.unit})` : spec.name,
      desc: spec.desc,
      control: { type: "slider", key, min: spec.min, max: spec.max, step: 1, displayFormat: (value) => `${value}${spec.unit}` },
    };
  }

  private fillLookOptions(): void {
    const dropdown = this.lookDropdown;
    if (!dropdown) return;
    dropdown.selectEl.empty();
    for (const id of PRESET_IDS) dropdown.addOption(id, PRESETS[id].name);
    const custom = this.plugin.settings.custom;
    if (custom) dropdown.addOption("custom", `Custom (based on ${PRESETS[custom.basedOn].name})`);
    dropdown.setValue(this.plugin.settings.look);
  }

  /** Updates the preset row in place, so a slider being dragged is never rebuilt. */
  private refreshLook(): void {
    const { settings } = this.plugin;
    this.fillLookOptions();
    const desc =
      settings.look === "custom" && settings.custom
        ? `Your own look, started from ${PRESETS[settings.custom.basedOn].name}.`
        : PRESETS[settings.look === "custom" ? "vitrine" : settings.look].desc;
    this.lookSetting?.setDesc(desc);
  }
}
