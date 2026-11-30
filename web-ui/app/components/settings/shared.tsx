// components/settings/shared.tsx — Shared components and utilities across settings pages
//
// Layout discipline (cardless row style): lay content directly on the panel background,
// organizing hierarchy with section headers + rows + dividers + spacing instead of wrapping
// groups in `rounded border bg-card` boxes. To decide whether a bordered container stays,
// ask: is it grouping or framing content?
//   - Grouping: dismantle and use SettingsGroup / SettingsRows / SettingsRow instead of hand-rolled flex justify-between.
//   - Framing: keep for code/JSON/log previews, alert banners, dashed empty states, clickable list cards — content that needs boundaries for legibility.

import * as React from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, Copy, Eye, EyeOff, GripVertical, MoreHorizontal, Plus, Trash2 } from "lucide-react";
import { Button } from "~/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { Input } from "~/components/ui/input";
import { Switch } from "~/components/ui/switch";
import { startRowDrag } from "~/components/settings/drag-reorder";
import { cn } from "~/lib/utils";

export function textValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function moveItem<T>(items: T[], fromIndex: number, toIndex: number): T[] {
  if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0) return items;
  const next = [...items];
  const [item] = next.splice(fromIndex, 1);
  if (item === undefined) return items;
  next.splice(toIndex, 0, item);
  return next;
}

export function numberText(value: unknown): string {
  return typeof value === "number" || typeof value === "string" ? String(value) : "";
}

export function PasswordInput({
  id,
  value,
  onChange,
  onBlur,
  placeholder,
  "aria-label": ariaLabel,
}: {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  onBlur?: () => void;
  placeholder?: string;
  "aria-label"?: string;
}) {
  const { t } = useTranslation();
  const [visible, setVisible] = React.useState(false);
  return (
    <div className="relative">
      <Input
        id={id}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onBlur={onBlur}
        type={visible ? "text" : "password"}
        placeholder={placeholder}
        aria-label={ariaLabel}
        className="pr-10"
      />
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        className="absolute top-1/2 right-1 -translate-y-1/2"
        onClick={() => setVisible((current) => !current)}
        aria-label={visible ? t("settings:common.hide_key") : t("settings:common.show_key")}
        title={visible ? t("settings:common.hide_key") : t("settings:common.show_key")}
      >
        {visible ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
      </Button>
    </div>
  );
}

/**
 * Advanced settings toggle trigger: must live in a persistently visible spot — either the
 * right side of a visible group header (SettingsGroup action slot) or the header row of a
 * standalone footer section. Its own position never shifts on expand/collapse.
 * Controlled: one state can govern multiple non-adjacent sections (listed in `controls`).
 * `attention`: shows a small dot when collapsed if the advanced area has non-default or
 * noteworthy settings, so collapsing by default does not hide user configuration.
 */
export function SettingsAdvancedToggle({
  open,
  onOpenChange,
  controls,
  attention = false,
  className,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  controls: string[];
  attention?: boolean;
  className?: string;
}) {
  const { t } = useTranslation();
  const showDot = attention && !open;
  return (
    <button
      type="button"
      data-settings-advanced=""
      aria-expanded={open}
      aria-controls={controls.join(" ")}
      title={showDot ? t("settings:common.advanced_attention") : undefined}
      className={cn(
        // Ghost pill + brand-colored text: signals clickability without the visual weight of a solid button, distinct from secondary group subheadings.
        "inline-flex h-7 items-center gap-1 rounded-[var(--ds-radius-pill)] px-2.5 text-xs font-medium text-[var(--ds-brand-primary)] outline-none transition-colors duration-(--ds-duration-fast) ease-(--ds-ease-swift) hover:bg-[var(--ds-on-surface)] focus-visible:ring-2 focus-visible:ring-ring/50",
        className,
      )}
      onClick={() => onOpenChange(!open)}
    >
      {showDot ? <span aria-hidden className="size-1.5 rounded-full bg-[var(--ds-brand-primary)]" /> : null}
      {t("settings:common.advanced")}
      <ChevronDown
        aria-hidden
        className={cn(
          "size-3.5 transition-transform duration-(--ds-duration-fast) ease-(--ds-ease-swift) motion-reduce:transition-none",
          open && "rotate-180",
        )}
      />
    </button>
  );
}

/**
 * Expandable advanced settings section: unmounted when collapsed (leaves no stray dividers
 * inside SettingsRows), fades in on expand (multiple sections appear together without height animation).
 */
export function SettingsAdvancedRegion({
  id,
  open,
  children,
  className,
}: {
  id: string;
  open: boolean;
  children: React.ReactNode;
  className?: string;
}) {
  if (!open) return null;
  return (
    <div
      id={id}
      className={cn(
        "animate-in fade-in-0 duration-(--ds-duration-fast) ease-(--ds-ease-swift) motion-reduce:animate-none",
        className,
      )}
    >
      {children}
    </div>
  );
}

/**
 * Inline editable text (display name, detail page title): renders as text + a subtle edit
 * button; clicking either swaps in an input in place. Enter/blur commits, Esc cancels.
 * Explicit commit (not per-keystroke autosave) keeps in-progress edits in local state so
 * settings round-trips cannot overwrite them. Empty commit behavior is controlled by `allowEmpty`.
 */
export function InlineEditText({
  value,
  onCommit,
  placeholder,
  ariaLabel,
  allowEmpty = false,
  className,
  inputClassName,
}: {
  value: string;
  onCommit: (next: string) => void | Promise<void>;
  /** Fallback text shown when empty (e.g. default type name), also used as input placeholder. */
  placeholder?: string;
  ariaLabel: string;
  allowEmpty?: boolean;
  /** Text size/weight (detail title: text-base font-semibold; inline value: text-sm). */
  className?: string;
  /** Input width (default w-60). */
  inputClassName?: string;
}) {
  const { t } = useTranslation();
  const [editing, setEditing] = React.useState(false);
  const [text, setText] = React.useState(value);
  // Esc unmounts the input immediately, firing blur; use a ref flag to skip committing on that blur.
  const cancelledRef = React.useRef(false);

  const start = () => {
    cancelledRef.current = false;
    setText(value);
    setEditing(true);
  };
  const finish = () => {
    if (cancelledRef.current) return;
    setEditing(false);
    const next = text.trim();
    if (next === value.trim() || (!next && !allowEmpty)) return;
    void onCommit(next);
  };

  if (editing) {
    return (
      <Input
        autoFocus
        value={text}
        aria-label={ariaLabel}
        placeholder={placeholder}
        className={cn("w-60 max-w-full", inputClassName)}
        onFocus={(event) => event.currentTarget.select()}
        onChange={(event) => setText(event.target.value)}
        onBlur={finish}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Enter") {
            event.preventDefault();
            finish();
          } else if (event.key === "Escape") {
            // Only cancel editing; do not let Esc bubble up and close the settings modal.
            event.preventDefault();
            event.stopPropagation();
            cancelledRef.current = true;
            setEditing(false);
          }
        }}
      />
    );
  }

  const display = value.trim() || placeholder || "";
  return (
    <span className="inline-flex min-h-8 min-w-0 max-w-full items-center gap-1.5">
      <button
        type="button"
        onClick={start}
        aria-label={`${t("settings:common.edit")} ${ariaLabel}`}
        className={cn(
          "min-w-0 truncate rounded-[var(--ds-radius-sm)] text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
          value.trim() ? "text-[var(--ds-text-primary)]" : "text-[var(--ds-text-tertiary)]",
          className,
        )}
      >
        {display}
      </button>
      <button
        type="button"
        onClick={start}
        tabIndex={-1}
        aria-hidden
        className="inline-flex h-6 shrink-0 items-center rounded-[var(--ds-radius-pill)] px-2 text-xs font-medium text-[var(--ds-text-tertiary)] outline-none transition-colors duration-(--ds-duration-fast) ease-(--ds-ease-swift) hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-brand-primary)]"
      >
        {t("settings:common.edit")}
      </button>
    </span>
  );
}

/** Vertical page content skeleton: uniform rhythm between SettingsGroups. Detail pages
 *  start with a name/avatar header row; 1.5rem keeps header-to-first-group spacing consistent. */
export function SettingsStack({ children, className }: { children: React.ReactNode; className?: string }) {
  return <div className={cn("space-y-6", className)}>{children}</div>;
}

/**
 * Empty state: dashed border + centered muted text. `sm` for small inline lists (preset
 * messages, headers, etc.); `md` for full panes/pages. Replaces ad-hoc `border-dashed p-?`.
 */
export function SettingsEmpty({
  size = "sm",
  icon,
  children,
  className,
}: {
  size?: "sm" | "md";
  icon?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "flex flex-col items-center justify-center gap-2 rounded-[var(--ds-radius-md)] border border-dashed border-[var(--ds-divider)] text-center text-sm text-[var(--ds-text-secondary)]",
        size === "sm" ? "p-4" : "p-8",
        className,
      )}
    >
      {icon != null ? <span className="text-[var(--ds-icon)] opacity-60 [&>svg]:size-8">{icon}</span> : null}
      {children}
    </div>
  );
}

/**
 * Footer Advanced Settings section: the trigger is the always-visible section header row;
 * body unmounts when collapsed. `open`/`onOpenChange` are owned by the caller so switching
 * list items keeps it open and leaving the page (remount) resets it.
 */
export function SettingsAdvancedSection({
  open,
  onOpenChange,
  attention = false,
  className,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  attention?: boolean;
  className?: string;
  children: React.ReactNode;
}) {
  const id = React.useId();
  // Standalone footer section: top hairline establishes a clear boundary rather than floating text.
  return (
    <section className={cn("border-t border-[var(--ds-divider)] pt-3", className)}>
      <SettingsAdvancedToggle
        open={open}
        onOpenChange={onOpenChange}
        controls={[id]}
        attention={attention}
        className="-ml-2.5"
      />
      <SettingsAdvancedRegion id={id} open={open} className="pt-1">
        {children}
      </SettingsAdvancedRegion>
    </section>
  );
}

export interface SettingsAddMenuItem {
  key: string;
  label: React.ReactNode;
  icon?: React.ReactNode;
  onSelect: () => void;
}

/**
 * Full-width outlined Add button at the top of the list/detail left pane. Opens a dropdown
 * menu when `items` is provided (pick type/source), or invokes `onClick` directly otherwise.
 */
export function SettingsListAddButton({
  label,
  onClick,
  items,
  icon,
  disabled,
}: {
  label: React.ReactNode;
  onClick?: () => void;
  items?: readonly SettingsAddMenuItem[];
  icon?: React.ReactNode;
  disabled?: boolean;
}) {
  const leading = icon ?? <Plus className="size-4" />;
  // After selecting an item, focus belongs to the triggered action (dialog, file picker).
  // Prevent Radix from restoring focus to the trigger button on close and stealing focus.
  const pickedRef = React.useRef(false);
  if (!items) {
    return (
      <Button className="mb-1 w-full justify-start" variant="tertiary" onClick={onClick} disabled={disabled}>
        {leading}
        {label}
      </Button>
    );
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button className="mb-1 w-full justify-start" variant="tertiary" disabled={disabled}>
          {leading}
          <span className="min-w-0 flex-1 truncate text-left">{label}</span>
          <ChevronDown aria-hidden className="size-4 text-[var(--ds-icon)]" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        className="max-h-80 min-w-(--radix-dropdown-menu-trigger-width)"
        onCloseAutoFocus={(event) => {
          if (pickedRef.current) event.preventDefault();
          pickedRef.current = false;
        }}
      >
        {items.map((item) => (
          <DropdownMenuItem
            key={item.key}
            onSelect={() => {
              pickedRef.current = true;
              item.onSelect();
            }}
          >
            {item.icon ?? null}
            <span className="min-w-0 flex-1 truncate">{item.label}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A single key-value row. */
export interface SettingsKeyValue {
  key: string;
  value: string;
}

/**
 * Editable key-value list (headers, etc.): one row per entry (key | value | delete) with an
 * Add action on the right of the header. Manages `{key, value}` view data only; callers
 * convert to/from persisted shapes at read/write boundaries.
 * `keySuggestions`: optional common key suggestions (for HTTP headers) shown via a dropdown
 * arrow on the key input; filters by current input (falls back to all) and replaces on select.
 */
const COMMON_HEADER_NAMES = [
  "User-Agent",
  "HTTP-Referer",
  "X-Title",
  "Referer",
  "Origin",
  "Accept-Language",
  "Cookie",
  "anthropic-beta",
  "OpenAI-Organization",
  "OpenAI-Project",
] as const;

function filterHeaderSuggestions(input: string): string[] {
  const keyword = input.trim().toLowerCase();
  const matched = COMMON_HEADER_NAMES.filter(
    (name) => name.toLowerCase().includes(keyword) && name.toLowerCase() !== keyword,
  );
  return matched.length > 0 ? [...matched] : [...COMMON_HEADER_NAMES];
}

function HeaderNameSuggestions({ input, onPick }: { input: string; onPick: (name: string) => void }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" size="icon-xs" variant="ghost" aria-label="header suggestions" title="header suggestions">
          <ChevronDown className="size-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-44">
        {filterHeaderSuggestions(input).map((name) => (
          <DropdownMenuItem key={name} onSelect={() => onPick(name)}>
            <span className="min-w-0 flex-1 truncate font-mono text-xs">{name}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function SettingsKeyValueList({
  label,
  description,
  items,
  onChange,
  keyPlaceholder,
  valuePlaceholder,
  emptyText,
  removeLabel,
  keySuggestions = false,
}: {
  label: React.ReactNode;
  description?: React.ReactNode;
  items: readonly SettingsKeyValue[];
  onChange: (items: SettingsKeyValue[]) => void;
  keyPlaceholder: string;
  valuePlaceholder: string;
  emptyText: string;
  removeLabel: string;
  /** When true, key input includes a common HTTP header suggestions dropdown (matches Android PropertyEditor SelectTextField). */
  keySuggestions?: boolean;
}) {
  const { t } = useTranslation();
  const update = (index: number, patch: Partial<SettingsKeyValue>) =>
    onChange(items.map((item, i) => (i === index ? { ...item, ...patch } : item)));
  return (
    <SettingsField
      label={label}
      description={description}
      trailing={
        <Button type="button" size="compact" variant="tertiary" onClick={() => onChange([...items, { key: "", value: "" }])}>
          <Plus className="size-4" />
          {t("settings:common.add")}
        </Button>
      }
    >
      {items.length === 0 ? (
        <SettingsEmpty>
          {emptyText}
        </SettingsEmpty>
      ) : (
        <div className="space-y-2">
          {items.map((item, index) => (
            <div key={index} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_auto] items-center gap-2">
              <div className="flex min-w-0 items-center">
                <Input
                  value={item.key}
                  onChange={(event) => update(index, { key: event.target.value })}
                  placeholder={keyPlaceholder}
                  aria-label={keyPlaceholder}
                  className="min-w-0"
                />
                {keySuggestions ? (
                  <HeaderNameSuggestions input={item.key} onPick={(name) => update(index, { key: name })} />
                ) : null}
              </div>
              <Input
                value={item.value}
                onChange={(event) => update(index, { value: event.target.value })}
                placeholder={valuePlaceholder}
                aria-label={valuePlaceholder}
              />
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                aria-label={removeLabel}
                title={removeLabel}
                onClick={() => onChange(items.filter((_, i) => i !== index))}
              >
                <Trash2 className="size-4" />
              </Button>
            </div>
          ))}
        </div>
      )}
    </SettingsField>
  );
}

/**
 * Settings group: small section title (+ optional description & trailing action) + content.
 * Replaces card-wrapped groups with typographic hierarchy and spacing. Use `fields` for
 * vertical form fields so spacing matches SettingsRows.
 */
export function SettingsGroup({
  title,
  description,
  action,
  fields = false,
  children,
  className,
}: {
  title?: React.ReactNode;
  description?: React.ReactNode;
  /** Secondary action on the right of the header row (e.g. Reset all to defaults). */
  action?: React.ReactNode;
  /** Content consists of vertical fields like SettingsField (rather than SettingsRows). */
  fields?: boolean;
  children: React.ReactNode;
  className?: string;
}) {
  const hasHeader = title != null || description != null || action != null;
  return (
    <section className={className}>
      {hasHeader ? (
        <div data-settings-item="" className="flex min-h-7 items-start justify-between gap-4">
          <div className="min-w-0">
            {title != null ? (
              <h2 data-settings-label="" className="text-xs font-semibold leading-7 text-[var(--ds-text-secondary)]">{title}</h2>
            ) : null}
            {description != null ? (
              <p className="text-xs text-[var(--ds-text-tertiary)]">{description}</p>
            ) : null}
          </div>
          {action != null ? <div className="flex shrink-0 items-center gap-1">{action}</div> : null}
        </div>
      ) : null}
      {fields ? <div className={cn("space-y-5", hasHeader && "pt-3")}>{children}</div> : children}
    </section>
  );
}

/** Row list: --ds-divider hairline between adjacent rows (null-rendered rows add no divider). */
export function SettingsRows({ children, className }: { children: React.ReactNode; className?: string }) {
  return <div className={cn("divide-y divide-[var(--ds-divider)]", className)}>{children}</div>;
}

/**
 * Settings row: title (+ description) on the left, control on the right; `children` renders
 * auxiliary content below the row (e.g. expanded sub-form).
 */
export function SettingsRow({
  label,
  description,
  control,
  htmlFor,
  children,
  className,
}: {
  label: React.ReactNode;
  description?: React.ReactNode;
  control?: React.ReactNode;
  /** Target control id focused/toggled when clicking the title (wired automatically by SettingsSwitchRow). */
  htmlFor?: string;
  children?: React.ReactNode;
  className?: string;
}) {
  const Label = htmlFor ? "label" : "div";
  // flex-wrap: on narrow viewports, wrap wide controls (selects) below the title instead of squishing the title.
  return (
    <div data-settings-item="" className={cn("py-3", className)}>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="min-w-[min(12rem,100%)] flex-1">
          <Label
            data-settings-label=""
            htmlFor={htmlFor}
            className="block text-sm font-medium text-[var(--ds-text-primary)]"
          >
            {label}
          </Label>
          {description != null ? (
            <div className="mt-0.5 text-xs text-[var(--ds-text-secondary)]">{description}</div>
          ) : null}
        </div>
        {control != null ? <div className="flex shrink-0 items-center gap-2">{control}</div> : null}
      </div>
      {children != null ? <div className="mt-3">{children}</div> : null}
    </div>
  );
}

/** Switch row: clicking the title toggles the switch (label <-> switch bound via useId). */
export function SettingsSwitchRow({
  label,
  description,
  checked,
  onCheckedChange,
  disabled,
  children,
}: {
  label: React.ReactNode;
  description?: React.ReactNode;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  children?: React.ReactNode;
}) {
  const id = React.useId();
  return (
    <SettingsRow
      label={label}
      description={description}
      htmlFor={id}
      control={<Switch id={id} checked={checked} disabled={disabled} onCheckedChange={onCheckedChange} />}
    >
      {children}
    </SettingsRow>
  );
}

/**
 * Vertical form field: label on top, control below, hint underneath. `description` appears
 * under the label (read before filling), `hint` appears under the control. `trailing` sits
 * on the right of the label row (readout, reset, add). Clicking label focuses `htmlFor`.
 */
export function SettingsField({
  label,
  description,
  hint,
  trailing,
  htmlFor,
  children,
  className,
}: {
  label: React.ReactNode;
  description?: React.ReactNode;
  hint?: React.ReactNode;
  trailing?: React.ReactNode;
  htmlFor?: string;
  children: React.ReactNode;
  className?: string;
}) {
  const Label = htmlFor ? "label" : "div";
  return (
    <div data-settings-item="" className={cn("space-y-2", className)}>
      <div className="flex min-h-5 items-center justify-between gap-3">
        <div className="min-w-0">
          <Label data-settings-label="" htmlFor={htmlFor} className="block text-sm font-medium text-[var(--ds-text-primary)]">
            {label}
          </Label>
          {description != null ? (
            <p className="mt-0.5 text-xs text-[var(--ds-text-secondary)]">{description}</p>
          ) : null}
        </div>
        {trailing != null ? <div className="flex shrink-0 items-center gap-2">{trailing}</div> : null}
      </div>
      {children}
      {hint != null ? <p className="text-xs text-[var(--ds-text-secondary)]">{hint}</p> : null}
    </div>
  );
}

/**
 * Master-detail two-column layout (assistants, providers, search, speech, extensions).
 * Uses container queries (`@container`) rather than viewport breakpoints so modal and
 * full-page shells split cleanly based on available width, separated by a vertical hairline.
 *
 * `scroll`: independent scrolling per pane (`overscroll-contain` prevents chaining to host).
 * Requires a docked-page host (declared in `SETTINGS_DOCKED_PAGES`, fixed-height flex column
 * so `height: 100%` resolves). Keep plain `h-full` on the root container and push `@2xl:`
 * variants down to the grid child (container queries match ancestor containers, not self).
 * Do not enable on pages with page-level sibling content outside the split (e.g. speech
 * filter section). Below `@2xl`, falls back to host scrolling. Pane scrollbars are hidden
 * visually while remaining wheel-scrollable.
 */
export function SettingsSplit({
  list,
  children,
  scroll = false,
}: {
  list: React.ReactNode;
  children: React.ReactNode;
  /** See comment above: enable only when this component owns the entire main area. */
  scroll?: boolean;
}) {
  return (
    <div className={cn("@container", scroll && "min-h-0 h-full")}>
      <div
        className={cn(
          "grid gap-6 @2xl:grid-cols-[17.5rem_minmax(0,1fr)] @2xl:gap-0",
          scroll && "@2xl:min-h-0 @2xl:h-full",
        )}
      >
        <div
          className={cn(
            "min-w-0 @2xl:border-r @2xl:border-[var(--ds-divider)] @2xl:pr-3",
            scroll &&
              "@2xl:min-h-0 @2xl:overflow-y-auto @2xl:overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
          )}
        >
          {list}
        </div>
        <div
          className={cn(
            "min-w-0 @2xl:pl-6",
            scroll &&
              "@2xl:min-h-0 @2xl:overflow-y-auto @2xl:overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
          )}
        >
          {children}
        </div>
      </div>
    </div>
  );
}

/**
 * Detail pane footer row: autosave status on the left, trailing actions on the right.
 * No top divider — delete lives in the row menu and idle autosave renders nothing, so a
 * permanent divider would leave an orphan line at the bottom.
 */
export function SettingsDetailFooter({ status, children }: { status?: React.ReactNode; children?: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <div className="min-w-0">{status}</div>
      {children != null ? <div className="flex shrink-0 items-center gap-2">{children}</div> : null}
    </div>
  );
}

/**
 * Detail pane header row: title (+ description) + trailing actions. Passing `onTitleCommit`
 * makes the title inline-editable (`title` is the raw string, `titlePlaceholder` is the
 * empty fallback). `leading` holds an icon or avatar.
 */
export function SettingsDetailHeader({
  title,
  description,
  action,
  leading,
  onTitleCommit,
  titlePlaceholder,
  titleLabel,
}: {
  title: React.ReactNode;
  description?: React.ReactNode;
  action?: React.ReactNode;
  leading?: React.ReactNode;
  onTitleCommit?: (next: string) => void;
  titlePlaceholder?: string;
  /** Accessible label for the editable title (e.g. "Name"). */
  titleLabel?: string;
}) {
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="flex min-w-0 items-center gap-3">
        {leading}
        <div className="min-w-0">
          {onTitleCommit ? (
            <h2 className="flex min-w-0">
              <InlineEditText
                value={typeof title === "string" ? title : ""}
                placeholder={titlePlaceholder}
                ariaLabel={titleLabel ?? titlePlaceholder ?? ""}
                className="text-base font-semibold"
                inputClassName="w-72 text-base"
                onCommit={onTitleCommit}
              />
            </h2>
          ) : (
            <h2 className="truncate text-base font-semibold text-[var(--ds-text-primary)]">{title}</h2>
          )}
          {description != null ? (
            <p className="mt-0.5 text-xs text-[var(--ds-text-secondary)]">{description}</p>
          ) : null}
        </div>
      </div>
      {action != null ? <div className="flex shrink-0 items-center gap-2">{action}</div> : null}
    </div>
  );
}

export interface SettingsRowAction {
  key: string;
  label: React.ReactNode;
  icon?: React.ReactNode;
  destructive?: boolean;
  onSelect: () => void | Promise<void>;
}

/** Menu item labels use i18n hooks, so factories wrap behavior and reference these components. */
function RowActionLabel({ i18nKey }: { i18nKey: string }) {
  const { t } = useTranslation();
  return <>{t(i18nKey)}</>;
}

/** Common menu item factories: shared Duplicate/Delete icons and labels across settings pages. */
export function copyRowAction(onCopy: () => void | Promise<void>): SettingsRowAction {
  return {
    key: "copy",
    label: <RowActionLabel i18nKey="settings:common.duplicate" />,
    icon: <Copy className="size-4" />,
    onSelect: onCopy,
  };
}

export function deleteRowAction(onDelete: () => void | Promise<void>): SettingsRowAction {
  return {
    key: "delete",
    label: <RowActionLabel i18nKey="settings:common.delete" />,
    icon: <Trash2 className="size-4" />,
    destructive: true,
    onSelect: onDelete,
  };
}

/**
 * Settings list row (sortable + selectable + right-click / hover "..." action menu).
 *
 * Item actions live on the row rather than the detail pane, matching the conversation list:
 *   - Right-click any row -> opens the row's action menu;
 *   - Hover/focus a row -> reveals the trailing "..." button opening the same menu.
 * Both drive the same controlled DropdownMenu (`ds-menu`). Destructive actions go last.
 *
 * `badge` is a persistent trailing badge (e.g. "Subscription") that swaps in-place with
 * the "..." button on hover/focus/menu-open. Actions act on the row's own id; confirmation
 * dialogs and anti-resurrection sequencing are handled by `onSelect`.
 *
 * Reordering: GripVertical drag handle driven by `startRowDrag` (drag-reorder.ts), committing
 * `onMove` on drop.
 */
export function SettingsListRow({
  id,
  index,
  active,
  children,
  onSelect,
  onMove,
  actions,
  badge,
}: {
  id: string;
  index: number;
  active?: boolean;
  children: React.ReactNode;
  onSelect?: () => void;
  onMove?: (from: number, to: number) => void;
  /** Menu actions; if empty/omitted, the row has no "..." button or context menu. */
  actions?: readonly SettingsRowAction[];
  /** Persistent trailing badge (swaps with "..."); can also be used standalone without a menu. */
  badge?: React.ReactNode;
}) {
  const { t } = useTranslation();
  const [menuOpen, setMenuOpen] = React.useState(false);
  const triggerRef = React.useRef<HTMLButtonElement>(null);
  const canMove = typeof onMove === "function";
  const menuItems = actions?.filter((action) => action != null) ?? [];
  const showTrigger = menuItems.length > 0;
  const runAction = (action: SettingsRowAction) => {
    // Close menu before running action (which may open a dialog) to avoid focus collisions.
    setMenuOpen(false);
    void action.onSelect();
  };

  // Badge <-> "..." visibility swap: menu-open state is tracked via `data-menu` on the row
  // root because the badge and "..." are wrapped in separate spans (not siblings for `peer`).
  return (
    <DropdownMenu
      open={menuOpen}
      onOpenChange={(open) => {
        setMenuOpen(open);
        // When the menu closes, Radix restores focus to the "..." trigger. Blur mouse-originated
        // focus so the button does not stay stuck visible; keyboard `:focus-visible` is unaffected.
        if (!open && triggerRef.current?.matches(":focus")) {
          triggerRef.current.blur();
        }
      }}
    >
      <div
        onContextMenu={(event) => {
          if (!showTrigger) return;
          event.preventDefault();
          setMenuOpen(true);
        }}
        // group/settings-row scopes hover/swap visibility; data-menu on this shared ancestor
        // coordinates badge and "..." visibility while the menu is open.
        data-menu={menuOpen ? "open" : undefined}
        className={[
          "group/settings-row flex w-full items-center gap-2 rounded-md px-2 py-2 text-left text-sm transition",
          active ? "bg-[var(--ds-on-surface-active)]" : "hover:bg-[var(--ds-on-surface)]",
        ].join(" ")}
        data-sort-id={id}
      >
        {canMove ? (
          // Drag handle: threshold/shift animation lives in drag-reorder.ts; touch-action disables
          // default gestures for touch dragging. Clicking the handle does not select the row.
          <span
            data-drag-handle=""
            onPointerDown={(event) => startRowDrag(event, (from, to) => onMove?.(from, to))}
            className="flex shrink-0 cursor-grab touch-none text-muted-foreground active:cursor-grabbing"
            aria-hidden="true"
          >
            <GripVertical className="size-4" />
          </span>
        ) : null}
        <button type="button" className="min-w-0 flex-1" onClick={onSelect}>
          {children}
        </button>

        {/* Trailing slot: badge and "..." trigger share one grid cell and swap on hover/focus/menu-open.
            "..." renders second so it sits on top and stays clickable. */}
        {badge != null || showTrigger ? (
          <span className="relative ml-auto grid shrink-0 place-items-center">
            {badge != null ? (
              <span
                className={cn(
                  // Badge is purely presentational: opacity < 1 creates a stacking context that would
                  // otherwise intercept clicks meant for the "..." button underneath.
                  "col-start-1 row-start-1 inline-flex items-center transition-opacity pointer-events-none",
                  // When menu actions exist, yield to "..." on hover/keyboard-focus or when data-menu is set.
                  showTrigger && "group-focus-visible-within/settings-row:opacity-0 group-hover/settings-row:opacity-0 group-data-[menu=open]/settings-row:opacity-0",
                )}
              >
                {badge}
              </span>
            ) : null}
            {showTrigger ? (
              <DropdownMenuTrigger asChild>
                <button
                  ref={triggerRef}
                  type="button"
                  aria-label={t("settings:common.item_actions")}
                  title={t("settings:common.item_actions")}
                  onClick={(event) => event.stopPropagation()}
                  className={cn(
                    "col-start-1 row-start-1 inline-flex size-6 items-center justify-center rounded-[var(--ds-radius-sm)] text-[var(--ds-text-secondary)] outline-none transition-opacity hover:bg-[var(--ds-on-surface)] hover:text-[var(--ds-text-primary)] focus-visible:ring-2 focus-visible:ring-ring/50",
                    // Show on hover, keyboard focus (`focus-visible-within`, not `focus-within`, so mouse
                    // clicks do not pin it open after menu close), or while `data-menu` is active.
                    "opacity-0 group-focus-visible-within/settings-row:opacity-100 group-hover/settings-row:opacity-100 group-data-[menu=open]/settings-row:opacity-100",
                  )}
                >
                  <MoreHorizontal className="size-4" />
                </button>
              </DropdownMenuTrigger>
            ) : null}
          </span>
        ) : null}
      </div>

      {showTrigger ? (
        <DropdownMenuContent side="right" align="start" className="w-44">
          {menuItems.map((action) => (
            <DropdownMenuItem
              key={action.key}
              variant={action.destructive ? "destructive" : undefined}
              onSelect={() => runAction(action)}
            >
              {action.icon ?? null}
              <span>{action.label}</span>
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      ) : null}
    </DropdownMenu>
  );
}
