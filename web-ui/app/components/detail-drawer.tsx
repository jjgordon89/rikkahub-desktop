import * as React from "react";

import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from "~/components/ui/drawer";
import { useIsMobile } from "~/hooks/use-mobile";

// Unified detail drawer for tool details, skill content, etc.:
//   1. Direction: bottom sheet on mobile, right drawer on desktop
//   2. Selectable text: stops pointerdown propagation in the scroll area so vaul drag doesn't block selection
//   3. Font: inherits --rikkahub-chat-font via data-detail-drawer
//   4. Layout: fixed header with independently scrollable body
export function DetailDrawer({
  open,
  onOpenChange,
  title,
  description,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: React.ReactNode;
  description: React.ReactNode;
  children: React.ReactNode;
}) {
  const isMobile = useIsMobile();
  return (
    <Drawer direction={isMobile ? "bottom" : "right"} open={open} onOpenChange={onOpenChange}>
      <DrawerContent data-detail-drawer>
        <DrawerHeader>
          <DrawerTitle>{title}</DrawerTitle>
          <DrawerDescription>{description}</DrawerDescription>
        </DrawerHeader>
        <div
          className="flex-1 min-h-0 select-text overflow-y-auto px-4 pb-6"
          onPointerDown={(event) => event.stopPropagation()}
        >
          {children}
        </div>
      </DrawerContent>
    </Drawer>
  );
}
