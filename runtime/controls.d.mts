import type { Widget, WidgetState } from "./widget.d.mts";
import type { JsonValue } from "./display.d.mts";

/** The position count of a log-scale slider's range input. */
export const LOG_POSITIONS: 1000;
/** The range-input position (0 to 1000, not rounded) of `value` on a log scale from `min` to `max`. */
export function logPosition(value: number, min: number, max: number): number;
/**
 * The value at a range-input `position` (0 to 1000) on a log scale from `min` to `max`:
 * rounded to a multiple of `step` if given, else to 4 significant digits.
 */
export function logValue(position: number, min: number, max: number, step?: number | null): number;

/** The view module source of each control, as sent to the frontend. */
export const VIEWS: { readonly [control in "slider" | "dropdown" | "checkbox" | "color" | "text"]: string };

export function sliderState(options?: SliderOptions): WidgetState;
export function dropdownState(options: DropdownOptions): WidgetState;
export function checkboxState(options?: CheckboxOptions): WidgetState;
export function colorState(options?: ColorOptions): WidgetState;
export function textState(options?: TextOptions): WidgetState;

/**
 * A [widget](widgets-reference.md#widget-model) made by `jupyter.controls`,
 * whose `value` key holds the control's current value.
 */
export interface Control<T> extends Widget {
  get(key: "value"): T;
  get(key: string): unknown;
  set(key: "value", value: T): void;
  set(key: string, value: unknown): void;
  set(changes: WidgetState): void;
  on(event: "change:value", listener: (value: T, previous: T) => void | Promise<void>): void;
  on(event: `change:${string}`, listener: (value: unknown, previous: unknown) => void | Promise<void>): void;
  on(event: "change", listener: (changes: WidgetState) => void | Promise<void>): void;
  on(event: "msg:custom", listener: (content: unknown, buffers: Uint8Array[]) => void | Promise<void>): void;
}

/** Options for `jupyter.controls.slider`. Unknown keys are ignored. */
export interface SliderOptions {
  /** Text beside the slider. Default none. */
  label?: string;
  /** The smallest value. Default `0`. Must be less than `max`; above `0` on a log scale. */
  min?: number;
  /** The largest value. Default `100`. */
  max?: number;
  /**
   * The spacing of values, above `0` and at most `max - min`. Default `1`
   * when `min` and `max` are whole numbers, else a hundredth of the range.
   * On a log scale with no `step`, values are rounded to 4 significant
   * digits instead.
   */
  step?: number;
  /** The starting value, clamped into `min` to `max`. Default `min`. */
  value?: number;
  /**
   * `"linear"` (the default), or `"log"`: the slider's positions are spread
   * evenly in log10 of the value (1000 positions from `min` to `max`).
   */
  scale?: "linear" | "log";
}

/** One choice of a dropdown. */
export interface DropdownChoice<T = JsonValue> {
  /** The text shown. */
  label: string;
  /** What the control's `value` is when this is chosen: any JSON value. */
  value: T;
}

/** Options for `jupyter.controls.dropdown`. Unknown keys are ignored. */
export interface DropdownOptions<T = string> {
  /** Text beside the dropdown. Default none. */
  label?: string;
  /** The choices: strings (label and value alike), or `{ label, value }` objects. Not empty; no two with the same value. */
  options: readonly string[] | readonly DropdownChoice<T>[];
  /** The starting value: the value of one of the options. Default the first option's. */
  value?: T;
}

/** Options for `jupyter.controls.checkbox`. Unknown keys are ignored. */
export interface CheckboxOptions {
  /** Text beside the checkbox. Default none. */
  label?: string;
  /** Whether it starts checked. Default `false`. */
  value?: boolean;
}

/** Options for `jupyter.controls.color`. Unknown keys are ignored. */
export interface ColorOptions {
  /** Text beside the picker. Default none. */
  label?: string;
  /** The starting color as `#rrggbb`; its value is always lower case. Default `"#000000"`. */
  value?: string;
}

/** Options for `jupyter.controls.text`. Unknown keys are ignored. */
export interface TextOptions {
  /** Text beside the field. Default none. */
  label?: string;
  /** The starting text. Default `""`. */
  value?: string;
  /** Hint shown while the field is empty. Default none. */
  placeholder?: string;
  /**
   * `false` (the default): the value updates when the field loses focus or
   * Enter is pressed. `true`: on every keystroke.
   */
  continuous?: boolean;
}

/** What `jupyter.controls.interact` returns. */
export interface Interaction<V = { readonly [name: string]: unknown }> {
  /** The controls' current values, by name. */
  readonly values: Readonly<V>;
  /** Run the function again now, and update the output. Coalesces with a run in progress. */
  rerun(): Promise<void>;
  /** Stop rerunning when a control changes. The controls stay open and shown. `rerun()` still works. */
  close(): void;
}

/**
 * Ready-made [widget](widgets-reference.md#widget-model) controls and
 * `interact`, which reruns a function as they change. Each control is a
 * `jupyter.widget` with a built-in plain-DOM view, so `get("value")`,
 * `set("value", v)` and `on("change:value", ...)` work, and displaying it
 * (or ending the cell with it) shows it.
 */
export interface Controls {
  /**
   * A slider for a number, with a readout. On a log scale the slider's
   * positions are evenly spaced in log10 of the value.
   *
   * @param options Range, step, starting value and scale.
   * @returns The widget; `get("value")` is a number.
   * @throws {RangeError} `min` is not less than `max`, `step` is not above
   *   `0` or is more than `max - min`, a number is not finite, `scale` is unknown, or a log scale has
   *   `min` of `0` or less.
   * @throws {TypeError} An option has the wrong type.
   * @availability Wherever [`jupyter.widget`](widgets-reference.md#widget-model) works.
   * @example
   * ```ts cell
   * const rate = jupyter.controls.slider({ label: "Learning rate", min: 0.0001, max: 1, scale: "log", value: 0.01 });
   * rate.get("value"); // 0.01
   * ```
   * @example
   * ```ts cell
   * const count = jupyter.controls.slider({ label: "Samples", min: 10, max: 1000, step: 10, value: 100 });
   * count;
   * ```
   * <!-- view sends for a slider move to 250: [{"method": "update", "state": {"value": 250}}] -->
   * @see widgets.md#ready-made-controls
   */
  slider(options?: SliderOptions): Control<number>;
  /**
   * A drop-down list.
   *
   * @param options The choices, and optionally a label and starting value.
   * @returns The widget; `get("value")` is the chosen option's value.
   * @throws {RangeError} `options` is empty, two options share a value, or
   *   `value` is not one of them.
   * @throws {TypeError} `options` is missing or an option has the wrong shape.
   * @availability Wherever [`jupyter.widget`](widgets-reference.md#widget-model) works.
   * @example
   * ```ts cell
   * const loss = jupyter.controls.dropdown({
   *   label: "Loss",
   *   options: [{ label: "Squared error", value: "l2" }, { label: "Absolute error", value: "l1" }],
   * });
   * loss.get("value"); // "l2"
   * ```
   * @see widgets.md#ready-made-controls
   */
  dropdown<T = string>(options: DropdownOptions<T>): Control<T>;
  /**
   * A checkbox.
   *
   * @param options A label and the starting state.
   * @returns The widget; `get("value")` is a boolean.
   * @throws {TypeError} An option has the wrong type.
   * @availability Wherever [`jupyter.widget`](widgets-reference.md#widget-model) works.
   * @example
   * ```ts cell
   * const shuffle = jupyter.controls.checkbox({ label: "Shuffle", value: true });
   * shuffle.get("value"); // true
   * ```
   * @see widgets.md#ready-made-controls
   */
  checkbox(options?: CheckboxOptions): Control<boolean>;
  /**
   * A color picker.
   *
   * @param options A label and the starting color.
   * @returns The widget; `get("value")` is a lower-case `#rrggbb` string.
   * @throws {RangeError} `value` is not `#rrggbb`.
   * @throws {TypeError} An option has the wrong type.
   * @availability Wherever [`jupyter.widget`](widgets-reference.md#widget-model) works.
   * @example
   * ```ts cell
   * const background = jupyter.controls.color({ label: "Background", value: "#3366cc" });
   * background.get("value"); // "#3366cc"
   * ```
   * @see widgets.md#ready-made-controls
   */
  color(options?: ColorOptions): Control<string>;
  /**
   * A one-line text field.
   *
   * @param options A label, starting text, placeholder, and when to update.
   * @returns The widget; `get("value")` is a string.
   * @throws {TypeError} An option has the wrong type.
   * @availability Wherever [`jupyter.widget`](widgets-reference.md#widget-model) works.
   * @example
   * ```ts cell
   * const name = jupyter.controls.text({ label: "Name", placeholder: "type here", continuous: true });
   * name.get("value"); // ""
   * ```
   * @see widgets.md#ready-made-controls
   */
  text(options?: TextOptions): Control<string>;
  /**
   * Show controls and the result of a function of their values, and rerun
   * the function, replacing its output, whenever a control changes. The
   * function may be async: the kernel doesn't wait for a run before it
   * handles the next change from the view, a change during a run waits,
   * and one more run with the latest values follows (several changes make
   * one run). An error it throws appears in the output as text, `${name}: ${message}` (for
   * example `RangeError: step must be positive`).
   *
   * @param fn Called with the controls' values by name. Its result is shown
   *   like a cell's value; `undefined` shows nothing.
   * @param controls Controls by name, shown in order above the output.
   * @returns Resolves, after the first run, with the current values, `rerun`
   *   and `close`. A cell that ends with this call shows that object, so
   *   keep it in a variable, as the example does.
   * @throws {TypeError} `fn` is not a function, or a control is not a widget.
   * @availability Wherever [`jupyter.widget`](widgets-reference.md#widget-model) works.
   * @example
   * ```ts cell
   * const base = jupyter.controls.slider({ label: "Base", min: 2, max: 10, value: 2 });
   * const power = jupyter.controls.slider({ label: "Power", min: 0, max: 16, value: 8 });
   * const powers = await jupyter.controls.interact(
   *   ({ base, power }) => jupyter.md`${base} ^ ${power} = **${base ** power}**`,
   *   { base, power },
   * );
   * ```
   * <!-- view sends for a slider move to 10: [{"method": "update", "state": {"value": 10}}] -->
   * @see widgets.md#ready-made-controls
   */
  interact<C extends { readonly [name: string]: Widget }>(
    fn: (values: { readonly [K in keyof C]: C[K] extends Control<infer T> ? T : unknown }) => unknown,
    controls: C,
  ): Promise<Interaction<{ readonly [K in keyof C]: C[K] extends Control<infer T> ? T : unknown }>>;
}

export function createControls(
  widget: (options: { esm: string; css?: string; state?: WidgetState }) => Widget,
  display: (value: unknown, options?: { raw?: boolean; update?: boolean; display_id?: string }) => Promise<void>,
): Controls;
