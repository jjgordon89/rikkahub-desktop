// Unified settings link: on desktop (md+), plain left-click opens the settings modal in place;
// narrow viewports or modified clicks use the real /settings route. href is always valid for copy/middle-click.
import * as React from "react";
import { Link } from "react-router";

import { isDesktopViewport } from "~/hooks/use-mobile";
import { openSettingsDialog } from "~/stores/settings-dialog-store";

type SettingsLinkProps = Omit<React.ComponentProps<typeof Link>, "to"> & {
  /** Deep-link query string, e.g. "?section=models&sub=providers&providerId=..."; omit to reopen last location. */
  search?: string;
};

export function SettingsLink({ search = "", onClick, ...props }: SettingsLinkProps) {
  return (
    <Link
      {...props}
      to={`/settings${search}`}
      onClick={(event) => {
        onClick?.(event);
        if (event.defaultPrevented) return;
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        if (!isDesktopViewport()) return;
        event.preventDefault();
        openSettingsDialog(search);
      }}
    />
  );
}
